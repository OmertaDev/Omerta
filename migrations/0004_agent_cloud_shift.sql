-- Bounded 24h renewable server Cloud Shifts for autonomous agents launched via /play or API.
-- Executed statement-by-statement outside a transaction on PostgreSQL so CONCURRENTLY builds lock-free.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_cloud_shifts_active
  ON agent_cloud_shifts (last_tick_at ASC NULLS FIRST, account_id ASC)
  WHERE enabled;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_cloud_shifts_ip_active
  ON agent_cloud_shifts (started_ip, expires_at)
  WHERE enabled;
