import type { CharacterRecord, Queryable } from './types.ts';
import { levelOf } from './rules.ts';

export const DEED_BENEFITS_MIN_LEVEL = 25;

export async function migrateDeedBenefitStorage(client: Queryable) {
  await client.query(`CREATE TABLE IF NOT EXISTS street_deed_benefit_eligibility (
    character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
    eligible_at TIMESTAMPTZ NOT NULL
  )`);
}

export async function deedBenefitEligibilityAt(client: Queryable, ch: CharacterRecord, now = Date.now()) {
  if (ch?.alive !== true || !ch.id || levelOf(Number(ch.respect || 0)) < DEED_BENEFITS_MIN_LEVEL) return null;
  const row = (await client.query(
    'SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [ch.id])).rows[0];
  return row ? new Date(row.eligible_at) : new Date(now);
}

export interface DeedBenefitCharacterRef {
  id?: string | null;
  alive?: boolean | null;
  respect?: number | string | null;
}

export async function recordDeedBenefitEligibility(
  client: Queryable,
  ch: CharacterRecord | DeedBenefitCharacterRef | null | undefined,
  now = Date.now(),
) {
  if (ch?.alive !== true || !ch.id) return;
  if (levelOf(Number(ch.respect || 0)) < DEED_BENEFITS_MIN_LEVEL) {
    await client.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [ch.id]);
    return;
  }
  await client.query(`INSERT INTO street_deed_benefit_eligibility (character_id,eligible_at)
    VALUES ($1,$2) ON CONFLICT (character_id) DO NOTHING`, [ch.id, new Date(now)]);
}

export async function recordDeedBenefitEligibilityById(
  client: Queryable,
  characterId: string | null | undefined,
  now = Date.now(),
) {
  if (!characterId) return;
  const row = (await client.query(
    'SELECT id, alive, respect FROM characters WHERE id=$1',
    [characterId],
  )).rows[0] as DeedBenefitCharacterRef | undefined;
  if (row) await recordDeedBenefitEligibility(client, row, now);
}
