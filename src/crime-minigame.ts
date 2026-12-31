import type { CharacterRecord, DomainValue } from './types.ts';
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { CRIMES, CLEAN_HANDS, M3, levelOf, jailed, hospitalized, safeHoused, witproActive, coolLeft, coolWait } from './rules.ts';

const KIND = 'signal-lock';
const TTL_MS = 5 * 60 * 1000;
const MAX_MISTAKES = 3;
export const CRIME_MINIGAME_MIN_LEVEL = 35;

export function crimeRequiresMinigame(crimeOrId: DomainValue) {
  const crime = typeof crimeOrId === 'string'
    ? CRIMES.find((entry: DomainValue) => entry.id === crimeOrId)
    : crimeOrId;
  return !!crime && Number(crime.lvl) >= CRIME_MINIGAME_MIN_LEVEL;
}
const secret = () => process.env.JWT_SECRET || 'dev-secret-change-me';
const sign = (value: DomainValue) => crypto.createHmac('sha256', secret()).update(`crime-minigame:${value}`).digest('base64url');
const approachOf = (approach: DomainValue) => (typeof approach === 'string' && Object.hasOwn(M3.CRIME_APPROACHES, approach) ? M3.CRIME_APPROACHES[approach].id : 'standard');
const streetClock = (ch: CharacterRecord) => ch.street_action_at ? new Date(ch.street_action_at).toISOString() : null;
const crimeRevOf = (ch: CharacterRecord) => Math.max(0, Math.floor(Number(ch.crime_puzzle_revision || 0)));

interface TokenNonceMeta {
  readonly nonce: string;
  readonly day: number;
}
const minigameTokenMeta = new WeakMap<object, TokenNonceMeta>();
const sparkTokenMeta = new WeakMap<object, TokenNonceMeta>();

export function crimeMinigameNonceOf(result: unknown): TokenNonceMeta | null {
  return result && typeof result === 'object' ? (minigameTokenMeta.get(result) ?? null) : null;
}

export function crimeSparkNonceOf(result: unknown): TokenNonceMeta | null {
  return result && typeof result === 'object' ? (sparkTokenMeta.get(result) ?? null) : null;
}

function eligible(ch: CharacterRecord, crimeId: DomainValue) {
  const crime = CRIMES.find((entry: DomainValue) => entry.id === crimeId);
  if (!crime) throw new GameError('bad_crime', 'No such job.');
  if (jailed(ch)) throw new GameError('jailed', 'You are in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No street work from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < crime.lvl) throw new GameError('level', `That job needs level ${crime.lvl}.`);
  if (Number(ch.nerve) < crime.nerve) throw new GameError('nerve', `Takes ${crime.nerve} nerve.`);
  const remaining = coolLeft(ch.street_action_at);
  if (remaining) throw new GameError('cooldown', `Let the street settle. Next job or deal in ${coolWait(remaining)}.`, { cooldownSeconds: remaining });
}

function roundsOf(nonce: DomainValue) {
  const bytes = crypto.createHmac('sha256', secret()).update(`crime-pattern:${nonce}`).digest();
  let index = 0;
  return [3, 4, 5].map((length: DomainValue) => Array.from({ length }, () => bytes[index++] % 4));
}

export function crimeChallenge(ch: CharacterRecord, crimeId: DomainValue, approach: DomainValue, opts?: DomainValue) {
  eligible(ch, crimeId);
  const forgiveCount = typeof opts?.forgiveMistake === 'number'
    ? Math.max(0, Math.floor(opts.forgiveMistake))
    : (opts?.forgiveMistake ? 1 : 0);
  const payload = { version: 1, characterId: ch.id, accountId: ch.account_id, crimeId,
    approach: approachOf(approach), streetClock: streetClock(ch), crimeRev: crimeRevOf(ch),
    nonce: crypto.randomBytes(16).toString('hex'), expires: Date.now() + TTL_MS };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { minigame: { token: `${encoded}.${sign(encoded)}`, kind: KIND,
    rounds: roundsOf(payload.nonce), pads: ['I', 'II', 'III', 'IV'],
    maxMistakes: MAX_MISTAKES + forgiveCount, forgiveMistakes: forgiveCount,
    expiresAt: new Date(payload.expires).toISOString() } };
}

// Verify the submitted interaction trace while holding the same character lock
// as settlement. The signed street clock makes all issued challenges stale as
// soon as any crime or deal commits, including losing attempts.
export function verifyCrimeMinigame(ch: CharacterRecord, crimeId: DomainValue, approach: DomainValue, submission: DomainValue, opts?: DomainValue) {
  const forgiveCount = typeof opts?.forgiveMistake === 'number'
    ? Math.max(0, Math.floor(opts.forgiveMistake))
    : (opts?.forgiveMistake ? 1 : 0);
  eligible(ch, crimeId);
  if (!submission) {
    if (opts?.strict && crimeRequiresMinigame(crimeId)) {
      throw new GameError('crime_minigame_required', 'Play the required job minigame before committing this crime.');
    }
    return null;
  }
  const bad = () => new GameError('bad_crime_minigame', 'Submit a complete, valid job minigame.');
  const stale = () => new GameError('stale_crime_minigame', 'This job minigame expired or belongs to another attempt. Start it again.');
  if (typeof submission !== 'object' || Array.isArray(submission)
    || Object.keys(submission).some((key: DomainValue) => !['token', 'moves', 'bypass'].includes(key))
    || typeof submission.token !== 'string' || submission.token.length > 2048
    || (submission.bypass !== undefined && typeof submission.bypass !== 'boolean')
    || (!submission.bypass && (!Array.isArray(submission.moves) || submission.moves.length > 64
      || submission.moves.some((move: DomainValue) => !Number.isInteger(move) || move < 0 || move > 3)))) throw bad();
  if (submission.bypass && opts?.isAgent) throw bad();
  const parts = submission.token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) throw bad();
  const expected = Buffer.from(sign(parts[0]));
  if (!crypto.timingSafeEqual(expected, Buffer.from(parts[1]))) throw stale();
  let payload: DomainValue;
  try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw bad(); }
  if (payload.version !== 1 || payload.characterId !== ch.id || payload.accountId !== ch.account_id
    || payload.crimeId !== crimeId || payload.approach !== approachOf(approach)
    || payload.streetClock !== streetClock(ch)
    || (payload.crimeRev !== undefined && Number(payload.crimeRev) !== crimeRevOf(ch))
    || !Number.isFinite(payload.expires)
    || payload.expires <= Date.now() || typeof payload.nonce !== 'string') throw stale();
  const nonceMeta: TokenNonceMeta = { nonce: payload.nonce, day: Math.floor(Number(payload.expires) / 86_400_000) };
  if (submission.bypass === true) {
    const out = { kind: KIND, completed: true, mistakes: 1, bypassed: true, multiplier: 0.85 };
    minigameTokenMeta.set(out, nonceMeta);
    return out;
  }
  const rounds = roundsOf(payload.nonce);
  const maxMistakes = MAX_MISTAKES + forgiveCount;
  let round = 0, progress = 0, mistakes = 0;
  for (const move of submission.moves) {
    if (round === rounds.length || mistakes === maxMistakes) throw bad();
    if (move !== rounds[round][progress]) { mistakes++; progress = 0; }
    else if (++progress === rounds[round].length) { round++; progress = 0; }
  }
  const completed = round === rounds.length;
  if (!completed && mistakes !== maxMistakes) throw bad();
  const effMistakes = forgiveCount > 0 ? Math.max(0, mistakes - forgiveCount) : mistakes;
  const out = { kind: KIND, completed, mistakes, multiplier: completed ? Math.max(0, 1 - 0.15 * effMistakes) : 0 };
  minigameTokenMeta.set(out, nonceMeta);
  return out;
}

