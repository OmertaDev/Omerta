import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE FIGHT CIRCUIT — mob boxing (omerta-fight-circuit-design.md). STEP ONE: a manager signs a
import crypto from 'node:crypto';
import { GameError, bus, effectiveStat, ledger, notify, rngLog, bumpStanding, bumpMastery, bumpDaily, masteryFx, npcMult, npcTier, gainRespect } from './game.ts';
import { recordEventResult } from './events.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { estateBonusesOf } from './estate.ts';
import { wearItemDurability } from './items.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { districtSpeakeasySportBonus } from './speakeasy.ts';
import { assertNotColludingPair, collusionReasonBetween } from './casino.ts';
import { sleepWindowActive } from './social/shared.ts';
import { BOXING, UNDERWORLD, boxerRankOf, boxerLegendOf, npcBoxerOf, levelOf, pathFx, statPerksOf, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, hasMasteryUnlock } from './rules.ts';

export type BoxingStyle = 'balanced' | 'brawler' | 'counter' | 'outboxer';

export interface BoxingRoundSummary {
  round: number;
  winner: string;
  note: string;
}

interface BoxerProfile {
  name: string;
  power: number;
  chin: number;
  speed: number;
  style: BoxingStyle;
  mult?: number;
}

const BOXING_STYLES: readonly BoxingStyle[] = ['balanced', 'brawler', 'counter', 'outboxer'];

const BOXING_STYLE_WEIGHTS: Record<BoxingStyle, { power: number; chin: number; speed: number }> = {
  balanced: { power: 1.0, chin: 1.0, speed: 1.0 },
  brawler: { power: 1.25, chin: 1.0, speed: 0.75 },
  counter: { power: 0.9, chin: 1.25, speed: 0.85 },
  outboxer: { power: 0.75, chin: 0.95, speed: 1.3 },
};

const NPC_BOXER_PROFILES: Record<string, { power: number; chin: number; speed: number; style: BoxingStyle }> = {
  clubfighter: { power: 10, chin: 9, speed: 7, style: 'brawler' },
  journeyman: { power: 13, chin: 16, speed: 13, style: 'counter' },
  gatekeeper: { power: 20, chin: 20, speed: 22, style: 'outboxer' },
};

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

function parseBoxingStyle(raw: unknown): BoxingStyle {
  if (raw === undefined || raw === null || raw === '') return 'balanced';
  const s = String(raw).trim().toLowerCase();
  if (s === 'balanced' || s === 'brawler' || s === 'counter' || s === 'outboxer') return s;
  throw new GameError('bad_style', "Pick a boxing style: 'brawler', 'counter', 'outboxer', or 'balanced'.");
}

function parseStoredBoxingStyle(raw: unknown): BoxingStyle {
  if (raw === 'balanced' || raw === 'brawler' || raw === 'counter' || raw === 'outboxer') return raw;
  return 'balanced';
}

async function saveFighterDefenseStyle(client: PoolClientLike, fighterId: string, style: BoxingStyle | null): Promise<void> {
  const key = `fighter_style:${fighterId}`;
  if (!style || style === 'balanced') {
    await client.query('DELETE FROM telemetry WHERE id=$1', [key]);
    return;
  }
  const props = JSON.stringify({ style });
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, NULL, 'fighter_style', $2)
     ON CONFLICT (id) DO UPDATE SET props = EXCLUDED.props, at = now()`,
    [key, props],
  );
}

async function loadFighterDefenseStyle(client: PoolClientLike, fighterId: string): Promise<BoxingStyle> {
  const row = (await client.query('SELECT props FROM telemetry WHERE id=$1', [`fighter_style:${fighterId}`])).rows[0];
  if (!row?.props) return 'balanced';
  try {
    const parsed = JSON.parse(String(row.props)) as { style?: unknown };
    return parseStoredBoxingStyle(parsed.style);
  } catch {
    return 'balanced';
  }
}

async function saveMainEventStyles(
  client: PoolClientLike,
  boutId: string,
  aStyle: BoxingStyle,
  bStyle: BoxingStyle,
): Promise<void> {
  const key = `boxing_bout_style:${boutId}`;
  const props = JSON.stringify({ aStyle, bStyle });
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, NULL, 'boxing_bout_style', $2)
     ON CONFLICT (id) DO UPDATE SET props = EXCLUDED.props, at = now()`,
    [key, props],
  );
}

async function loadMainEventStyles(
  client: PoolClientLike,
  boutId: string,
): Promise<{ aStyle: BoxingStyle; bStyle: BoxingStyle }> {
  const row = (await client.query('SELECT props FROM telemetry WHERE id=$1', [`boxing_bout_style:${boutId}`])).rows[0];
  if (!row?.props) return { aStyle: 'balanced', bStyle: 'balanced' };
  try {
    const parsed = JSON.parse(String(row.props)) as { aStyle?: unknown; bStyle?: unknown };
    return {
      aStyle: parseStoredBoxingStyle(parsed.aStyle),
      bStyle: parseStoredBoxingStyle(parsed.bStyle),
    };
  } catch {
    return { aStyle: 'balanced', bStyle: 'balanced' };
  }
}

async function clearMainEventStyles(client: PoolClientLike, boutId: string): Promise<void> {
  await client.query('DELETE FROM telemetry WHERE id=$1', [`boxing_bout_style:${boutId}`]);
}

function styleMatchupEdge(a: BoxingStyle, b: BoxingStyle): number {
  if ((a === 'brawler' && b === 'counter') || (a === 'counter' && b === 'outboxer') || (a === 'outboxer' && b === 'brawler')) {
    return 0.08;
  }
  if ((b === 'brawler' && a === 'counter') || (b === 'counter' && a === 'outboxer') || (b === 'outboxer' && a === 'brawler')) {
    return -0.08;
  }
  return 0;
}

function npcBoxerProfile(tier: { id: string; form: number }): { power: number; chin: number; speed: number; style: BoxingStyle } {
  const preset = NPC_BOXER_PROFILES[tier.id];
  if (preset) return preset;
  const third = Math.floor(Number(tier.form) / 3);
  return { power: third, chin: third, speed: Number(tier.form) - third * 2, style: 'balanced' };
}

function simulateBoxingBout(a: BoxerProfile, b: BoxerProfile): {
  scoreA: number;
  scoreB: number;
  aWon: boolean;
  rounds: BoxingRoundSummary[];
  styleEdgeA: number;
} {
  const wA = BOXING_STYLE_WEIGHTS[a.style];
  const wB = BOXING_STYLE_WEIGHTS[b.style];
  const edgeA = styleMatchupEdge(a.style, b.style);
  const edgeB = -edgeA;
  const mA = a.mult ?? 1;
  const mB = b.mult ?? 1;
  const koSpikeA = Math.max(0, a.power * wA.power - b.chin * wB.chin) * 0.45;
  const koSpikeB = Math.max(0, b.power * wB.power - a.chin * wA.chin) * 0.45;

  const roundVar = Math.max(1, Math.floor(BOXING.VARIANCE / 3));
  const r3Var = Math.max(1, BOXING.VARIANCE - roundVar * 2);
  let scoreA = 0;
  let scoreB = 0;
  let rounds: BoxingRoundSummary[] = [];
  for (let tries = 0; tries < 25; tries++) {
    const r1A = ((a.speed * wA.speed * 0.85 + a.power * wA.power * 0.15) * (1 + edgeA * (1 + a.speed / 50)) + rand(0, roundVar)) * mA;
    const r1B = ((b.speed * wB.speed * 0.85 + b.power * wB.power * 0.15) * (1 + edgeB * (1 + b.speed / 50)) + rand(0, roundVar)) * mB;
    const r2A = (a.power * wA.power * 0.75 + a.chin * wA.chin * 0.25 + koSpikeA + rand(0, roundVar)) * mA;
    const r2B = (b.power * wB.power * 0.75 + b.chin * wB.chin * 0.25 + koSpikeB + rand(0, roundVar)) * mB;
    const r3A = (a.chin * wA.chin * 0.75 + a.speed * wA.speed * 0.15 + a.power * wA.power * 0.10 + rand(0, r3Var)) * mA;
    const r3B = (b.chin * wB.chin * 0.75 + b.speed * wB.speed * 0.15 + b.power * wB.power * 0.10 + rand(0, r3Var)) * mB;

    scoreA = Math.round((r1A + r2A + r3A) * 10) / 10;
    scoreB = Math.round((r1B + r2B + r3B) * 10) / 10;

    const r1Win = r1A >= r1B ? a : b;
    const r1Lose = r1A >= r1B ? b : a;
    const r1Edge = r1A >= r1B ? edgeA : edgeB;
    const r1Note = r1Edge > 0
      ? `${r1Win.name} (${r1Win.style}) reads ${r1Lose.name}'s rhythm and takes the early initiative.`
      : `${r1Win.name} beats ${r1Lose.name} to the jab and controls range.`;

    const r2Win = r2A >= r2B ? a : b;
    const r2Lose = r2A >= r2B ? b : a;
    const r2Spike = r2A >= r2B ? koSpikeA : koSpikeB;
    const r2Note = r2Spike >= 4
      ? `${r2Win.name} cracks ${r2Lose.name}'s chin with a heavy knockdown surge.`
      : r2Win.chin >= r2Lose.power
        ? `${r2Win.name}'s chin absorbs the heavy leather and answers cleanly.`
        : `${r2Win.name} edges the pocket exchanges in round two.`;

    const r3Win = r3A >= r3B ? a : b;
    const r3Lose = r3A >= r3B ? b : a;
    const r3Note = `${r3Win.name} outlasts ${r3Lose.name} down the stretch on grit and late composure.`;

    rounds = [
      { round: 1, winner: r1Win.name, note: r1Note },
      { round: 2, winner: r2Win.name, note: r2Note },
      { round: 3, winner: r3Win.name, note: r3Note },
    ];
    if (scoreA !== scoreB) break;
  }
  if (scoreA === scoreB) scoreA = Math.round((scoreA + 0.1) * 10) / 10;
  return { scoreA, scoreB, aWon: scoreA > scoreB, rounds, styleEdgeA: edgeA };
}

function scaledStatsForSnapshot(
  f: Record<string, unknown>,
  snapshotForm: number,
): { power: number; chin: number; speed: number } {
  const p = Number(f.power);
  const c = Number(f.chin);
  const s = Number(f.speed);
  const live = p + c + s;
  if (!(live > 0) || live === snapshotForm) return { power: p, chin: c, speed: s };
  const ratio = snapshotForm / live;
  return { power: p * ratio, chin: c * ratio, speed: s * ratio };
}

