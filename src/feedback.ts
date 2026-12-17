import crypto from 'node:crypto';
import type { DbPool } from './types.ts';
import { GameError } from './game.ts';
import { levelOf } from './rules.ts';

export const FEEDBACK_CATEGORIES = new Set(['bug', 'friction', 'balance', 'audio_visual', 'idea']);
export const FEEDBACK_STATUSES = new Set(['new', 'triaged', 'shipped', 'noise']);

const MAX_PER_HOUR = 5;
const MIN_MESSAGE_LEN = 5;
const MAX_MESSAGE_LEN = 1000;

function cleanText(raw: unknown, maxLen: number): string {
  return String(raw ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanToken(raw: unknown, pattern: RegExp, maxLen: number): string | null {
  const s = String(raw ?? '').trim().slice(0, maxLen);
  if (!s || !pattern.test(s)) return null;
  return s;
}

export interface FeedbackSubmissionInput {
  category?: unknown;
  message?: unknown;
  screen?: unknown;
  skin?: unknown;
  viewport?: unknown;
  lastError?: unknown;
}

export async function submitPlayerFeedback(
  pool: DbPool,
  accountId: string,
  body: FeedbackSubmissionInput = {},
  userAgent = '',
) {
  const rawCat = typeof body?.category === 'string' ? body.category.trim().toLowerCase() : 'friction';
  const category = FEEDBACK_CATEGORIES.has(rawCat) ? rawCat : 'friction';
  const message = cleanText(body?.message, MAX_MESSAGE_LEN);
  if (message.length < MIN_MESSAGE_LEN) {
    throw new GameError('bad_feedback', 'Write at least a few words so we know what felt rough or broken.');
  }

  const sinceIso = new Date(Date.now() - 3600_000).toISOString();
  const recentRes = await pool.query(
    'SELECT COUNT(*)::int AS c FROM player_feedback WHERE account_id=$1 AND created_at > $2',
    [accountId, sinceIso],
  );
  if (Number(recentRes.rows[0]?.c || 0) >= MAX_PER_HOUR) {
    throw new GameError('feedback_rate_limit', 'You already sent several notes this hour. Give the crew a moment to read them.');
  }

  const charRes = await pool.query(
    'SELECT id, name, respect FROM characters WHERE account_id=$1 AND alive=true LIMIT 1',
    [accountId],
  );
  const ch = charRes.rows[0] || null;
  const chLevel = ch ? levelOf(Number(ch.respect || 0)) : null;

  const id = crypto.randomUUID();
  const screen = cleanToken(body?.screen, /^[a-z0-9_-]+$/i, 48);
  const skin = cleanToken(body?.skin, /^[a-z0-9_:-]+$/i, 48);
  const viewport = cleanToken(body?.viewport, /^\d{2,5}x\d{2,5}$/, 24);
  const lastError = cleanText(body?.lastError, 120) || null;
  const ua = cleanText(userAgent, 160) || null;
  const createdAt = new Date().toISOString();

  await pool.query(
    `INSERT INTO player_feedback
       (id, account_id, character_id, character_name, category, message, screen, skin, viewport, character_level, last_error, user_agent, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'new',$13)`,
    [
      id,
      accountId,
      ch?.id || null,
      ch?.name || null,
      category,
      message,
      screen,
      skin,
      viewport,
      chLevel,
      lastError,
      ua,
      createdAt,
    ],
  );

  return { ok: true, id, category, createdAt };
}

export interface FeedbackListQuery {
  status?: unknown;
  category?: unknown;
  screen?: unknown;
  days?: unknown;
  limit?: unknown;
}

export async function listPlayerFeedback(pool: DbPool, query: FeedbackListQuery = {}) {
  const days = Math.max(1, Math.min(365, Math.floor(Number(query?.days) || 30)));
  const limit = Math.max(1, Math.min(500, Math.floor(Number(query?.limit) || 100)));
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();

  const clauses = ['created_at >= $1'];
  const params: unknown[] = [sinceIso];

  const status = typeof query?.status === 'string' ? query.status.trim().toLowerCase() : '';
  if (status && FEEDBACK_STATUSES.has(status)) {
    params.push(status);
    clauses.push(`status = $${params.length}`);
  }
  const category = typeof query?.category === 'string' ? query.category.trim().toLowerCase() : '';
  if (category && FEEDBACK_CATEGORIES.has(category)) {
    params.push(category);
    clauses.push(`category = $${params.length}`);
  }
  const screen = cleanToken(query?.screen, /^[a-z0-9_-]+$/i, 48);
  if (screen) {
    params.push(screen);
    clauses.push(`screen = $${params.length}`);
  }

  params.push(limit);
  const rows = (await pool.query(
    `SELECT id, account_id, character_id, character_name, category, message, screen, skin, viewport,
            character_level, last_error, user_agent, status, created_at
       FROM player_feedback
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC
      LIMIT $${params.length}`,
    params,
  )).rows;

  const byCategory: Record<string, number> = {};
  const byScreen: Record<string, number> = {};
  const bySkin: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let mobileCount = 0;

  const items = rows.map((r) => {
    const cat = String(r.category || 'friction');
    const scr = String(r.screen || 'unknown');
    const sk = String(r.skin || 'unknown');
    const st = String(r.status || 'new');
    byCategory[cat] = (byCategory[cat] || 0) + 1;
    byScreen[scr] = (byScreen[scr] || 0) + 1;
    bySkin[sk] = (bySkin[sk] || 0) + 1;
    byStatus[st] = (byStatus[st] || 0) + 1;
    const vp = r.viewport ? String(r.viewport) : null;
    if (vp) {
      const w = Number(vp.split('x')[0]);
      if (Number.isFinite(w) && w <= 500) mobileCount++;
    }
    return {
      id: String(r.id),
      characterName: r.character_name ? String(r.character_name) : null,
      characterLevel: r.character_level != null ? Number(r.character_level) : null,
      category: cat,
      message: String(r.message),
      screen: r.screen ? String(r.screen) : null,
      skin: r.skin ? String(r.skin) : null,
      viewport: vp,
      lastError: r.last_error ? String(r.last_error) : null,
      status: st,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    };
  });

  return {
    windowDays: days,
    total: items.length,
    mobileCount,
    summary: { byCategory, byScreen, bySkin, byStatus },
    items,
  };
}

export async function updateFeedbackStatus(pool: DbPool, id: string, rawStatus: unknown) {
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (!FEEDBACK_STATUSES.has(status)) {
    throw new GameError('bad_status', 'Status must be new, triaged, shipped, or noise.');
  }
  const cleanId = String(id || '').trim();
  if (!cleanId) throw new GameError('not_found', 'Feedback note not found.');
  const res = await pool.query(
    'UPDATE player_feedback SET status=$2 WHERE id=$1 RETURNING id, status',
    [cleanId, status],
  );
  if (!res.rows.length) throw new GameError('not_found', 'Feedback note not found.');
  return { ok: true, id: String(res.rows[0].id), status: String(res.rows[0].status) };
}