// ── OPTIONAL L1+ "CLEAN-HANDS" SKILL SPARK (upside-only timing beat) ────────────────────────────
export interface CrimeSparkResult {
  readonly kind: 'clean-hands';
  readonly nailed: boolean;
  readonly elapsedMs: number;
  readonly targetMs: number;
  readonly windowMs: number;
}

const signSpark = (value: string) =>
  crypto.createHmac('sha256', secret()).update(`crime-spark:${value}`).digest('base64url');

export function crimeSparkChallenge(ch: CharacterRecord, crimeId: string, approach: unknown) {
  eligible(ch, crimeId);
  const nowMs = Date.now();
  const payload = {
    v: 1,
    characterId: String(ch.id),
    accountId: String(ch.account_id),
    crimeId,
    approach: approachOf(approach),
    streetClock: streetClock(ch),
    crimeRev: crimeRevOf(ch),
    issuedAt: nowMs,
    targetMs: CLEAN_HANDS.TARGET_MS,
    windowMs: CLEAN_HANDS.WINDOW_MS,
    expires: nowMs + CLEAN_HANDS.TTL_MS,
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    spark: {
      token: `${encoded}.${signSpark(encoded)}`,
      kind: 'clean-hands' as const,
      targetMs: payload.targetMs,
      windowMs: payload.windowMs,
      expiresAt: new Date(payload.expires).toISOString(),
    },
  };
}

export function verifyCrimeSpark(
  ch: CharacterRecord,
  crimeId: string,
  approach: unknown,
  submission: unknown,
  nowMs = Date.now(),
): CrimeSparkResult | null {
  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) return null;
  const sub = submission as { token?: unknown };
  if (typeof sub.token !== 'string' || sub.token.length > 2048) return null;
  const parts = sub.token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) {
    return null;
  }
  const expected = Buffer.from(signSpark(parts[0]));
  const actual = Buffer.from(parts[1]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  let payload: {
    v?: number;
    characterId?: string;
    accountId?: string;
    crimeId?: string;
    approach?: string;
    streetClock?: string | null;
    crimeRev?: number;
    issuedAt?: number;
    targetMs?: number;
    windowMs?: number;
    expires?: number;
    nonce?: string;
  };
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (
    payload.v !== 1
    || payload.characterId !== String(ch.id)
    || payload.accountId !== String(ch.account_id)
    || payload.crimeId !== crimeId
    || payload.approach !== approachOf(approach)
    || payload.streetClock !== streetClock(ch)
    || (payload.crimeRev !== undefined && Number(payload.crimeRev) !== crimeRevOf(ch))
    || typeof payload.issuedAt !== 'number'
    || typeof payload.expires !== 'number'
    || payload.expires <= nowMs
  ) {
    return null;
  }
  const targetMs = Number(payload.targetMs || CLEAN_HANDS.TARGET_MS);
  const windowMs = Number(payload.windowMs || CLEAN_HANDS.WINDOW_MS);
  const elapsedMs = Math.max(0, nowMs - payload.issuedAt);
  const nailed = Math.abs(elapsedMs - targetMs) <= windowMs;
  const out: CrimeSparkResult = { kind: 'clean-hands', nailed, elapsedMs, targetMs, windowMs };
  if (typeof payload.nonce === 'string' && payload.nonce) {
    sparkTokenMeta.set(out, { nonce: payload.nonce, day: Math.floor(Number(payload.expires) / 86_400_000) });
  }
  return out;
}