const injured = (f: DomainValue) => f.injured_until && new Date(f.injured_until) > new Date();
const onCooldown = (f: DomainValue) => coolLeft(f.exhib_at);
const requireRested = (f: DomainValue) => {
  const left = onCooldown(f);
  if (left) throw new GameError('cooldown', `${f.name} needs ${coolWait(left)} to rest before another fight.`,
    { cooldownSeconds: left });
};
const booked = (f: DomainValue) => f.booked_until && new Date(f.booked_until) > new Date(); // (step three) on a MAIN EVENT card
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));
const form = (f: DomainValue) => Number(f.power) + Number(f.chin) + Number(f.speed);
const secsTo = (t: DomainValue) => (t && new Date(t) > new Date()) ? Math.ceil((new Date(t).getTime() - Date.now()) / 1000) : 0;
const unavailableCalloutReason = (f: DomainValue) => {
  if (!f || !f.alive) return 'gone';
  if (injured(f)) return 'injured';
  if (booked(f)) return 'booked';
  if (onCooldown(f)) return 'resting';
  return null;
};
async function requireNotCalloutReserved(client: PoolClientLike, ...fighters: DomainValue[]) {
  const title = (await client.query('SELECT holder_fighter, callout_fighter, callout_deadline FROM boxing_title WHERE id=1 FOR UPDATE')).rows[0];
  const reserved = title?.callout_fighter && fighters.find((f: DomainValue) =>
    f?.id === title.callout_fighter || f?.id === title.holder_fighter);
  if (reserved) throw new GameError('callout_reserved', `${reserved.name} is committed to a pending title callout.`,
    { calloutSeconds: secsTo(title.callout_deadline) });
  return title;
}

// Canonical lock helper for callers (e.g. sabotage()) that already hold `fighters FOR UPDATE`
// and need a TOCTOU-free set of title/callout/Main-Event reserved fighter IDs.
// Preserves canonical lock order: characters -> fighters (id ASC) -> boxing_title -> boxing_bouts (id ASC).
export async function reservedBoxingFighterIds(client: PoolClientLike): Promise<Set<string>> {
  const reserved = new Set<string>();
  const titleRow = (await client.query('SELECT holder_fighter, callout_fighter FROM boxing_title WHERE id=1 FOR SHARE')).rows[0];
  if (titleRow?.callout_fighter) {
    if (titleRow.holder_fighter) reserved.add(String(titleRow.holder_fighter));
    reserved.add(String(titleRow.callout_fighter));
  }
  const bookedBouts = (await client.query("SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' ORDER BY id ASC FOR SHARE")).rows;
  for (const b of bookedBouts) {
    if (b.a_fighter) reserved.add(String(b.a_fighter));
    if (b.b_fighter) reserved.add(String(b.b_fighter));
  }
  return reserved;
}
const mainEventMs = () => Number(process.env.MAIN_EVENT_MS) || BOXING.MAIN_EVENT_MS;
const calloutMs = () => Number(process.env.CALLOUT_MS) || BOXING.CALLOUT_MS; // the champ's accept window (TEST-ONLY env)

const bumpLegend = async (client: PoolClientLike, accountId: DomainValue) => {
  await ensureWeeklyBulletinSnapshot(client, accountId, 'boxing_wins');
  return client.query('UPDATE account_persistent SET boxing_wins = boxing_wins + 1 WHERE account_id=$1', [accountId]);
};

const MAIN_EVENT_MIN_QUALIFYING_POT = Math.max(10_000, BOXING.BET_MIN * 2);

async function applyBeltResult(
  client: PoolClientLike,
  winnerF: DomainValue,
  winnerChar: DomainValue,
  loserF: DomainValue,
  opts: { allowVacant?: boolean } = {},
) {
  const title = (await client.query('SELECT * FROM boxing_title WHERE id=1 FOR UPDATE')).rows[0];
  if (!title) return { belt: false, defended: false, holderChar: null };
  if (title.holder_fighter === winnerF.id) { // the champ defended
    await client.query('UPDATE boxing_title SET defenses=$1, last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1',
      [Number(title.defenses) + 1]);
    return { belt: false, defended: true, holderChar: title.holder_char || null };
  }
  const canClaimVacant = opts.allowVacant !== false;
  if ((title.holder_fighter == null && canClaimVacant) || title.holder_fighter === loserF.id) { // vacant (if qualifying) / beat the champ
    await client.query('UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name=$3, since=now(), defenses=0, last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1',
      [winnerF.id, winnerChar, winnerF.name]);
    return { belt: true, defended: false, holderChar: winnerChar || null };
  }
  return { belt: false, defended: false, holderChar: title.holder_char || null };
}

function contenderOf(
  rows: DomainValue,
  beltFighterId: DomainValue,
  beltHolderChar: DomainValue = null,
  holderGangId: DomainValue = null,
  opts: { holderCrewId?: string | null; holderSpouseAccountId?: string | null; holderAgentFlag?: boolean | null } = {},
) {
  return rows.filter((f: DomainValue) =>
    f.id !== beltFighterId
    && (!beltHolderChar || f.character_id !== beltHolderChar)
    && (!holderGangId || !f.gang_id || f.gang_id !== holderGangId)
    && (!opts.holderCrewId || !f.crew_id || String(f.crew_id) !== String(opts.holderCrewId))
    && (!opts.holderSpouseAccountId || !f.account_id || String(f.account_id) !== String(opts.holderSpouseAccountId))
    && (opts.holderAgentFlag == null || Boolean(f.agent_flag) === Boolean(opts.holderAgentFlag))
    && !f.is_npc
    && Number(f.wins) >= 1)
    .sort((a: DomainValue, b: DomainValue) =>
      Number(b.wins) - Number(a.wins) || form(b) - form(a) || String(a.id).localeCompare(String(b.id)))[0] || null;
}

export async function enforceBeltDefense(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t0 = (await client.query('SELECT * FROM boxing_title WHERE id=1 AND holder_fighter IS NOT NULL')).rows[0];
    if (!t0) { await client.query('ROLLBACK'); return {}; }
    const preCallout = (t0.callout_fighter && t0.callout_deadline && Date.now() >= new Date(t0.callout_deadline).getTime())
      ? t0.callout_fighter
      : null;
    if (preCallout) {
      await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [preCallout]);
    }
    const t = (await client.query('SELECT * FROM boxing_title WHERE id=1 AND holder_fighter IS NOT NULL FOR UPDATE')).rows[0];
    if (!t) { await client.query('ROLLBACK'); return {}; }
    const holderRow = t.holder_char
      ? (await client.query(
        `SELECT c.alive, c.account_id, COALESCE(ap.agent_flag, false) AS agent_flag
           FROM characters c
           LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE c.id=$1`,
        [t.holder_char],
      )).rows[0]
      : null;
    const holderFighter = t.holder_fighter
      ? (await client.query('SELECT 1 FROM fighters WHERE id=$1', [t.holder_fighter])).rows[0]
      : null;
    if (!holderRow?.alive || !holderFighter) {
      await client.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL, since=NULL, defenses=0, last_defense=NULL, callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
      await client.query('COMMIT');
      return { stripped: true, vacated: true, reason: 'dead', fighter: t.holder_name };
    }
    if (t.callout_fighter && t.callout_deadline && Date.now() >= new Date(t.callout_deadline).getTime()) {
      if (t.callout_fighter !== preCallout) { await client.query('ROLLBACK'); return {}; }
      const chal = (await client.query(
        `SELECT f.*, c.alive, c.account_id, COALESCE(ap.agent_flag, false) AS agent_flag
           FROM fighters f
           LEFT JOIN characters c ON c.id=f.character_id
           LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE f.id=$1`,
        [t.callout_fighter],
      )).rows[0];
      const openBout = chal
        ? (await client.query("SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_fighter=$1 OR b_fighter=$1) LIMIT 1", [chal.id])).rows[0]
        : null;
      const collusion = (chal && t.holder_char && chal.character_id)
        ? await collusionReasonBetween(
          client,
          { characterId: t.holder_char, accountId: holderRow.account_id },
          { characterId: chal.character_id, accountId: chal.account_id },
        )
        : null;
      const cohortMismatch = Boolean(chal && Boolean(holderRow.agent_flag) !== Boolean(chal.agent_flag));
      const unavailable = unavailableCalloutReason(chal)
        || (openBout ? 'booked' : null)
        || collusion
        || (cohortMismatch ? 'agent_market' : null);
      if (!unavailable) { // crown an available challenger — you can't duck the #1 contender
        await client.query('UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name=$3, since=now(), defenses=0, last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1',
          [chal.id, chal.character_id, chal.name]);
        if (t.holder_char) await notify(client, t.holder_char, 'belt_ducked', { challenger: chal.name });
        await notify(client, chal.character_id, 'belt_won_callout', { was: t.holder_name, fighter: chal.name });
        bus.emit('streets', { type: 'belt_ducked', champion: t.holder_name, challenger: chal.name });
        await client.query('COMMIT');
        return { ducked: true, champion: t.holder_name, newChampion: chal.name };
      }
      await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
      await client.query('COMMIT');
      return { voided: true, challenger: chal?.name || null, reason: unavailable };
    }
    const clock = t.last_defense || t.since;
    if (clock && Date.now() - new Date(clock).getTime() > BOXING.DEFENSE_MS) {
      if (t.callout_fighter) {
        await client.query('ROLLBACK');
        return {};
      }
      const champOpenBout = (await client.query(
        "SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_fighter=$1 OR b_fighter=$1) LIMIT 1",
        [t.holder_fighter],
      )).rows[0];
      if (champOpenBout) {
        await client.query('ROLLBACK');
        return {};
      }
      await client.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL, since=NULL, defenses=0, last_defense=NULL, callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
      if (t.holder_char) await notify(client, t.holder_char, 'belt_stripped', { fighter: t.holder_name, defenses: Number(t.defenses) });
      bus.emit('streets', { type: 'belt_stripped', fighter: t.holder_name });
      await client.query('COMMIT');
      return { stripped: true, fighter: t.holder_name };
    }
    await client.query('ROLLBACK');
    return {};
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); return {}; }
  finally { client.release(); }
}

