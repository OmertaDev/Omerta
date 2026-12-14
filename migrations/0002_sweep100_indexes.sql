-- Sweep 100 (F125, F126): Secondary indexes for hot death-cleanup (runEstate), board/map/collision, loan, war-bond, and rng_audit retention queries.
-- Executed statement-by-statement outside a transaction on PostgreSQL so CONCURRENTLY builds lock-free.
-- All indexes here are strictly non-unique.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_war_book_bets_character ON war_book_bets (character_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_war_book_bets_pool_account ON war_book_bets (pool_id, account_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_secrets_holder_character ON secrets (holder_character);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_npc_hits_target ON npc_hits (target);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_informants_witness_character ON informants (witness_character);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_informants_target_character ON informants (target_character);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bodyguard_escrow_guard ON bodyguard_escrow (guard_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_convoy_contracts_shipper ON convoy_contracts (shipper_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_convoy_contracts_escort ON convoy_contracts (escort_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_port_rendezvous_offers_owner ON port_rendezvous_offers (owner_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bounty_contributors_contributor ON bounty_contributors (contributor);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_characters_guarded_by ON characters (guarded_by) WHERE guarded_by IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_characters_aha_rival ON characters (aha_rival) WHERE aha_rival IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_business_b2b_orders_status_district_at ON business_b2b_orders (status, district, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_business_b2b_orders_buyer_status ON business_b2b_orders (buyer_account, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sabotage_contracts_status_expires ON sabotage_contracts (status, expires_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sabotage_contracts_open_target ON sabotage_contracts (target_kind, target_id) WHERE status = 'open';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sabotage_contracts_open_poster_char ON sabotage_contracts (poster_character) WHERE status = 'open';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sabotage_contracts_open_poster_gang ON sabotage_contracts (poster_gang) WHERE status = 'open';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_street_deed_offers_status_expires ON street_deed_offers (status, expires_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_street_deed_offers_buyer_status ON street_deed_offers (buyer_character, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_street_deed_offers_street_status ON street_deed_offers (street_name_lc, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collateral_loan_requests_status_expires ON collateral_loan_requests (status, expires_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collateral_loan_requests_borrower_status ON collateral_loan_requests (borrower_id, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gang_war_bonds_gang_status ON gang_war_bonds (gang_id, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gang_war_bonds_active_holder ON gang_war_bonds (holder_character) WHERE status = 'active';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_rng_audit_at ON rng_audit (at);
