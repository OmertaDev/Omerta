import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// Opt-in citywide boards for players who explicitly raise a hand (LFG or seeking a mentor).
import { DISCOVERY, MENTOR, levelOf } from './rules.ts';

export async function openLfgRecruits(client: PoolClientLike, ch: CharacterRecord) {
  const now = Date.now();
  const lfgCutoff = new Date(now - DISCOVERY.LFG_TTL_MS);
  const rows = (await client.query(
    `SELECT c.id, c.name, c.respect, c.lfg_at
       FROM characters c
       JOIN account_persistent a ON a.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT a.agent_flag
        AND c.lfg = true AND c.account_id <> $1
        AND c.lfg_at IS NOT NULL AND c.lfg_at > $2
        AND NOT EXISTS (SELECT 1 FROM crew_members cm WHERE cm.account_id = c.account_id)
      ORDER BY c.lfg_at DESC NULLS LAST, c.id ASC
      LIMIT $3`,
    [ch.account_id, lfgCutoff, DISCOVERY.LIMIT],
  )).rows;
  if (!rows.length) return [];
  const out: DomainValue[] = [];
  for (const r of rows) {
    const lfgAtMs = r.lfg_at ? new Date(r.lfg_at).getTime() : NaN;
    if (!Number.isFinite(lfgAtMs) || lfgAtMs + DISCOVERY.LFG_TTL_MS <= now) continue;
    out.push({
      id: r.id,
      name: r.name,
      level: levelOf(Number(r.respect || 0)),
    });
    if (out.length >= DISCOVERY.LIMIT) break;
  }
  return out;
}

export async function seekingMentorNewcomers(client: PoolClientLike, ch: CharacterRecord) {
  const now = Date.now();
  const seekCutoff = new Date(now - MENTOR.SEEKING_TTL_MS);
  const rows = (await client.query(
    `SELECT c.id, c.account_id, c.name, c.respect, c.seeking_mentor_at
       FROM characters c
       JOIN account_persistent a ON a.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT a.agent_flag
        AND c.seeking_mentor = true AND c.account_id <> $1
        AND c.seeking_mentor_at IS NOT NULL AND c.seeking_mentor_at > $2
        AND NOT EXISTS (SELECT 1 FROM mentorships m WHERE m.protege_account = c.account_id)
      ORDER BY c.seeking_mentor_at DESC NULLS LAST, c.id ASC`,
    [ch.account_id, seekCutoff],
  )).rows;
  if (!rows.length) return [];
  const out: DomainValue[] = [];
  for (const r of rows) {
    const lvl = levelOf(Number(r.respect || 0));
    if (lvl > MENTOR.PROTEGE_MAX_LVL) continue;
    const seekMs = r.seeking_mentor_at ? new Date(r.seeking_mentor_at).getTime() : NaN;
    if (!Number.isFinite(seekMs) || seekMs + MENTOR.SEEKING_TTL_MS <= now) continue;
    out.push({
      charId: r.id,
      name: r.name,
      level: lvl,
    });
    if (out.length >= DISCOVERY.LIMIT) break;
  }
  return out;
}
