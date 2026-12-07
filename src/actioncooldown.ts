import type { CharacterRecord, PoolClientLike } from './types.ts';
import { GameError } from './game.ts';
import { PACING, coolLeft, coolWait } from './rules.ts';

export async function consumeStreetActionCooldown(ch: CharacterRecord, client: PoolClientLike, cooldownMs = PACING.STREET_ACTION_CD_MS) {
  const now = new Date(Date.now());
  const remaining = coolLeft(ch.street_action_at, now.getTime());
  if (remaining)
    throw new GameError('cooldown', `Let the street settle. Next job or deal in ${coolWait(remaining)}.`,
      { cooldownSeconds: remaining });
  const effectiveMs = Math.max(1000, Math.round(Number(cooldownMs) || PACING.STREET_ACTION_CD_MS));
  const readyAt = new Date(now.getTime() + effectiveMs);
  const updated = await client.query(
    `UPDATE characters SET street_action_at=$2 WHERE id=$1
     AND (street_action_at IS NULL OR street_action_at <= $3) RETURNING id`,
    [ch.id, readyAt, now]);
  if (!updated.rowCount)
    throw new GameError('cooldown', 'Another street action just started. Wait before taking another job or deal.',
      { cooldownSeconds: Math.ceil(effectiveMs / 1000) });
  ch.street_action_at = readyAt;
  return effectiveMs;
}