// ── THE CALLOUT (step five) — the #1 contender forces a mandatory title fight ──
export async function callOutChamp(ch: CharacterRecord, fighterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No callouts from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work a corner.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const t0 = (await client.query('SELECT * FROM boxing_title WHERE id=1')).rows[0];
  if (!t0 || !t0.holder_fighter) throw new GameError('no_champ', 'There is no champion to call out.');
  if (t0.holder_char === ch.id) throw new GameError('self', "You hold the belt — you can't call yourself out.");
  if (t0.callout_fighter) throw new GameError('callout_exists', "The champ's already been called out.");
  const holderInfo0 = t0.holder_char
    ? (await client.query(
      `SELECT c.id, c.account_id, c.alive, gm.gang_id, cm.crew_id, COALESCE(ap.agent_flag, false) AS agent_flag
         FROM characters c
         LEFT JOIN gang_members gm ON gm.character_id = c.id
         LEFT JOIN crew_members cm ON cm.account_id = c.account_id
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.id=$1`,
      [t0.holder_char],
    )).rows[0]
    : null;
  if (!holderInfo0 || !holderInfo0.alive) {
    throw new GameError('no_champ', 'The champion is no longer on the street.');
  }
  if (Boolean(h.acct?.agent_flag) !== Boolean(holderInfo0.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent boxing stables compete in separate divisions.');
  }
  const preCollusion = await collusionReasonBetween(
    client,
    { characterId: ch.id, accountId: ch.account_id, gangId: h.owned.gangId, crewId: h.owned.crewId },
    { characterId: holderInfo0.id, accountId: holderInfo0.account_id, gangId: holderInfo0.gang_id, crewId: holderInfo0.crew_id },
  );
  if (preCollusion === 'family') throw new GameError('family', "They're family — no family matchups.");
  if (preCollusion === 'crew') throw new GameError('crew', "They're in your crew — no crew matchups.");
  if (preCollusion === 'spouse') throw new GameError('spouse', 'Married spouses cannot call each other out for the belt.');
  const holderSpouseRow0 = holderInfo0.account_id
    ? (await client.query(
      'SELECT CASE WHEN account_a=$1 THEN account_b ELSE account_a END AS spouse FROM dynasty_marriages WHERE accepted AND (account_a=$1 OR account_b=$1) LIMIT 1',
      [holderInfo0.account_id],
    )).rows[0]
    : null;
  const rows = (await client.query(
    `SELECT f.*, c.is_npc, c.account_id, gm.gang_id, cm.crew_id, COALESCE(ap.agent_flag, false) AS agent_flag
       FROM fighters f
       JOIN characters c ON c.id=f.character_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id=f.character_id
       LEFT JOIN crew_members cm ON cm.account_id=c.account_id
       LEFT JOIN account_persistent ap ON ap.account_id=c.account_id`,
  )).rows;
  const top = contenderOf(rows, t0.holder_fighter, t0.holder_char, holderInfo0.gang_id || null, {
    holderCrewId: holderInfo0.crew_id || null,
    holderSpouseAccountId: holderSpouseRow0?.spouse || null,
    holderAgentFlag: Boolean(holderInfo0.agent_flag),
  });
  if (!top || top.character_id !== ch.id || top.id !== String(fighterId)) throw new GameError('not_contender', 'Only the #1 contender can call out the champ.');
  const [first, second] = [top.id, t0.holder_fighter].sort();
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [second]);
  const f = (await client.query('SELECT * FROM fighters WHERE id=$1', [top.id])).rows[0];
  const champF = (await client.query('SELECT * FROM fighters WHERE id=$1', [t0.holder_fighter])).rows[0];
  const title = (await client.query('SELECT * FROM boxing_title WHERE id=1 FOR UPDATE')).rows[0];
  if (!title || !title.holder_fighter) throw new GameError('no_champ', 'There is no champion to call out.');
  if (title.holder_char === ch.id) throw new GameError('self', "You hold the belt — you can't call yourself out.");
  if (title.callout_fighter) throw new GameError('callout_exists', "The champ's already been called out.");
  if (title.holder_fighter !== t0.holder_fighter)
    throw new GameError('contention', 'The belt changed hands under you — try again.');
  if (!champF || champF.character_id !== title.holder_char)
    throw new GameError('contention', 'The champion changed under you — try again.');
  const holderLive = (await client.query(
    `SELECT c.id, c.account_id, c.alive, COALESCE(ap.agent_flag, false) AS agent_flag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.id=$1`,
    [title.holder_char],
  )).rows[0];
  if (!holderLive || !holderLive.alive) {
    throw new GameError('no_champ', 'The champion is no longer on the street.');
  }
  if (Boolean(h.acct?.agent_flag) !== Boolean(holderLive.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent boxing stables compete in separate divisions.');
  }
  const liveCollusion = await collusionReasonBetween(
    client,
    { characterId: ch.id, accountId: ch.account_id },
    { characterId: holderLive.id, accountId: holderLive.account_id },
  );
  if (liveCollusion === 'family') throw new GameError('family', "They're family — no family matchups.");
  if (liveCollusion === 'crew') throw new GameError('crew', "They're in your crew — no crew matchups.");
  if (liveCollusion === 'spouse') throw new GameError('spouse', 'Married spouses cannot call each other out for the belt.');
  if (injured(f)) throw new GameError('injured', 'Your fighter is laid up — heal before you call anybody out.');
  if (booked(f)) throw new GameError('booked', 'Your fighter is already on a card.');
  requireRested(f);
  if (injured(champF)) throw new GameError('champ_unavailable', 'The champion is laid up and cannot accept a callout.');
  if (booked(champF)) throw new GameError('champ_unavailable', 'The champion is already committed to another card.');
  const openBout = (await client.query(
    "SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' AND (a_fighter IN ($1,$2) OR b_fighter IN ($1,$2)) ORDER BY id ASC FOR UPDATE",
    [f.id, champF.id],
  )).rows[0];
  if (openBout) {
    const mineOpen = openBout.a_fighter === f.id || openBout.b_fighter === f.id;
    throw new GameError(
      mineOpen ? 'booked' : 'champ_unavailable',
      mineOpen ? 'Your fighter is already on an unsettled card.' : 'The champion is already committed to an unsettled card.',
    );
  }
  const champRest = onCooldown(champF);
  if (champRest) throw new GameError('champ_unavailable', `The champion needs ${coolWait(champRest)} to rest before a callout.`,
    { cooldownSeconds: champRest });
  const deadline = new Date(Date.now() + calloutMs());
  await client.query('UPDATE boxing_title SET callout_fighter=$1, callout_char=$2, callout_deadline=$3 WHERE id=1', [f.id, ch.id, deadline]);
  await h.notify(client, title.holder_char, 'boxing_callout', { by: ch.name, challenger: f.name, champion: title.holder_name, acceptWithinSeconds: Math.ceil(calloutMs() / 1000) });
  bus.emit('streets', { type: 'boxing_callout', by: ch.name, challenger: f.name, champion: title.holder_name });
  await h.track(client, ch.account_id, 'boxing_callout', {});
  return { ok: true, champion: title.holder_name, challenger: f.name, acceptWithinSeconds: Math.ceil(calloutMs() / 1000) };
}

export async function acceptCallout(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't take the fight from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to make the walk.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const t0 = (await client.query('SELECT * FROM boxing_title WHERE id=1')).rows[0];
  if (!t0 || !t0.callout_fighter) throw new GameError('no_callout', 'Nobody has called you out.');
  if (t0.holder_char !== ch.id) throw new GameError('not_champ', 'Only the champion can accept the challenge.');
  const [first, second] = [t0.holder_fighter, t0.callout_fighter].sort();
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [second]);
  const title = (await client.query('SELECT * FROM boxing_title WHERE id=1 FOR UPDATE')).rows[0];
  if (!title || !title.callout_fighter) throw new GameError('no_callout', 'Nobody has called you out.');
  if (title.holder_char !== ch.id) throw new GameError('not_champ', 'Only the champion can accept the challenge.');
  if (title.holder_fighter !== t0.holder_fighter || title.callout_fighter !== t0.callout_fighter)
    throw new GameError('contention', 'The card shifted under you — try again.'); // fighters changed; the locked pair is stale
  if (title.callout_deadline && Date.now() >= new Date(title.callout_deadline).getTime())
    throw new GameError('callout_expired', 'The callout window has closed; the belt worker decides the result.');
  const champF = (await client.query('SELECT * FROM fighters WHERE id=$1', [title.holder_fighter])).rows[0];
  const chalF = (await client.query('SELECT * FROM fighters WHERE id=$1', [title.callout_fighter])).rows[0];
  const chalChar = title.callout_char
    ? (await client.query(
      `SELECT c.id, c.account_id, c.alive, COALESCE(ap.agent_flag, false) AS agent_flag
         FROM characters c
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.id=$1`,
      [title.callout_char],
    )).rows[0]
    : null;
  if (!champF || champF.character_id !== ch.id) throw new GameError('no_fighter', 'You no longer hold the belt.');
  if (!chalF || !chalChar || !chalChar.alive || String(chalF.character_id) !== String(title.callout_char)) { // the challenger or fighter is gone/dead/banned — commit the void instead of rolling back on throw
    await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
    return { ok: true, voided: true, reason: 'gone', message: 'The challenger is no longer in the game; callout cleared.' };
  }
  if (Boolean(h.acct?.agent_flag) !== Boolean(chalChar.agent_flag)) {
    await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
    return { ok: true, voided: true, reason: 'agent_market', message: 'Cross-cohort callout voided.' };
  }
  const acceptCollusion = await collusionReasonBetween(
    client,
    { characterId: ch.id, accountId: ch.account_id },
    { characterId: chalChar.id, accountId: chalChar.account_id },
  );
  if (acceptCollusion) {
    await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
    return { ok: true, voided: true, reason: acceptCollusion, message: 'Callout voided due to shared family, crew, or marriage ties.' };
  }
  if (injured(champF)) throw new GameError('injured', 'Your fighter is laid up — heal before defending.');
  if (injured(chalF)) throw new GameError('challenger_unavailable', 'The challenger is laid up; their callout cannot cost you the belt.');
  if (booked(champF)) throw new GameError('booked', 'Your fighter is already on a card.');
  if (booked(chalF)) throw new GameError('challenger_unavailable', 'The challenger booked another card; their callout cannot cost you the belt.');
  const openBout = (await client.query(
    "SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' AND (a_fighter IN ($1,$2) OR b_fighter IN ($1,$2)) ORDER BY id ASC FOR UPDATE",
    [champF.id, chalF.id],
  )).rows[0];
  if (openBout) {
    const champOpen = openBout.a_fighter === champF.id || openBout.b_fighter === champF.id;
    throw new GameError(
      champOpen ? 'booked' : 'challenger_unavailable',
      champOpen ? 'Your fighter is already on an unsettled card.' : 'The challenger is already on an unsettled card; their callout cannot cost you the belt.',
    );
  }
  requireRested(champF);
  const challengerRest = onCooldown(chalF);
  if (challengerRest) throw new GameError('challenger_unavailable', `The challenger needs ${coolWait(challengerRest)} to rest; their callout cannot cost you the belt.`,
    { cooldownSeconds: challengerRest });
  const id = crypto.randomUUID();
  const resolvesAt = new Date(Date.now() + mainEventMs());
  const champStyle = await loadFighterDefenseStyle(client, String(champF.id));
  const chalStyle = await loadFighterDefenseStyle(client, String(chalF.id));
  await client.query(
    `INSERT INTO boxing_bouts (id, a_char, a_fighter, a_name, b_char, b_fighter, b_name, a_form, b_form, resolves_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ch.id, champF.id, champF.name, title.callout_char, chalF.id, chalF.name, form(champF), form(chalF), resolvesAt]);
  await saveMainEventStyles(client, id, champStyle, chalStyle);
  await client.query('UPDATE fighters SET booked_until=$2 WHERE id IN ($1,$3)', [champF.id, resolvesAt, chalF.id]);
  await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1'); // consumed into the booked title card
  await h.notify(client, title.callout_char, 'boxing_callout_accepted', { champion: champF.name, challenger: chalF.name });
  bus.emit('streets', { type: 'boxing_title_fight', card: `${champF.name} v ${chalF.name}` });
  await h.track(client, ch.account_id, 'boxing_callout_accept', {});
  return { ok: true, bout: id, card: `${champF.name} vs ${chalF.name}`, titleBout: true, closesSeconds: Math.ceil(mainEventMs() / 1000) };
}

// ── the stable: sign a contender (up to STABLE_MAX). A cash SINK; stats rolled. ──
export async function recruitFighter(ch: CharacterRecord, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't sign a fighter from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to sign a fighter.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < BOXING.MANAGER_MIN_LEVEL)
    throw new GameError('level', `Managing a fighter opens up at level ${BOXING.MANAGER_MIN_LEVEL}.`);
  const n = String(name || '').trim();
  if (n.length < 3 || n.length > 24) throw new GameError('name', "A fighter's name runs 3–24 characters.");
  if (!/^[\w .,'&-]+$/.test(n)) throw new GameError('name', 'Letters, numbers and simple punctuation only.');
  const count = Number((await client.query('SELECT COUNT(*) n FROM fighters WHERE character_id=$1', [ch.id])).rows[0].n);
  if (count >= BOXING.STABLE_MAX) throw new GameError('stable_full', `Your stable is full (${BOXING.STABLE_MAX} fighters).`);
  if (Number(ch.cash) < BOXING.RECRUIT_COST) throw new GameError('cash', `Signing a fighter runs ${usd(BOXING.RECRUIT_COST)}.`);
  ch.cash = Number(ch.cash) - BOXING.RECRUIT_COST;
  const id = crypto.randomUUID();
  const power = rand(BOXING.STAT_MIN, BOXING.STAT_MAX), chin = rand(BOXING.STAT_MIN, BOXING.STAT_MAX), speed = rand(BOXING.STAT_MIN, BOXING.STAT_MAX);
  await client.query('INSERT INTO fighters (id, character_id, name, power, chin, speed) VALUES ($1,$2,$3,$4,$5,$6)', [id, ch.id, n, power, chin, speed]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -BOXING.RECRUIT_COST, reason: 'boxing:recruit' });
  await bumpStanding(client, h, ch, 'cornerman', 3, { action: 'sign' }); // signing a contender is big business with the corner
  await h.track(client, ch.account_id, 'boxing_recruit', {});
  return { ok: true, id, name: n, power, chin, speed, stable: count + 1 };
}

async function myFighter(client: PoolClientLike, ch: CharacterRecord, fighterId: DomainValue) {
  const f = (await client.query('SELECT * FROM fighters WHERE id=$1 FOR UPDATE', [fighterId])).rows[0];
  if (!f || f.character_id !== ch.id) throw new GameError('no_fighter', "That's not one of your fighters.");
  return f;
}

export async function trainFighter(ch: CharacterRecord, fighterId: DomainValue, stat: DomainValue, client: PoolClientLike, h: ActionContext) {
  const s = String(stat || '');
  if (!BOXING.STATS.includes(s)) throw new GameError('bad_stat', 'Train power, chin or speed.');
  if (jailed(ch)) throw new GameError('jailed', 'No gym time from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the gym.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const f = await myFighter(client, ch, fighterId);
  if (injured(f)) throw new GameError('injured', 'That fighter is laid up — let them heal before hitting the gym.');
  if (booked(f)) throw new GameError('booked', "That fighter is on a card — no changing their form before the bell."); // freeze form during the betting window
  const openBout = (await client.query(
    "SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_fighter=$1 OR b_fighter=$1) ORDER BY id ASC FOR UPDATE",
    [f.id],
  )).rows[0];
  if (openBout) throw new GameError('booked', "That fighter is on an unsettled main event card — no changing their form before the bell.");
  if (Number(f[s]) >= BOXING.STAT_CAP) throw new GameError('maxed', `Their ${s} is already maxed (${BOXING.STAT_CAP}).`);
  if (Number(ch.energy) < BOXING.TRAIN_ENERGY) throw new GameError('energy', `Need ${BOXING.TRAIN_ENERGY} energy to run a session.`);
  const estate = await estateBonusesOf(client, ch.account_id);
  const kitUsed = ch.account_id
    ? (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:cornerman_kit', 20)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:cornerman_kit', 20)).worn
    : false;
  const kitMult = kitUsed ? 1.2 : 1;
  const baseCost = Math.round(BOXING.TRAIN_COST * npcMult(h, 'cornerman', 1, UNDERWORLD.FX.CORNER_TRAIN_MULT));
  const cost = Math.round(baseCost / estate.boxingTrainMult);
  const baseGain = BOXING.TRAIN_GAIN + (npcTier(h, 'cornerman') >= 3 ? UNDERWORLD.FX.CORNER_GAIN : 0);
  const scaledGain = baseGain * estate.boxingTrainMult * kitMult;
  const bonusGain = (scaledGain - Math.floor(scaledGain)) > 0 && Math.random() < (scaledGain - Math.floor(scaledGain)) ? 1 : 0;
  const gain = Math.floor(scaledGain) + bonusGain;
  if (Number(ch.cash) < cost) throw new GameError('cash', `A training session runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.energy = Number(ch.energy) - BOXING.TRAIN_ENERGY;
  const nv = Math.min(BOXING.STAT_CAP, Number(f[s]) + gain); // absolute write (pg-mem INT-arith quirk)
  await client.query(`UPDATE fighters SET ${s}=$2 WHERE id=$1`, [f.id, nv]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'boxing:train' });
  await bumpStanding(client, h, ch, 'cornerman', 1, { action: 'train' }); // gym work is the corner's business (the daily-lead task)
  await h.track(client, ch.account_id, 'boxing_train', { stat: s, estateMult: estate.boxingTrainMult, kitUsed });
  return { ok: true, fighter: f.name, stat: s, value: nv, spent: cost, cap: BOXING.STAT_CAP, estateMult: estate.boxingTrainMult, bonusGain, ...(kitUsed ? { cornermanKitUsed: true } : {}) };
}

