-- Wave 11: Audited one-time car conservation baseline for historical pre-Wave-35 rng_audit pruning.
-- Strictly guarded: inserts zero rows on fresh/test databases or whenever no historical prune is evidenced.
WITH stats AS (
  SELECT
    (SELECT COUNT(*)::bigint FROM cars) AS cars_held,
    (SELECT COUNT(*)::bigint FROM rng_audit WHERE action = 'gta' AND outcome = 'success') AS boosts,
    (SELECT COUNT(*)::bigint FROM rng_audit WHERE action = 'npc:car' AND outcome = 'grant') AS npc_grants,
    (SELECT COUNT(*)::bigint FROM rng_audit WHERE action = 'npc:car' AND outcome = 'retire') AS npc_retires,
    (SELECT COUNT(*)::bigint FROM rng_audit WHERE action = 'worldgraph:salvage' AND outcome = 'salvage') AS salvages,
    (SELECT COALESCE(SUM(amount), 0)::bigint FROM nft_reimports WHERE kind = 'car' AND status = 'applied') AS reimports,
    (SELECT COUNT(*)::bigint FROM transactions WHERE currency = 'ammo' AND reason = 'melt' AND character_id IS NOT NULL) AS melts,
    (SELECT COUNT(*)::bigint FROM transactions WHERE reason = 'fence') AS fences,
    (SELECT COALESCE(SUM(
      CASE
        WHEN props IS NOT NULL AND props::text ~ '^\s*\{' AND jsonb_typeof(props::jsonb -> 'cars') = 'number'
        THEN (props::jsonb ->> 'cars')::bigint
        ELSE 0
      END
    ), 0)::bigint FROM telemetry WHERE event = 'death') AS death_cars
)
INSERT INTO invariant_checkpoints (name, baseline_drift, reason, created_at)
SELECT
  'car conservation',
  (cars_held - (boosts + npc_grants + reimports - melts - fences - death_cars - npc_retires - salvages))::numeric,
  'Wave 11 audited baseline for historical pre-Wave-35 rng_audit retention pruning',
  now()
FROM stats
WHERE cars_held > 0
  AND (cars_held - (boosts + npc_grants + reimports - melts - fences - death_cars - npc_retires - salvages)) > 0
  AND (
    (melts + fences) > (boosts + npc_grants + reimports)
    OR npc_retires > npc_grants
  )
ON CONFLICT (name) DO NOTHING;
