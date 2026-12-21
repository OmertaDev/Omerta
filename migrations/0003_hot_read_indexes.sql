-- Hot read-latency hardening (Wave 9): Secondary & partial indexes for /v1/me, /v1/agent/turn, /v1/opportunities, and /v1/arena.
-- Executed statement-by-statement outside a transaction on PostgreSQL so CONCURRENTLY builds lock-free.
-- All indexes here are strictly non-unique.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bespoke_pieces_account_made ON bespoke_pieces (account_id, made_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gala_guests_guest_at ON gala_guests (guest_account, at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bleed_outs_victim_account_bleeding ON bleed_outs (victim_account, expires_at) WHERE status = 'bleeding';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bleed_outs_killer_account_bleeding ON bleed_outs (killer_account, expires_at) WHERE status = 'bleeding';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_account_event_at_id ON telemetry (account_id, event, at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_business_b2b_orders_status_price ON business_b2b_orders (status, price DESC, created_at DESC) WHERE status = 'open';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_crew_heists_status_created ON crew_heists (status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_world_raids_status_created ON world_raids (status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_estates_gala_until ON estates (gala_until) WHERE gala_until IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cash_auction_bids_account ON cash_auction_bids (account_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cash_auction_bids_concession_top ON cash_auction_bids (concession_id, amount DESC, updated_at ASC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_retainers_completed_at ON agent_retainers (completed_at DESC) WHERE status = 'completed' AND completed_at IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_businesses_acquired_at ON businesses (acquired_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_syndicate_warrants_created_at ON syndicate_warrants (created_at DESC);