export async function listBout(ch: CharacterRecord, fighterId: DomainValue, stake: DomainValue, client: PoolClientLike, _h: ActionContext, styleInput?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No listing bouts from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to book bouts.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const f = await myFighter(client, ch, fighterId);
  let v: number | null = null;
  if (stake != null) {
    const parsed = parseStrictInt(stake, 'stake', `Bout stakes run ${usd(BOXING.MIN_STAKE)}–${usd(BOXING.MAX_STAKE)} (0 clears).`);
    v = parsed === 0 ? null : parsed;
  }
  if (v != null && !(v >= BOXING.MIN_STAKE && v <= BOXING.MAX_STAKE))
    throw new GameError('stake', `Bout stakes run ${usd(BOXING.MIN_STAKE)}–${usd(BOXING.MAX_STAKE)} (0 clears).`);
  const defenseStyle = styleInput !== undefined ? parseBoxingStyle(styleInput) : undefined;
  await client.query('UPDATE fighters SET bout_limit=$2 WHERE id=$1', [f.id, v]);
  if (v == null) {
    await saveFighterDefenseStyle(client, String(f.id), null);
  } else if (defenseStyle !== undefined) {
    await saveFighterDefenseStyle(client, String(f.id), defenseStyle);
  }
  const activeStyle = v == null ? 'balanced' : (defenseStyle ?? await loadFighterDefenseStyle(client, String(f.id)));
  return { ok: true, fighter: f.name, boutLimit: v, style: activeStyle };
}

