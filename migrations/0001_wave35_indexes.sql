-- Wave 35 (#43, #49): High-frequency secondary indexes & attributed mod audit column.
-- Executed statement-by-statement outside a transaction on PostgreSQL so CONCURRENTLY builds lock-free.
ALTER TABLE mod_actions ADD COLUMN IF NOT EXISTS by_mod TEXT;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_referrals_recruiter_account ON referrals (recruiter_account);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_loans_status_parties ON loans (status, borrower_character, lender_character);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vouchers_account_kind_status ON vouchers (account_id, kind, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_street_deeds_controller_account ON street_deeds (controller_account);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_crew_heists_status_open_agents ON crew_heists (status, open_to_agents);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bounties_target_expires ON bounties (target_character, expires_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_rng_audit_character_at ON rng_audit (character_id, at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_activity_log_day ON activity_log (day);