async function consumeBoxingTonic(client: PoolClientLike, ch: CharacterRecord, h: ActionContext): Promise<string> {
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

export async function exhibitionBout(
  ch: CharacterRecord,
  fighterId: DomainValue,
  tierId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  styleInput?: unknown,
  useTonic?: unknown,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No fight nights from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work a corner.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const tier = npcBoxerOf(tierId);
  if (!tier) throw new GameError('bad_tier', 'No such exhibition card.');
  const myStyle = parseBoxingStyle(styleInput);
  const f = await myFighter(client, ch, fighterId);
  await requireNotCalloutReserved(client, f);
  if (injured(f)) throw new GameError('injured', 'Your fighter is laid up — let them heal.');
  if (booked(f)) throw new GameError('booked', "That fighter is booked on a main event card.");
  const openBout = (await client.query(
    "SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_fighter=$1 OR b_fighter=$1) ORDER BY id ASC FOR UPDATE",
    [f.id],
  )).rows[0];
  if (openBout) throw new GameError('booked', "That fighter is already on an unsettled main event card.");
  const fCool = onCooldown(f);
  if (fCool) throw new GameError('cooldown', `${f.name} needs to rest before another exhibition — ${coolWait(fCool)} to go.`, { cooldownSeconds: fCool });
  if (Number(ch.cash) < tier.fee) throw new GameError('cash', `${art(tier.name, 'The')} card runs a ${usd(tier.fee)} sanction fee.`);
  const tonicUsed = useTonic === true ? await consumeBoxingTonic(client, ch, h) : null;
  ch.cash = Number(ch.cash) - tier.fee;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tier.fee, reason: 'boxing:fee' });
  const npcProf = npcBoxerProfile(tier);
  const boutKitUsed = ch.account_id
    ? (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:cornerman_kit', 20)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:cornerman_kit', 20)).worn
    : false;
  const kitBoost = boutKitUsed ? 6 : 0;
  const houseCorner = await districtSpeakeasySportBonus(client, ch.loc, h.owned?.gangId, ch.id);
  const perks = statPerksOf(effectiveStat(ch, 'muscle', h.owned), effectiveStat(ch, 'cunning', h.owned), effectiveStat(ch, 'speed', h.owned));
  const fistsL20Mult = hasMasteryUnlock(h.owned, 'fists', 20) ? 1.05 : 1;
  const tonicMult = tonicUsed ? (hasMasteryUnlock(h.owned, 'fists', 30) ? 1.12 : 1.08) : 1;
  const boutMult = houseCorner.powerMult * tonicMult * fistsL20Mult * perks.boxingCoachMult;
  const sim = simulateBoxingBout(
    { name: String(f.name), power: Number(f.power) + kitBoost, chin: Number(f.chin) + kitBoost, speed: Number(f.speed) + kitBoost, style: myStyle, mult: boutMult },
    { name: String(tier.name), power: npcProf.power, chin: npcProf.chin, speed: npcProf.speed, style: npcProf.style },
  );
  const mine = sim.scoreA;
  const theirs = sim.scoreB;
  const win = sim.aWon;
  const cd = Math.round(BOXING.EXHIBITION_CD_MS * npcMult(h, 'cornerman', 2, UNDERWORLD.FX.CORNER_CD_MULT)); // the Cornerman's cutman rests them faster
  await client.query('UPDATE fighters SET exhib_at=$2 WHERE id=$1', [f.id, new Date(Date.now() + cd)]);
  if (win) {
    ch.cash = Number(ch.cash) + tier.purse;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: tier.purse, reason: 'boxing:purse' });
    await client.query('UPDATE fighters SET wins=$2 WHERE id=$1', [f.id, Number(f.wins) + 1]);
    await bumpLegend(client, ch.account_id);
    const tierIdx = Math.max(0, (BOXING.NPC_TIERS || []).findIndex((t: DomainValue) => t.id === tier.id));
    const repGain = Math.min(90, 12 + tierIdx * 12 + Math.floor(levelOf(Number(ch.respect)) / 2));
    gainRespect(h, ch, repGain);
  }
  let injuredMs = 0;
  if (!win) {
    injuredMs = Math.round(BOXING.INJURY_MS * masteryFx(h, 'fists'));
    await client.query('UPDATE fighters SET losses=$2, injured_until=$3 WHERE id=$1', [f.id, Number(f.losses) + 1, new Date(Date.now() + injuredMs)]);
  }
  await bumpStanding(client, h, ch, 'cornerman', 1, { action: 'exhibition' }); // working the card is the corner's business
  await bumpMastery(client, h, ch, 'fists', 'exhibition');
  await h.bumpDaily(client, ch.id, 'boxing', 1);
  await h.rngLog(client, ch.id, `boxing:exhibition:${tier.id}`, mine, `${win ? 'win' : 'loss'} vs ${tier.name} (${mine} vs ${theirs})`);
  await h.track(client, ch.account_id, 'boxing_exhibition', { tier: tier.id, win, style: myStyle, tonicUsed, houseCorner: houseCorner.active });
  return { ok: true, win, opponent: tier.name, fee: tier.fee, purse: win ? tier.purse : 0, net: win ? tier.purse - tier.fee : -tier.fee,
    style: myStyle, opponentStyle: npcProf.style, rounds: sim.rounds,
    ...(boutKitUsed ? { cornermanKitUsed: true } : {}),
    ...(tonicUsed ? { tonicUsed } : {}),
    ...(houseCorner.active ? { houseCorner } : {}),
    ...(perks.boxingCoachMult > 1 ? { coachMult: perks.boxingCoachMult } : {}),
    you: { name: f.name, score: mine, style: myStyle }, them: { name: tier.name, score: theirs, style: npcProf.style },
    injuredSeconds: win ? 0 : Math.ceil(injuredMs / 1000),
    restSeconds: Math.ceil(cd / 1000),
    record: win ? `${Number(f.wins) + 1}-${f.losses}` : `${f.wins}-${Number(f.losses) + 1}` };
}

export async function fightBout(ch: CharacterRecord, opponent: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No fight nights from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work a corner.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (opponent.id === ch.id) throw new GameError('self', "You don't fight your own stable.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent boxing stables compete in separate divisions.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: "They're family — no family matchups.",
    crew: "They're in your crew — no crew matchups.",
    spouse: 'Married spouses cannot fight PvP boxing bouts.',
  });
  const amt = parseStrictInt(body?.stake, 'stake', 'Purse must be a whole-dollar amount.');
  if (amt < BOXING.MIN_STAKE) throw new GameError('min', `The minimum purse is ${usd(BOXING.MIN_STAKE)}.`);
  if (jailed(opponent) || hospitalized(opponent) || safeHoused(opponent) || witproActive(opponent))
    throw new GameError('unavailable', "Their manager can't make a match right now.");
  if (sleepWindowActive(opponent, h.victimAcct))
    throw new GameError('sleeping', "Their manager is off the clock in their home block — wait until they surface.");
  const [first, second] = [String(body?.myFighter || ''), String(body?.theirFighter || '')].sort();
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [second]);
  const f = (await client.query('SELECT * FROM fighters WHERE id=$1', [body?.myFighter])).rows[0];
  const of = (await client.query('SELECT * FROM fighters WHERE id=$1', [body?.theirFighter])).rows[0];
  if (!f || f.character_id !== ch.id) throw new GameError('no_fighter', 'Pick one of your own fighters.');
  if (!of || of.character_id !== opponent.id) throw new GameError('no_opponent', "That fighter isn't in their stable.");
  await requireNotCalloutReserved(client, f, of);
  const limit = of.bout_limit != null ? Math.floor(Number(of.bout_limit)) : 0;
  if (!(limit > 0)) throw new GameError('not_listed', "Their fighter isn't taking bouts.");
  if (amt > limit) throw new GameError('limit', `Their fighter takes bouts up to ${usd(limit)}.`);
  if (injured(f)) throw new GameError('injured_self', 'Your fighter is laid up — let them heal.');
  if (injured(of)) throw new GameError('injured_them', 'Their fighter is laid up right now.');
  if (booked(f)) throw new GameError('booked_self', 'Your fighter is booked on a main event card.');
  if (booked(of)) throw new GameError('booked_them', 'Their fighter is booked on a main event card.');
  const openBout = (await client.query(
    "SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' AND (a_fighter IN ($1,$2) OR b_fighter IN ($1,$2)) ORDER BY id ASC FOR UPDATE",
    [f.id, of.id],
  )).rows[0];
  if (openBout) {
    const mineOpen = openBout.a_fighter === f.id || openBout.b_fighter === f.id;
    throw new GameError(mineOpen ? 'booked_self' : 'booked_them', mineOpen ? 'Your fighter is already on an unsettled card.' : 'Their fighter is already on an unsettled card.');
  }
  requireRested(f);
  requireRested(of);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket for the purse.');
  if (Number(opponent.cash) < amt) throw new GameError('their_cash', "They can't cover the purse right now.");
  const myStyle = parseBoxingStyle(body?.style);
  const theirStyle = await loadFighterDefenseStyle(client, String(of.id));
  const myCoach = statPerksOf(effectiveStat(ch, 'muscle', h.owned), 0, 0).boxingCoachMult;
  const theirCoach = statPerksOf(effectiveStat(opponent, 'muscle', h.victimOwned), 0, 0).boxingCoachMult;
  const sim = simulateBoxingBout(
    { name: String(f.name), power: Number(f.power), chin: Number(f.chin), speed: Number(f.speed), style: myStyle, mult: Number(pathFx(ch, 'contest')) * myCoach },
    { name: String(of.name), power: Number(of.power), chin: Number(of.chin), speed: Number(of.speed), style: theirStyle, mult: Number(pathFx(opponent, 'contest')) * theirCoach },
  );
  const mine = sim.scoreA;
  const theirs = sim.scoreB;
  const win = sim.aWon;
  const pot = amt * 2;
  const rake = Math.ceil(pot * BOXING.RAKE_BPS / 10000);
  const winner = win ? ch : opponent, loser = win ? opponent : ch;
  const winnerF = win ? f : of, loserF = win ? of : f;
  const restsUntil = new Date(Date.now() + BOXING.BOUT_CD_MS);
  await client.query('UPDATE fighters SET exhib_at=$2 WHERE id IN ($1,$3)', [f.id, restsUntil, of.id]);
  loser.cash = Number(loser.cash) - amt;
  winner.cash = Number(winner.cash) + amt - rake; // their own stake never left; net +stake − rake (casino:pvp accounting)
  await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'boxing:bout', counterparty: winner.id });
  await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'boxing:bout', counterparty: loser.id });
  await client.query('UPDATE fighters SET wins=$2 WHERE id=$1', [winnerF.id, Number(winnerF.wins) + 1]);
  const loserFx = masteryFx(win ? { owned: h.victimOwned } : h, 'fists');
  await client.query('UPDATE fighters SET losses=$2, injured_until=$3 WHERE id=$1', [loserF.id, Number(loserF.losses) + 1, new Date(Date.now() + Math.round(BOXING.INJURY_MS * loserFx))]);
  const eligibleLegend = levelOf(Number(loser.respect)) >= BOXING.LEGEND_MIN_LVL;
  if (eligibleLegend) {
    await bumpLegend(client, winner.account_id);
    if (win) {
      const boutRep = Math.min(120, Math.max(15, Math.round(15 + levelOf(Number(opponent.respect)) * 1.2 + Math.floor(amt / 25000) * 5)));
      gainRespect(h, ch, boutRep);
    }
  }
  const { belt: beltWon, defended } = await applyBeltResult(client, winnerF, winner.id, loserF);
  let titleHotLoot: unknown = null;
  if (beltWon && eligibleLegend) {
    await client.query('SAVEPOINT boxing_title_hl');
    try {
      const winnerEstate = await estateBonusesOf(client, String(winner.account_id || ''));
      const winnerAcct = winner.id === ch.id
        ? h.acct
        : (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [winner.account_id])).rows[0];
      const hl = await rollActivityHotLoot(client, winner.id === ch.id ? h : null, winner as CharacterRecord, {
        source: 'boxing_title',
        dropChance: Math.min(0.95, 0.65 * winnerEstate.hotLootLuckMult),
        pityDelta: 1,
        minTier: 'uncommon',
        isHuman: !winnerAcct?.agent_flag,
      });
      titleHotLoot = hl.drop;
      await client.query('RELEASE SAVEPOINT boxing_title_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT boxing_title_hl').catch(() => {});
    }
  }
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]); // half → the buyback, half burns
  await bumpStanding(client, h, ch, 'cornerman', 2, { action: 'fight' }); // fight night is the corner's business
  await bumpMastery(client, h, ch, 'fists', 'bout');
  await h.bumpDaily(client, ch.id, 'boxing', 1);
  await h.rngLog(client, ch.id, `boxing:bout:${of.id}`, mine, `${win ? 'win' : 'loss'} $${amt} (${mine} vs ${theirs})${beltWon ? ' — TITLE' : defended ? ' — TITLE DEFENDED' : ''}`);
  await h.notify(client, opponent.id, 'boxing_bout', { from: ch.name, yours: of.name, mine: f.name, amount: amt, theyWon: !win, belt: beltWon && winner.id === opponent.id });
  bus.emit('streets', { type: 'boxing_bout', by: ch.name, fighters: `${f.name} v ${of.name}`, amount: pot, win, belt: beltWon });
  await h.track(client, ch.account_id, 'boxing_bout', { amt, win, belt: beltWon, style: myStyle });
  return { ok: true, win, purse: amt, rake, net: win ? amt - rake : -amt, belt: beltWon && winner.id === ch.id, defended: defended && winner.id === ch.id,
    style: myStyle, opponentStyle: theirStyle, rounds: sim.rounds,
    ...(titleHotLoot && winner.id === ch.id ? { hotLoot: titleHotLoot } : {}),
    you: { name: f.name, score: mine, style: myStyle }, them: { name: of.name, score: theirs, style: theirStyle },
    restSeconds: Math.ceil(BOXING.BOUT_CD_MS / 1000),
    yourFighter: win ? `${Number(f.wins) + 1}-${f.losses}` : `${f.wins}-${Number(f.losses) + 1}` };
}

// ══ STEP THREE — THE MAIN EVENT (spectator betting) ══

export async function announceMainEvent(ch: CharacterRecord, opponent: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No promoting from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to promote a card.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (opponent.id === ch.id) throw new GameError('self', "You can't headline your own stable against itself.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent boxing stables compete in separate divisions.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: "They're family — no family matchups.",
    crew: "They're in your crew — no crew matchups.",
    spouse: 'Married spouses cannot book Main Event cards against each other.',
  });
  if (jailed(opponent) || hospitalized(opponent) || safeHoused(opponent) || witproActive(opponent))
    throw new GameError('unavailable', "Their manager can't make a match right now.");
  if (sleepWindowActive(opponent, h.victimAcct))
    throw new GameError('sleeping', "Their manager is off the clock in their home block — wait until they surface.");
  const [first, second] = [String(body?.myFighter || ''), String(body?.theirFighter || '')].sort();
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [second]);
  const f = (await client.query('SELECT * FROM fighters WHERE id=$1', [body?.myFighter])).rows[0];
  const of = (await client.query('SELECT * FROM fighters WHERE id=$1', [body?.theirFighter])).rows[0];
  if (!f || f.character_id !== ch.id) throw new GameError('no_fighter', 'Pick one of your own fighters.');
  if (!of || of.character_id !== opponent.id) throw new GameError('no_opponent', "That fighter isn't in their stable.");
  const titleRow = await requireNotCalloutReserved(client, f, of);
  if (titleRow?.holder_fighter && (String(of.id) === String(titleRow.holder_fighter) || String(f.id) === String(titleRow.holder_fighter))) {
    throw new GameError('champ_callout', 'Championship Main Events must be booked via the #1 contender callout flow or a staked PvP bout.');
  }
  if (of.bout_limit == null) throw new GameError('not_listed', "Their fighter isn't taking bouts.");
  if (injured(f)) throw new GameError('injured_self', 'Your fighter is laid up — let them heal.');
  if (injured(of)) throw new GameError('injured_them', 'Their fighter is laid up right now.');
  if (booked(f)) throw new GameError('booked_self', 'Your fighter is already on a card.');
  if (booked(of)) throw new GameError('booked_them', 'Their fighter is already on a card.');
  const openBout = (await client.query(
    "SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' AND (a_fighter IN ($1,$2) OR b_fighter IN ($1,$2)) ORDER BY id ASC FOR UPDATE",
    [f.id, of.id],
  )).rows[0];
  if (openBout) {
    const mineOpen = openBout.a_fighter === f.id || openBout.b_fighter === f.id;
    throw new GameError(mineOpen ? 'booked_self' : 'booked_them', mineOpen ? 'Your fighter is already on an unsettled card.' : 'Their fighter is already on an unsettled card.');
  }
  requireRested(f);
  requireRested(of);
  const aStyle = parseBoxingStyle(body?.style);
  const bStyle = await loadFighterDefenseStyle(client, String(of.id));
  const id = crypto.randomUUID();
  const resolvesAt = new Date(Date.now() + mainEventMs());
  await client.query(
    `INSERT INTO boxing_bouts (id, a_char, a_fighter, a_name, b_char, b_fighter, b_name, a_form, b_form, resolves_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ch.id, f.id, f.name, opponent.id, of.id, of.name, form(f), form(of), resolvesAt]);
  await saveMainEventStyles(client, id, aStyle, bStyle);
  await client.query('UPDATE fighters SET booked_until=$2 WHERE id IN ($1,$3)', [f.id, resolvesAt, of.id]);
  await bumpStanding(client, h, ch, 'cornerman', 2, { action: 'announce' }); // booking a card is the corner's business
  await h.bumpDaily(client, ch.id, 'boxing', 1);
  await h.notify(client, opponent.id, 'boxing_main_event', { from: ch.name, yours: of.name, mine: f.name });
  bus.emit('streets', { type: 'boxing_main_event', card: `${f.name} v ${of.name}`, by: ch.name });
  await h.track(client, ch.account_id, 'boxing_main_event', { style: aStyle });
  return { ok: true, bout: id, card: `${f.name} vs ${of.name}`, style: aStyle, opponentStyle: bStyle, closesSeconds: Math.ceil(mainEventMs() / 1000),
    form: { [f.name]: form(f), [of.name]: form(of) } };
}

export async function placeBoutBet(ch: CharacterRecord, boutId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No action from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to play the book.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const bout = (await client.query("SELECT *, (resolves_at <= now()) AS closed FROM boxing_bouts WHERE id=$1 FOR UPDATE", [boutId])).rows[0];
  if (!bout || bout.status !== 'booked') throw new GameError('no_bout', 'No such open card.');
  if (bout.closed || new Date(bout.resolves_at) <= new Date()) throw new GameError('closed', 'Betting on that card is closed.');
  if (ch.id === bout.a_char || ch.id === bout.b_char) throw new GameError('own_event', "You can't bet on your own card.");
  const fighter = String(body?.fighter || '');
  if (fighter !== bout.a_fighter && fighter !== bout.b_fighter) throw new GameError('bad_fighter', 'Bet on one of the two fighters.');
  const amt = parseStrictInt(body?.amount, 'amount', `Bets must be whole dollars (${usd(BOXING.BET_MIN)}–${usd(BOXING.BET_MAX)}).`);
  if (!(amt >= BOXING.BET_MIN && amt <= BOXING.BET_MAX))
    throw new GameError('amount', `Bets run ${usd(BOXING.BET_MIN)}–${usd(BOXING.BET_MAX)}.`);
  if ((await client.query('SELECT 1 FROM boxing_bets WHERE bout_id=$1 AND bettor_char=$2', [boutId, ch.id])).rows[0])
    throw new GameError('already_bet', "You've already got action on this card.");
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  ch.cash = Number(ch.cash) - amt;
  await client.query('INSERT INTO boxing_bets (bout_id, bettor_char, fighter, amount) VALUES ($1,$2,$3,$4)', [boutId, ch.id, fighter, amt]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'boxing:bet', counterparty: boutId });
  await h.track(client, ch.account_id, 'boxing_bet', { amt });
  return { ok: true, bout: boutId, on: fighter === bout.a_fighter ? bout.a_name : bout.b_name, amount: amt };
}

// ── cancel a booked bout — refund LIVING bettors (escrow → back), burn DEAD bettors' stakes (the
async function cancelBout(client: PoolClientLike, bout: DomainValue, killerCh?: DomainValue) {
  const locked = (await client.query("SELECT * FROM boxing_bouts WHERE id=$1 FOR UPDATE", [bout.id])).rows[0];
  if (!locked || locked.status !== 'booked') return; // already resolved/cancelled — no double refund
  bout = locked;
  const bets = (await client.query(
    'SELECT b.bettor_char, b.amount, c.alive FROM boxing_bets b LEFT JOIN characters c ON c.id=b.bettor_char WHERE b.bout_id=$1 ORDER BY b.bettor_char', [bout.id])).rows;
  for (const b of bets) {
    const amt = Number(b.amount);
    if (b.alive) {
      if (killerCh && killerCh.id === b.bettor_char) {
        killerCh.cash = Number(killerCh.cash) + amt; // no persistCharacter clobber
        await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: amt, reason: 'boxing:bet:refund', counterparty: bout.id });
      } else {
        const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [b.bettor_char, amt]);
        if (paid.rowCount) {
          await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: amt, reason: 'boxing:bet:refund', counterparty: bout.id });
        } else {
          await ledger(client, { currency: 'cash', amount: -amt, reason: 'boxing:bet:death', counterparty: bout.id });
        }
      }
    } else {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'boxing:bet:death', counterparty: bout.id });
    }
  }
  await client.query('UPDATE fighters SET booked_until=NULL WHERE id IN ($1,$2)', [bout.a_fighter, bout.b_fighter]);
  await clearMainEventStyles(client, String(bout.id));
  await client.query("UPDATE boxing_bouts SET status='cancelled' WHERE id=$1", [bout.id]);
}

export async function cancelMainEventsAtDeath(client: PoolClientLike, characterId: DomainValue, killerCh: DomainValue) {
  const bouts = (await client.query(
    "SELECT * FROM boxing_bouts WHERE status='booked' AND (a_char=$1 OR b_char=$1) ORDER BY id", [characterId])).rows;
  if (!bouts.length) return;
  const fighterIds = [...new Set(bouts.flatMap((b: DomainValue) => [b.a_fighter, b.b_fighter].filter(Boolean).map(String)))].sort();
  for (const fid of fighterIds) {
    await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [fid]);
  }
  await client.query('SELECT 1 FROM boxing_title WHERE id=1 FOR UPDATE');
  for (const bout of bouts) await cancelBout(client, bout, killerCh);
}

export async function resolveMainEvent(client: PoolClientLike, boutId: DomainValue) {
  const bout0 = (await client.query('SELECT * FROM boxing_bouts WHERE id=$1', [boutId])).rows[0];
  if (!bout0 || bout0.status !== 'booked') return null; // already resolved/cancelled (idempotent)
  const betChars = (await client.query('SELECT bettor_char FROM boxing_bets WHERE bout_id=$1', [boutId])).rows.map((r: DomainValue) => r.bettor_char);
  const preChampChar = (await client.query('SELECT holder_char FROM boxing_title WHERE id=1')).rows[0]?.holder_char;
  const chars = [...new Set([bout0.a_char, bout0.b_char, ...betChars, ...(preChampChar ? [preChampChar] : [])])].sort();
  for (const cid of chars) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  const [fLock1, fLock2] = [String(bout0.a_fighter), String(bout0.b_fighter)].sort();
  await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [fLock1]);
  if (fLock2 !== fLock1) await client.query('SELECT 1 FROM fighters WHERE id=$1 FOR UPDATE', [fLock2]);
  await client.query('SELECT 1 FROM boxing_title WHERE id=1 FOR UPDATE');
  const bout = (await client.query("SELECT * FROM boxing_bouts WHERE id=$1 AND status='booked' FOR UPDATE", [boutId])).rows[0];
  if (!bout) return null;
  const lockedChars = new Set(chars);
  const currentBettors = (await client.query('SELECT bettor_char FROM boxing_bets WHERE bout_id=$1', [boutId])).rows;
  if (currentBettors.some((r: DomainValue) => !lockedChars.has(r.bettor_char))) {
    throw new GameError('contention', 'Bet roster shifted before bout lock — retry.');
  }
  const fa = (await client.query('SELECT * FROM fighters WHERE id=$1', [bout.a_fighter])).rows[0];
  const fb = (await client.query('SELECT * FROM fighters WHERE id=$1', [bout.b_fighter])).rows[0];
  const mgrRows = (await client.query('SELECT id, alive FROM characters WHERE id IN ($1, $2)', [bout.a_char, bout.b_char])).rows;
  const aAlive = Boolean(mgrRows.find((r: DomainValue) => String(r.id) === String(bout.a_char))?.alive);
  const bAlive = Boolean(mgrRows.find((r: DomainValue) => String(r.id) === String(bout.b_char))?.alive);
  if (!fa || !fb || !aAlive || !bAlive) { await cancelBout(client, bout); return { bout: boutId, cancelled: true }; } // a fighter or manager went missing (dead/banned)
  const baseA = bout.a_form != null ? Number(bout.a_form) : form(fa);
  const baseB = bout.b_form != null ? Number(bout.b_form) : form(fb);
  const stylePair = await loadMainEventStyles(client, String(boutId));
  await clearMainEventStyles(client, String(boutId));
  const statsA = scaledStatsForSnapshot(fa, baseA);
  const statsB = scaledStatsForSnapshot(fb, baseB);
  const sim = simulateBoxingBout(
    { name: String(fa.name), power: statsA.power, chin: statsA.chin, speed: statsA.speed, style: stylePair.aStyle },
    { name: String(fb.name), power: statsB.power, chin: statsB.chin, speed: statsB.speed, style: stylePair.bStyle },
  );
  const sa = sim.scoreA;
  const sb = sim.scoreB;
  const aWon = sim.aWon;
  const winF = aWon ? fa : fb, loseF = aWon ? fb : fa, winnerChar = aWon ? bout.a_char : bout.b_char;
  const restStarts = Date.now();
  for (const fighter of [fa, fb]) {
    const restsUntil = new Date(Math.max(restStarts + BOXING.BOUT_CD_MS,
      new Date(fighter.exhib_at || 0).getTime()));
    await client.query('UPDATE fighters SET exhib_at=$2 WHERE id=$1', [fighter.id, restsUntil]);
  }
  await client.query('UPDATE fighters SET wins=$2, booked_until=NULL WHERE id=$1', [winF.id, Number(winF.wins) + 1]);
  await client.query('UPDATE fighters SET losses=$2, booked_until=NULL, injured_until=$3 WHERE id=$1',
    [loseF.id, Number(loseF.losses) + 1, new Date(Date.now() + BOXING.INJURY_MS)]);
  // ── the SPECTATOR pot (a CASH parimutuel) — evaluated before legend/belt/Hot Loot so $0 unbet cards cannot farm rewards ──
  const bets = (await client.query(
    'SELECT b.bettor_char, b.fighter, b.amount, c.alive FROM boxing_bets b LEFT JOIN characters c ON c.id=b.bettor_char WHERE b.bout_id=$1', [boutId])).rows;
  const live: DomainValue[] = [];
  for (const b of bets) {
    if (b.alive) live.push(b);
    else await ledger(client, { currency: 'cash', amount: -Number(b.amount), reason: 'boxing:bet:death', counterparty: boutId }); // dead bettor's escrow burns
  }
  const poolA = live.filter((b: DomainValue) => b.fighter === bout.a_fighter).reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
  const poolB = live.filter((b: DomainValue) => b.fighter === bout.b_fighter).reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
  const winners = live.filter((b: DomainValue) => b.fighter === winF.id);
  const losers = live.filter((b: DomainValue) => b.fighter !== winF.id);
  const totalWin = winners.reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
  const totalLose = losers.reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
  const totalPot = totalWin + totalLose;
  const hasQualifyingAction = totalWin > 0 && totalLose > 0 && totalPot >= MAIN_EVENT_MIN_QUALIFYING_POT;
  const winnerAcct = (await client.query('SELECT account_id FROM characters WHERE id=$1', [winnerChar])).rows[0]?.account_id;
  const loserChar = aWon ? bout.b_char : bout.a_char;
  const loserResp = Number((await client.query('SELECT respect FROM characters WHERE id=$1', [loserChar])).rows[0]?.respect || 0);
  if (hasQualifyingAction && winnerAcct && levelOf(loserResp) >= BOXING.LEGEND_MIN_LVL) {
    await ensureWeeklyBulletinSnapshot(client, winnerAcct, 'boxing_wins');
    await client.query('UPDATE account_persistent SET boxing_wins = boxing_wins + 1 WHERE account_id=$1', [winnerAcct]);
  }
  const { belt, holderChar } = await applyBeltResult(client, winF, winnerChar, loseF, { allowVacant: hasQualifyingAction });
  const champCharId = belt
    ? winnerChar
    : (holderChar && chars.includes(holderChar) ? holderChar : null);
  const champAlive = champCharId
    ? Boolean((await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [champCharId])).rows[0])
    : false;
  let purse = 0, houseCut = 0, champPurse = 0;
  const headline = `${winF.name} beat ${loseF.name}${belt ? ' for the belt' : ''}`;
  if (totalWin === 0) {
    for (const b of live) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [b.bettor_char, Number(b.amount)]);
      await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: Number(b.amount), reason: 'boxing:bet:refund', counterparty: boutId });
      await notify(client, b.bettor_char, 'event_result', { kind: 'boxing', icon: '🥊', headline, outcome: 'scratched', stake: Number(b.amount), payout: Number(b.amount) });
    }
  } else {
    const rake = Math.floor(totalLose * BOXING.BET_RAKE_BPS / 10000);
    purse = Math.floor(rake / 2);                 // the winning manager's promoter cut (from the rake)
    houseCut = rake - purse;                       // → half street-tax buyback, half burns (or reigning champion promoter purse)
    const buybackCut = Math.floor(houseCut / 2);
    const burnedCut = Math.max(0, houseCut - buybackCut);
    champPurse = (champAlive && champCharId && String(champCharId) !== String(winnerChar))
      ? Math.min(burnedCut, Math.floor(rake * 0.25))
      : 0;
    const distributable = totalLose - rake;        // the losing pot, net of vig, split pro-rata among winners
    let handedOut = 0;
    for (let i = 0; i < winners.length; i++) {
      const b = winners[i];
      const share = i === winners.length - 1 ? distributable - handedOut
        : Math.floor(distributable * Number(b.amount) / totalWin); // last winner mops up the rounding remainder
      handedOut += share;
      const payout = Number(b.amount) + share;     // their stake back + their pro-rata cut of the losers
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [b.bettor_char, payout]);
      await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: payout, reason: 'boxing:bet:win', counterparty: boutId });
      await notify(client, b.bettor_char, 'event_result', { kind: 'boxing', icon: '🥊', headline, outcome: 'won', stake: Number(b.amount), payout });
    }
    for (const b of losers) await notify(client, b.bettor_char, 'event_result', { kind: 'boxing', icon: '🥊', headline, outcome: 'lost', stake: Number(b.amount), payout: 0 });
    if (purse > 0) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [winnerChar, purse]);
      await ledger(client, { characterId: winnerChar, currency: 'cash', amount: purse, reason: 'boxing:purse:main', counterparty: boutId });
    }
    if (houseCut > 0) {
      const paidChampPurse = (champPurse > 0 && champCharId) ? champPurse : 0;
      const houseTake = Math.max(0, houseCut - paidChampPurse);
      if (houseTake > 0) {
        await ledger(client, { currency: 'cash', amount: -houseTake, reason: 'boxing:bet:take', counterparty: boutId });
      }
      if (paidChampPurse > 0) {
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [champCharId, paidChampPurse]);
        await ledger(client, { characterId: champCharId, currency: 'cash', amount: paidChampPurse, reason: 'boxing:win', counterparty: boutId });
      }
      if (buybackCut > 0) {
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [buybackCut]); // half → the buyback, remainder burns/pays reigning champ
      }
    }
  }
  let mainHotLoot: unknown = null;
  if (hasQualifyingAction) {
    await client.query('SAVEPOINT boxing_main_hl');
    try {
      const winnerRow = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [winnerChar])).rows[0];
      const winnerAcctRow = winnerRow
        ? (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [winnerRow.account_id])).rows[0]
        : null;
      if (winnerRow) {
        const winnerEstate = await estateBonusesOf(client, String(winnerRow.account_id || ''));
        const hl = await rollActivityHotLoot(client, null, winnerRow as CharacterRecord, {
          source: belt ? 'boxing_title' : 'boxing_main',
          dropChance: Math.min(0.95, (belt ? 0.85 : 0.45) * winnerEstate.hotLootLuckMult),
          pityDelta: 1,
          minTier: belt ? 'rare' : 'uncommon',
          isHuman: !winnerAcctRow?.agent_flag,
        });
        mainHotLoot = hl.drop;
        await bumpDaily(client, winnerChar, 'boxing', 1);
      }
      await client.query('RELEASE SAVEPOINT boxing_main_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT boxing_main_hl').catch(() => {});
    }
  }
  await client.query("UPDATE boxing_bouts SET status='resolved', winner_fighter=$2 WHERE id=$1", [boutId, winF.id]);
  await rngLog(client, winnerChar, `boxing:main:${boutId}`, sa, `${winF.name} beat ${loseF.name} (${sa} vs ${sb})${belt ? ' — TITLE' : ''}`);
  await recordEventResult(client, {
    kind: 'boxing',
    icon: '🥊',
    headline: `${headline} — ${winF.name} takes the Main Event`,
    winnerName: winF.name,
    pool: poolA + poolB,
    detail: { card: `${fa.name} v ${fb.name}`, belt, winnerFighter: winF.name, loserFighter: loseF.name, scoreA: sa, scoreB: sb, pool: poolA + poolB, rounds: sim.rounds },
  });
  bus.emit('streets', { type: 'boxing_main_result', card: `${fa.name} v ${fb.name}`, winner: winF.name, belt });
  await notify(client, bout.a_char, 'boxing_main_result', { won: aWon, card: `${fa.name} v ${fb.name}`, belt: belt && winnerChar === bout.a_char, purse: winnerChar === bout.a_char ? purse : 0 });
  await notify(client, bout.b_char, 'boxing_main_result', { won: !aWon, card: `${fa.name} v ${fb.name}`, belt: belt && winnerChar === bout.b_char, purse: winnerChar === bout.b_char ? purse : 0 });
  return { bout: boutId, winner: winF.name, belt, bettors: live.length, pot: totalWin + totalLose, purse, houseCut, rounds: sim.rounds, ...(mainHotLoot ? { hotLoot: mainHotLoot } : {}) };
}

export async function sweepMainEvents(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM boxing_bouts WHERE status='booked' AND resolves_at <= now() ORDER BY resolves_at")).rows;
  let resolved = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await resolveMainEvent(client, id);
      await client.query('COMMIT');
      resolved++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepMainEvents]', id, e?.code || e?.message || e); } // 40P01 / transient → the next tick retries; a PERSISTENT throw freezes this bout's bet escrow → log it (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { resolved };
}

async function openMainEvents(pool: DbPool, characterId: DomainValue, beltId: DomainValue) {
  const bouts = (await pool.query("SELECT * FROM boxing_bouts WHERE status='booked' ORDER BY resolves_at")).rows;
  if (!bouts.length) return [];
  const betsBy = new Map<DomainValue, DomainValue>();
  for (const b of (await pool.query(
    `SELECT b.bout_id, b.bettor_char, b.fighter, b.amount FROM boxing_bets b
       JOIN boxing_bouts o ON o.id = b.bout_id WHERE o.status='booked'`)).rows) {
    if (!betsBy.has(b.bout_id)) betsBy.set(b.bout_id, []);
    betsBy.get(b.bout_id).push(b);
  }
  const out: DomainValue[] = [];
  for (const o of bouts) {
    const bets = betsBy.get(o.id) || [];
    const poolA = bets.filter((b: DomainValue) => b.fighter === o.a_fighter).reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
    const poolB = bets.filter((b: DomainValue) => b.fighter === o.b_fighter).reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
    const mine = bets.find((b: DomainValue) => b.bettor_char === characterId);
    out.push({
      id: o.id, a: { fighterId: o.a_fighter, name: o.a_name, pool: poolA }, b: { fighterId: o.b_fighter, name: o.b_name, pool: poolB },
      closesSeconds: secsTo(o.resolves_at),
      title: !!beltId && (o.a_fighter === beltId || o.b_fighter === beltId), // the belt is on the line
      isPrincipal: o.a_char === characterId || o.b_char === characterId,
      yourBet: mine ? { fighter: mine.fighter, on: mine.fighter === o.a_fighter ? o.a_name : o.b_name, amount: Number(mine.amount) } : null,
    });
  }
  return out;
}

const fighterView = (f: DomainValue, beltId: DomainValue) => ({
  id: f.id, name: f.name, power: Number(f.power), chin: Number(f.chin), speed: Number(f.speed), form: form(f),
  wins: Number(f.wins), losses: Number(f.losses), record: `${Number(f.wins)}-${Number(f.losses)}`, rank: boxerRankOf(f.wins).name,
  boutLimit: f.bout_limit == null ? null : Math.floor(Number(f.bout_limit)),
  injuredSeconds: secsTo(f.injured_until), exhibitionCdSeconds: secsTo(f.exhib_at), bookedSeconds: secsTo(f.booked_until),
  belt: !!beltId && f.id === beltId,
});

export async function fightersFromRows(pool: DomainValue, rows: DomainValue[]) {
  if (!rows.length) return [];
  const beltId = (await pool.query('SELECT holder_fighter FROM boxing_title WHERE id=1')).rows[0]?.holder_fighter || null;
  return rows.map((f: DomainValue) => fighterView(f, beltId));
}

export async function fightersOf(pool: DomainValue, characterId: DomainValue) {
  const rows = (await pool.query('SELECT * FROM fighters WHERE character_id=$1 ORDER BY wins DESC, created_at', [characterId])).rows;
  return fightersFromRows(pool, rows);
}

export async function boxingBoard(pool: DbPool, characterId: DomainValue) {
  const title = (await pool.query('SELECT * FROM boxing_title WHERE id=1')).rows[0] || {};
  const beltId = title.holder_fighter || null;
  const viewerRow = characterId
    ? (await pool.query(
      `SELECT COALESCE(ap.agent_flag, false) AS agent_flag
         FROM characters c
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.id=$1`,
      [characterId],
    )).rows[0]
    : null;
  const viewerIsAgent = Boolean(viewerRow?.agent_flag);
  const rows = (await pool.query(
    `SELECT f.*, c.name AS manager, c.is_npc, c.account_id, gm.gang_id, cm.crew_id,
            COALESCE(ap.agent_flag, false) AS agent_flag
       FROM fighters f
       JOIN characters c ON c.id = f.character_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = f.character_id
       LEFT JOIN crew_members cm ON cm.account_id = c.account_id
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id`)).rows;
  const holderRow = beltId ? rows.find((f: DomainValue) => f.id === beltId || f.character_id === title.holder_char) : null;
  const holderSpouse = holderRow?.account_id
    ? (await pool.query(
      'SELECT CASE WHEN account_a=$1 THEN account_b ELSE account_a END AS spouse FROM dynasty_marriages WHERE accepted AND (account_a=$1 OR account_b=$1) LIMIT 1',
      [holderRow.account_id],
    )).rows[0]?.spouse || null
    : null;
  const circuit = rows.map((f: DomainValue) => ({
    fighterId: f.id, managerId: f.character_id, manager: f.manager, name: f.name, form: form(f),
    record: `${Number(f.wins)}-${Number(f.losses)}`, wins: Number(f.wins), rank: boxerRankOf(f.wins).name,
    mine: f.character_id === characterId, belt: f.id === beltId,
    boutLimit: f.bout_limit == null ? null : Math.floor(Number(f.bout_limit)),
    injured: !!injured(f), booked: !!booked(f),
    taking: f.bout_limit != null && !injured(f) && !booked(f) && f.character_id !== characterId && Boolean(f.agent_flag) === viewerIsAgent,
  })).sort((a: DomainValue, b: DomainValue) => (b.belt - a.belt) || b.wins - a.wins || b.form - a.form);
  return {
    stable: rows.filter((f: DomainValue) => f.character_id === characterId).sort((a: DomainValue, b: DomainValue) => Number(b.wins) - Number(a.wins)).map((f: DomainValue) => fighterView(f, beltId)),
    circuit,
    mainEvents: await openMainEvents(pool, characterId, beltId),
    champion: beltId ? (() => {
      const holderGangId = holderRow?.gang_id || null;
      const c = contenderOf(rows, beltId, title.holder_char, holderGangId, {
        holderCrewId: holderRow?.crew_id || null,
        holderSpouseAccountId: holderSpouse,
        holderAgentFlag: holderRow ? Boolean(holderRow.agent_flag) : null,
      }); // the #1 contender (top living non-champ outside champ's stable/family/crew/spouse and same cohort)
      return {
        fighter: title.holder_name, onMe: title.holder_char === characterId,
        heldSeconds: title.since ? Math.floor((Date.now() - new Date(title.since).getTime()) / 1000) : null,
        defenses: Number(title.defenses || 0),
        defendSeconds: secsTo(new Date(new Date(title.last_defense || title.since).getTime() + BOXING.DEFENSE_MS)),
        contender: c ? { name: c.name, fighterId: c.id, manager: (circuit.find((x: DomainValue) => x.fighterId === c.id) || {}).manager, record: `${Number(c.wins)}-${Number(c.losses)}`, mine: c.character_id === characterId } : null,
        callout: title.callout_fighter ? {
          challenger: (rows.find((f: DomainValue) => f.id === title.callout_fighter) || {}).name || 'a contender',
          deadlineSeconds: secsTo(title.callout_deadline), byMe: title.callout_char === characterId,
        } : null,
      };
    })() : null,
    npcTiers: BOXING.NPC_TIERS.map((t) => ({ ...t, ...npcBoxerProfile(t) })),
    styles: BOXING_STYLES,
    recruitCost: BOXING.RECRUIT_COST, trainCost: BOXING.TRAIN_COST, minLevel: BOXING.MANAGER_MIN_LEVEL,
    minStake: BOXING.MIN_STAKE, maxStake: BOXING.MAX_STAKE, statCap: BOXING.STAT_CAP, stats: BOXING.STATS, stableMax: BOXING.STABLE_MAX,
    betMin: BOXING.BET_MIN, betMax: BOXING.BET_MAX, betRakeBps: BOXING.BET_RAKE_BPS,
  };
}

export async function boxingLeaderboard(pool: DbPool, characterId: DomainValue) {
  const beltId = (await pool.query('SELECT holder_fighter FROM boxing_title WHERE id=1')).rows[0]?.holder_fighter || null;
  const rows = (await pool.query(
    `SELECT f.id, f.name, f.wins, f.losses, f.power, f.chin, f.speed, c.name AS manager
       FROM fighters f JOIN characters c ON c.id = f.character_id AND c.alive`)).rows;
  const fighters = rows.map((f: DomainValue) => ({ fighter: f.name, manager: f.manager, record: `${Number(f.wins)}-${Number(f.losses)}`,
    wins: Number(f.wins), form: form(f), rank: boxerRankOf(f.wins).name, belt: f.id === beltId }))
    .filter((x: DomainValue) => x.wins > 0 || x.form > 0).sort((a: DomainValue, b: DomainValue) => b.wins - a.wins || b.form - a.form).slice(0, 15);
  const legend = (await pool.query(
    `SELECT a.boxing_wins, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.boxing_wins > 0 AND NOT a.agent_flag AND NOT a.npc_flag ORDER BY a.boxing_wins DESC LIMIT 15`)).rows // agents AND residents excluded from the human status board (F-LOW2; a resident fields fighters since step three, so a player LOSING to one must not put scenery on the board)
    .map((r: DomainValue) => ({ manager: r.name, wins: Number(r.boxing_wins), title: boxerLegendOf(r.boxing_wins).name }));
  return { fighters, legend };
}

export async function wipeFighterAtDeath(client: PoolClientLike, characterId: DomainValue) {
  const fRows = (await client.query('SELECT id FROM fighters WHERE character_id=$1', [characterId])).rows;
  for (const row of fRows) {
    await saveFighterDefenseStyle(client, String(row.id), null);
  }
  await client.query('DELETE FROM fighters WHERE character_id=$1', [characterId]);
  const title = (await client.query('SELECT holder_char, callout_char FROM boxing_title WHERE id=1 FOR UPDATE')).rows[0];
  if (title && title.holder_char === characterId) // the champion is dead — vacate the belt + any callout
    await client.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL, since=NULL, defenses=0, last_defense=NULL, callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
  else if (title && title.callout_char === characterId) // the challenger is dead — the callout is void
    await client.query('UPDATE boxing_title SET callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
}
