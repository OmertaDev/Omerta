import type { DomainValue } from './types.ts';
// PREFLIGHT — the deploy perimeter. Every environment variable this server reads, classified, plus

// ── TEST-ONLY: pinned rolls and collapsed timers. Safe by default (each needs an active misconfig)
export const TEST_ONLY_ENV = [
  'BUSINESS_RAID_P', 'BUSINESS_TAKEOVER_P', 'CAR_THEFT_P', 'CLUE_DROP_P', 'CLUE_RELIC_P', 'CRAFT_SAVE_P', 'FAMILY_RAID_P', 'FAMILY_COUNTER', 'FAMILY_RETAL_P', 'FAT_ENVELOPE_P', 'GEAR_LOOT_CHANCE',
  'HEIST_P', 'HOT_LOOT_ACTIVITY_DROP_P', 'HOT_LOOT_DROP_P', 'HOT_LOOT_TIER_ROLL', 'INSIDE_TIP_P', 'LAW_BUST_P', 'LIMITED_RUN_P', 'PEN_BREAK_P', 'PEN_CARDS_WIN_P', 'PORT_INTERDICT_P', 'PORT_PIRATE_WIN', 'PORT_SINK', 'PUSH_LUCK_P', 'SHANK_P', 'STAT_USE_P',
  'SOLDIER_DEATH_P', 'SOV_SIEGE_P', 'SPEAKEASY_RAID_P', 'SPEAKEASY_STANDOVER_P', 'TERRITORY_RAID_P',
  'TERRITORY_RIVAL_RAID_P', 'TURF_SKIRMISH_P', 'WANTED_HUNT_P', 'WORLD_RAID_P', 'DEEDS_SHAKE_P',
  'PEN_YARD_EVENT', 'SEASON_MOD', 'SEASON_PHASE', 'BULLETIN_THEME', 'SOV_WINDOW_OPEN', 'WORLD_UPRISING', 'WORLD_UPRISING_FORCE',
  'PRIME_TIME_LIVE', 'PRIME_TIME_MECH', 'PRIME_TIME_MODE',
  'BRACKET_ROUND_MS', 'CALLOUT_MS', 'CONVOY_MS', 'CREW_SAP_CD_MS', 'DUEL_CD_MS', 'DUEL_STYLE_CD_MS', 'FUTURITY_MS', 'GRAND_PRIX_MS',
  'MAIN_EVENT_MS', 'JUMP_CD_MS', 'MISSION_CD_MS', 'NPC_AGGRO_MS', 'NPC_WAR_MS', 'PASS_CLAIM_MS', 'PEN_SHANK_CD_MS', 'PORT_RUN_MS', 'RACE_CD_MS',
  'RING_TURN_MS', 'SEARCH_MS', 'SHOOT_CD_MS', 'BLEED_OUT_MS', 'SOCIAL_MATURE_MS', 'STAKES_MS', 'TOURNEY_MS',
  'TRAIN_CD_MS',
  'HEALTH_TTL_MS',
  'STANDING_CACHE_MS',
  'ALLOW_LOOPBACK_WEBHOOKS', 'ALLOW_MOD_REAL_REVENUE', 'X_TRUST_USER_TOKEN',
  'EXCHANGE_OPEN',
];

export const REQUIRED_ENV = {
  LEGAL_OPERATOR_NAME: 'identifies the privacy/payment operator',
  LEGAL_POSTAL_ADDRESS: 'valid operator postal address for policies and marketing email',
  PRIVACY_CONTACT_EMAIL: 'reachable contact for privacy rights and child-data reports',
  DMCA_AGENT_NAME: 'designated copyright agent for hosted player content',
  DMCA_AGENT_EMAIL: 'designated agent email',
  DMCA_AGENT_ADDRESS: 'designated agent postal address',
  DMCA_AGENT_PHONE: 'designated agent telephone number',
  DMCA_AGENT_REGISTERED: 'operator must confirm the external Copyright Office registration',
  PAYMENT_REFUND_POLICY: 'published operator refund policy',
  JWT_SECRET: 'signs player tokens — the dev fallback is public, so anyone could forge a session',
  MARKET_SEED: 'the §7.11 secret behind every seeded draw (Numbers 600:1, the Track, the Fight, goods prices)',
  MOD_KEY: 'the only credential on the mod perimeter; unset means every mod route 401s and the admin dashboard is unusable',
};

const DEFERRABLE_LEGAL_ENV = new Set([
  'LEGAL_OPERATOR_NAME', 'LEGAL_POSTAL_ADDRESS', 'PRIVACY_CONTACT_EMAIL',
  'DMCA_AGENT_NAME', 'DMCA_AGENT_EMAIL', 'DMCA_AGENT_ADDRESS', 'DMCA_AGENT_PHONE',
  'DMCA_AGENT_REGISTERED', 'PAYMENT_REFUND_POLICY',
]);

export const EXPLICIT_ENV = {
  SOCIAL_VERIFY_MODE: {
    values: ['off', 'trust', 'live'],
    why: "defaults to 'off', where Spread-the-Word registers posts and pays nobody. Production wants 'live' (real X verification); 'off' is a legitimate choice, but it has to be a choice",
  },
};

// ── Everything else, classified so nothing can be added without a decision. `test/preflight.js`
export const OPERATIONAL_ENV = [
  'ETH_VAULT_PAYOUT_LIVE',
  'COMMAND_TOKEN_SECRET',
  'CAPER_RNG_SECRET',
  'LEGAL_PROFILE_DEFER',
  'MOD_READ_KEY',
  'MOD_KEYS',
  'SKIP_BOOT_DDL',
  'LEADERBOARD_CACHE_MS',
  'HOME_BOARD_CACHE_MS',
  'PUBLIC_READ_CACHE_MS',
  'CSP_NONCE',
  'RENDER_GIT_COMMIT',
  'GIT_SHA',
  'DATABASE_URL', 'NODE_ENV', 'PORT', 'PG_POOL_MAX', 'REDIS_URL', 'RENDER', 'TRUST_PROXY', 'PUBLIC_URL',
  'PG_STATEMENT_TIMEOUT_MS', 'PG_LOCK_TIMEOUT_MS', 'PG_IDLE_TX_TIMEOUT_MS',
  'PG_CONNECT_TIMEOUT_MS', 'PG_IDLE_TIMEOUT_MS',
  'WS_PING_MS', 'WS_MAX_BUFFER', 'WS_MAX_CONNECTIONS', 'INVARIANT_WEBHOOK_URL', 'CITY_WIRE_WEBHOOK_URL',
  'ECONOMY_MONITOR_LEDGER_ROWS_WARN', 'ECONOMY_MONITOR_NET_CASH_WARN', 'ECONOMY_MONITOR_NET_OMR_WARN',
  'DRAIN_MS',
  'WORKER_STALE_SEC', 'WORKER_WATCH_MS', 'WORKER_JOB_TIMEOUT_MS', 'WORKER_JOB_SLOW_MS',
  'RATE_LIMIT', 'RATE_AUTH_BURST', 'RATE_AUTH_PER_SEC', 'RATE_HUMAN_BURST',
  'RATE_HUMAN_PER_SEC', 'RATE_PUBLIC_BURST', 'RATE_PUBLIC_PER_SEC', 'RATE_READ_BURST',
  'RATE_READ_PER_SEC', 'RATE_EMAIL_PROBE_BURST', 'RATE_EMAIL_PROBE_PER_SEC', 'WS_ALLOW_QUERY_TOKEN',
  'PRIVY_APP_ID', 'X_BEARER_TOKEN', 'X_CLIENT_ID', 'X_CLIENT_SECRET', 'X_TARGET_USER_ID',
  'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'PUSH_SKIP_ACTIVE_MIN',
  'EMAIL_API_KEY', 'EMAIL_FROM', 'EMAIL_API_URL', 'DIGEST_LAPSE_DAYS', 'DIGEST_COOLDOWN_DAYS', 'DIGEST_MAX_LAPSE_DAYS',
  'SOCIAL_GAME_URL', 'SOCIAL_X_HANDLE', 'WALLETCONNECT_PROJECT_ID', 'X_CHECK_CD_MS', 'X_FOLLOW_PAGES',
  'CHAIN_CONFIRMATIONS', 'CHAIN_ID', 'CHAIN_POLL_MS', 'CHAIN_RPC_URL', 'CHAIN_RPC_TIMEOUT_MS', 'CHAIN_START_BLOCK', 'WALLET_FORGE_RPC_TIMEOUT_MS',
  'GENESIS_LAUNCH_PHASE',
  'INVENTORY_BOND_MANIFEST_PATH', 'INVENTORY_BOND_MANIFEST_SHA256',
  'GENESIS_AUCTION_MANIFEST_PATH', 'GENESIS_AUCTION_MANIFEST_SHA256',
  'DAILY_CAP_OMR', 'OMERTA_BOND_ADDRESS', 'OMERTA_FEES_ADDRESS',
  'OMR_V4_ORACLE_ADDRESS', 'V4_ORACLE_KEEPER_PK', 'V4_ORACLE_CONFIRMATIONS',
  'V4_ORACLE_TX_TIMEOUT_MS', 'V4_ORACLE_LEASE_MS',
  'GEARVAULT_ADDRESS',
  'STREET_DEED_ADDRESS',
  'STOCK_VAULT_ADDRESS', 'ERC6551_REGISTRY', 'ERC6551_ACCOUNT_IMPL', 'ERC6551_SALT',
  'STOCK_TOKEN_REGISTRY_ADDRESS', 'RWA_BALLOT_PUBLISHER_PK', 'STOCK_KEEPER_PK', 'STOCK_RPC_TIMEOUT_MS',
  'STOCK_ALLOCATION_SIGNER_PK', 'STOCK_AUTH_TTL_SEC', 'STOCK_TOKEN_ADDRESSES',
  'OMR_ADDRESS', 'OMERTA_HOOK_ADDRESS',
  'DEX_BOT_PK', 'POL_BOT_PK', 'DEX_RPC_TIMEOUT_MS', 'DEX_RECEIPT_TIMEOUT_MS', 'UNIVERSAL_ROUTER_ADDRESS', 'POSITION_MANAGER_ADDRESS', 'STATE_VIEW_ADDRESS', 'POOL_MANAGER_ADDRESS',
  'LIQUIDITY_AUTOMATION_ENABLED', 'LIQUIDITY_AUTOMATION_MANIFEST_PATH', 'LIQUIDITY_AUTOMATION_MANIFEST_SHA256',
  'LIQUIDITY_KEEPER_PK', 'LIQUIDITY_RPC_URLS', 'BOND_AUTOMATION_DAILY_OMR',
  'DEX_BOT_ENABLED', 'OMERTA_ORACLE_PK', 'ORACLE_KEEPER_PK',
  'POL_POSITION_OWNER', 'DEX_POOL_FEE', 'DEX_POOL_TICK_SPACING',
  'MARKET_V2_RPC_URL', 'MARKET_V2_KEEPER_KEY', 'ETH_REWARDS_KEEPER_KEY', 'OMR_GAME_TOKEN_ADDRESS', 'OMR_GAME_TOKEN_RUNTIME_HASH',
  'ETH_REWARDS_AUTOMATION_ENABLED', 'ETH_REWARDS_MANIFEST_PATH', 'ETH_REWARDS_MANIFEST_SHA256', 'ETH_STAKING_UI_ENABLED',
  'MARKET_V2_AUTOMATION_ENABLED', 'MARKET_V2_MANIFEST_PATH', 'MARKET_V2_MANIFEST_SHA256',
  'DEX_BUYBACK_MAX_ETH', 'POL_PAIR_MAX_ETH', 'DEX_MAX_SLIPPAGE_BPS', 'DEX_TWAP_MAX_AGE_S', 'DEX_BOT_EVERY_MS',
  'DEX_POOL_FROM_BLOCK', 'LP_LOG_CHUNK',
  'DYNASTY_NFT_ADDRESS',
  'DEED_RECOVERY_ADDRESS', 'DEED_RECOVER_AFTER_MS',
  'ALCHEMIST_ADDRESS', 'ALCHEMIST_ASSET',
  'VOUCHER_CLAIM_ADDRESS', 'OMR_CUSTODY_ADDRESS', 'WATCHER_MAX_LOG_CHUNK', 'VOUCHER_RECLAIM_GRACE_SEC', 'VOUCHER_SIGNER_PK',
  'BOND_DEV_BPS', 'BOND_DISCOUNT_BPS', 'BOND_ETH_SCORE_OMR', 'BOND_LP_SCORE_PER_ETH_DAY', 'BOND_PLEDGE_MIN', 'BOND_POL_BPS',
  'BOND_QUOTE_TTL_SEC', 'BOND_RWA_BPS', 'BOND_VEST_HOURS', 'BOND_VIG_BPS', 'EARLY_SELL_TAX_BPS',
  'FEE_RWA_BPS', 'FRESH_WINDOW_MS', 'MINT_FEE_ETH',
  'PLEX_GENESIS_OMR_PER_ETH', 'PLEX_PREMIUM_BPS', 'PLEX_RESPAWN_OMR',
  'STORE_PLEX_FLOOR', 'STORE_PLEX_PREMIUM_BPS',
  'RESPAWN_FEE_ETH', 'SEASON_MODS', 'SELL_TAX_BPS', 'SELL_TAX_DEV_BPS',
  'SELL_TAX_LP_BPS', 'SELL_TAX_RWA_BPS',
  'VIG_BPS', 'VIG_MAX_PRICE_JUMP', 'VIG_RESERVE_BPS',
  'WITHDRAW_TAX_BPS',
  'FEE_COMMUNITY_BPS', 'SELL_TAX_COMMUNITY_BPS',
  'HARVEST_COMMUNITY_BPS', 'POL_FEES_VIG_BPS', 'FAMILY_MAX_PRICE_JUMP', 'BANK_MAX_PRICE_JUMP',
  'TAX_MAX_PRICE_JUMP', 'STOCK_MAX_PRICE_JUMP',
  'POPULATION_OFF',
  'CLOUD_SHIFT_OFF',
  'AGENT_CLOUD_SHIFT_INTERVAL_MS',
  'AGENT_CLOUD_SHIFT_MAX_PER_IP',
  'AGENT_CLOUD_SHIFT_MAX_GLOBAL',
  'AGENT_SSE_MAX',
  'AGENT_SSE_MAX_PER_IP',
  'WS_MAX_PER_IP',
  'REFERRAL_PRECHAIN_MODE',
  'LOG_LEVEL',
  'SENTRY_DSN',
  'OPS_ERROR_WEBHOOK_URL',
  'CSP_ENFORCE',
  'MEDIA_BASE_URL',
  'BOOK_TAB_GATE_FROM',
];

/**
 * BLUE-TEAM M1: the security-critical preflight subset for a NON-API process (the worker). The worker
 * never ran preflight, yet it CONSUMES test-only roll/timer knobs at call time — WANTED_HUNT_P drives
 * the NPC-hunter kill sweep, LAW_BUST_P the RICO force-bust, every *_MS a sweep window. A knob set
 * only on the worker's env (not the shared group, where the API would refuse and make it visible)
 * would reach production unseen. The API-only checks (JWT/SOCIAL_VERIFY_MODE the worker doesn't need)
 * don't apply, so this is the subset that does: the TEST_ONLY leak. Returns the offending keys.
 */
export function testOnlyLeaks(env = process.env) {
  return isHardened(env) ? TEST_ONLY_ENV.filter((k: DomainValue) => env[k] != null) : [];
}

/**
 * Market V2 / Ink (57073) legacy-V1 isolation guard enforced on BOTH API (preflight) and worker boot.
 * Prevents retired V1 watchers or keepers from starting alongside Market V2 / Ink deployments.
 */
export function legacyV1EnvConflicts(env: DomainValue = process.env): string[] {
  if (!isHardened(env)) return [];
  const marketV2OrInkActive = String(env.CHAIN_ID || '').trim() === '57073'
    || Boolean(String(env.MARKET_V2_MANIFEST_PATH || '').trim())
    || Boolean(String(env.ETH_REWARDS_MANIFEST_PATH || '').trim())
    || Boolean(String(env.GENESIS_AUCTION_MANIFEST_PATH || '').trim())
    || Boolean(String(env.OMR_CUSTODY_ADDRESS || '').trim());
  if (!marketV2OrInkActive) return [];
  const legacySet = [
    'ALCHEMIST_ADDRESS',
    'OMERTA_BOND_ADDRESS',
    'OMR_V4_ORACLE_ADDRESS',
    'VOUCHER_CLAIM_ADDRESS',
    'UNIVERSAL_ROUTER_ADDRESS',
    'OMR_ADDRESS',
    'OMERTA_HOOK_ADDRESS',
    'POSITION_MANAGER_ADDRESS',
    'STATE_VIEW_ADDRESS',
    'DEX_BOT_PK',
    'POL_BOT_PK',
    'STOCK_VAULT_ADDRESS',
    'STOCK_KEEPER_PK',
  ].filter((k) => Boolean(String(env[k] || '').trim()));
  if (env.DEX_BOT_ENABLED === 'on') legacySet.push('DEX_BOT_ENABLED=on');
  if (env.LIQUIDITY_AUTOMATION_ENABLED === 'on') legacySet.push('LIQUIDITY_AUTOMATION_ENABLED=on');
  return legacySet;
}

/** Every variable this file knows about — the set `test/preflight.js` checks src/ against. */
export const CLASSIFIED = new Set([
  ...TEST_ONLY_ENV, ...Object.keys(REQUIRED_ENV), ...Object.keys(EXPLICIT_ENV), ...OPERATIONAL_ENV,
]);

/**
 * Is this a real deployment? A real DATABASE_URL is the unforgeable "there is persistent value at
 * stake" signal — `npm start` never sets NODE_ENV, so hinging solely on it meant a deploy that
 * forgot the one variable most likely to be forgotten silently reverted every guard at once.
 */
export const isHardened = (env = process.env) =>
  env.NODE_ENV === 'production' || !!env.DATABASE_URL;

const RWA_REVIEWER_ID_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function normalizeRwaReviewerConfig(env = process.env) {
  const rawKey = env?.RWA_REVIEWER_KEY;
  const rawId = env?.RWA_REVIEWER_ID;
  const keySupplied = rawKey !== undefined && rawKey !== null;
  const idSupplied = rawId !== undefined && rawId !== null;
  const errors: DomainValue[] = [];
  if (!keySupplied && !idSupplied) return { enabled: false, key: null, id: null, errors };
  if (keySupplied !== idSupplied) errors.push('pair');

  const keyText = typeof rawKey === 'string' ? rawKey : '';
  const canonicalKey = keyText.trim();
  if (typeof rawKey !== 'string' || !canonicalKey || keyText !== canonicalKey) errors.push('key');

  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (typeof rawId !== 'string' || id.length < 1 || id.length > 200) errors.push('id_bounds');
  if (id && RWA_REVIEWER_ID_UNSAFE.test(id)) errors.push('id_unsafe');

  const modKey = typeof env?.MOD_KEY === 'string' ? env.MOD_KEY.trim() : '';
  if (canonicalKey && modKey && canonicalKey === modKey) errors.push('key_mod_collision');
  if (id && canonicalKey && id === canonicalKey) errors.push('id_key_collision');
  if (id && modKey && id === modKey) errors.push('id_mod_collision');

  const uniqueErrors = [...new Set(errors)];
  const enabled = keySupplied && idSupplied && uniqueErrors.length === 0;
  return { enabled, key: enabled ? keyText : null, id: enabled ? id : null, errors: uniqueErrors };
}

/**
 * Run the deploy checks. Returns `{ errors, warnings }` — the caller decides what to do with them
 * (buildServer throws on errors). Pure over `env`, so the test can drive it without touching the
 * real process.
 */
export function preflight(env: DomainValue = process.env) {
  const errors: DomainValue[] = [], warnings: DomainValue[] = [];
  if (!isHardened(env)) return { errors, warnings };  // dev/CI keeps the convenient fallbacks
  const deferLegal = env.LEGAL_PROFILE_DEFER === 'on';
  if (env.LEGAL_PROFILE_DEFER != null && !['on', 'off'].includes(env.LEGAL_PROFILE_DEFER))
    errors.push('LEGAL_PROFILE_DEFER must be on or off when supplied.');
  if (env.RESOURCE_ECONOMY === 'on') {
    if (!['test', 'live'].includes(env.RESOURCE_PAYMENTS_MODE)) errors.push('RESOURCE_PAYMENTS_MODE must explicitly select test or live before resource intake.');
    for (const key of ['RESOURCE_STRIPE_SECRET_KEY', 'RESOURCE_STRIPE_WEBHOOK_SECRET'])
      if (!env[key]?.trim()) errors.push(`${key} is required before resource intake.`);
    let publicUrl: DomainValue;
    try { publicUrl = new URL(env.PUBLIC_URL); } catch { /* rejected below */ }
    if (!publicUrl || publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password)
      errors.push('PUBLIC_URL must be trusted HTTPS before resource intake.');
    if (env.RESOURCE_COMPUTE_ENABLED === 'on') {
      if (env.RESOURCE_PAYMENTS_MODE !== 'live') errors.push('Real resource compute requires live payment mode.');
      if (!env.RESOURCE_OPENAI_API_KEY?.trim()) errors.push('RESOURCE_OPENAI_API_KEY is required before resource compute.');
      let catalog: DomainValue;
      try { catalog = JSON.parse(env.RESOURCE_COMPUTE_CATALOG); } catch { /* rejected below */ }
      if (!Array.isArray(catalog) || !catalog.length) errors.push('RESOURCE_COMPUTE_CATALOG must explicitly configure capabilities before resource compute.');
    }
  }

  for (const [key, why] of Object.entries(REQUIRED_ENV)) {
    if (deferLegal && DEFERRABLE_LEGAL_ENV.has(key) && env[key] == null)
      warnings.push(`${key} is absent under LEGAL_PROFILE_DEFER=on — legal policies remain unavailable until the profile is complete.`);
    else if (!env[key]) errors.push(`${key} must be set for a real deployment — ${why}.`);
  }

  for (const key of ['LEGAL_OPERATOR_NAME', 'LEGAL_POSTAL_ADDRESS', 'PRIVACY_CONTACT_EMAIL', 'DMCA_AGENT_NAME', 'DMCA_AGENT_EMAIL', 'DMCA_AGENT_ADDRESS', 'DMCA_AGENT_PHONE', 'PAYMENT_REFUND_POLICY'])
    if (env[key] != null && (typeof env[key] !== 'string' || !env[key].trim())) errors.push(`${key} must contain real operator information.`);
  if (env.DMCA_AGENT_REGISTERED !== 'true' && !(deferLegal && env.DMCA_AGENT_REGISTERED == null))
    errors.push('DMCA_AGENT_REGISTERED must be true after external registration is verified.');
  for (const key of ['PRIVACY_CONTACT_EMAIL', 'DMCA_AGENT_EMAIL'])
    if (env[key] != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env[key])) errors.push(`${key} must be a valid contact email.`);
  if (env.JWT_SECRET === 'dev-secret-change-me')
    errors.push('JWT_SECRET is still the public dev fallback — anyone could forge a token for any account.');
  if (env.JWT_SECRET && env.JWT_SECRET !== 'dev-secret-change-me') {
    const s = String(env.JWT_SECRET);
    if (s.length < 24 || new Set(s).size < 8)
      errors.push('JWT_SECRET is too weak — HS256 over a low-entropy secret is offline-brute-forceable, after which anyone can forge a token for any account. Use a long, high-entropy random secret (≥24 chars, ≥8 distinct).');
  }
  const reviewer = normalizeRwaReviewerConfig(env);
  if (reviewer.errors.includes('pair'))
    errors.push('RWA_REVIEWER_KEY and RWA_REVIEWER_ID must be configured together; a partial reviewer perimeter is disabled.');
  if (reviewer.errors.includes('key'))
    errors.push('RWA_REVIEWER_KEY must be nonempty and have no surrounding HTTP-header whitespace.');
  if (reviewer.errors.includes('id_bounds'))
    errors.push('RWA_REVIEWER_ID must contain 1 through 200 characters after trimming.');
  if (reviewer.errors.includes('id_unsafe'))
    errors.push('RWA_REVIEWER_ID must not contain control, format, or line-separator characters.');
  if (reviewer.errors.includes('key_mod_collision'))
    errors.push('RWA_REVIEWER_KEY must be distinct from MOD_KEY; reviewer and moderator authority cannot share a secret.');
  if (reviewer.errors.includes('id_key_collision'))
    errors.push('The public reviewer identity must be distinct from the reviewer secret.');
  if (reviewer.errors.includes('id_mod_collision'))
    errors.push('The public reviewer identity must be distinct from MOD_KEY.');
  if (env.MARKET_SEED === 'omerta-server-seed')
    errors.push('MARKET_SEED is the public default, which makes every seeded draw (Numbers/Track/Fight/goods) predictable.');
  if (env.MARKET_SEED) {
    const seed = String(env.MARKET_SEED);
    if (seed.length < 24 || new Set(seed).size < 8)
      errors.push('MARKET_SEED is too weak — use a long, high-entropy random secret (≥24 chars, ≥8 distinct). A short seed is offline-recoverable from the public prices board.');
  }

  const leaked = TEST_ONLY_ENV.filter((k: DomainValue) => env[k] != null);
  if (leaked.length)
    errors.push(`Test-only roll/timer overrides must not be set in production (they pin money rolls to always-win and collapse the pacing timers): ${leaked.join(', ')}`);

  for (const [key, spec] of Object.entries(EXPLICIT_ENV)) {
    if (env[key] == null)
      errors.push(`${key} must be set explicitly in production — ${spec.why}. Valid: ${spec.values.join(' | ')}.`);
    else if (!spec.values.includes(env[key]))
      errors.push(`${key}="${env[key]}" is not valid. Valid: ${spec.values.join(' | ')}.`);
  }

  if (
    env.GENESIS_LAUNCH_PHASE != null
      && !['legacy', 'prepare', 'auction', 'migration', 'oracle_warmup', 'live', 'failed']
        .includes(String(env.GENESIS_LAUNCH_PHASE).trim().toLowerCase())
  ) {
    errors.push('GENESIS_LAUNCH_PHASE is invalid. Valid: legacy | prepare | auction | migration | oracle_warmup | live | failed.');
  }

  if (env.SOCIAL_VERIFY_MODE === 'trust')
    warnings.push("SOCIAL_VERIFY_MODE=trust pays the Spread-the-Word faucet without verifying anything — fine for a closed alpha, not for an open server.");
  if (env.SOCIAL_VERIFY_MODE === 'live') {
    if (!env.X_BEARER_TOKEN)
      warnings.push('SOCIAL_VERIFY_MODE=live but X_BEARER_TOKEN is not set — the Spread-the-Word cash faucet '
        + 'reports itself OFF and pays nobody, and "Follow on X" is dropped from the First-Week checklist. '
        + 'Set X_BEARER_TOKEN (and X_TARGET_USER_ID for the follow check) to turn the growth loop on.');
    else if (!env.X_TARGET_USER_ID)
      warnings.push('SOCIAL_VERIFY_MODE=live with X_BEARER_TOKEN but no X_TARGET_USER_ID — post checks work, '
        + 'but "Follow on X" cannot be verified, so it is dropped from the First-Week checklist.');
  }
  if (!env.SOCIAL_GAME_URL && !env.PUBLIC_URL)
    warnings.push('Neither PUBLIC_URL nor SOCIAL_GAME_URL is set — every referral link, share prompt '
      + 'and social card will point at the built-in default domain, not yours. Set PUBLIC_URL to this '
      + "server's own origin (it is also what one-click X sign-in derives its callback from).");
  if (env.WS_ALLOW_QUERY_TOKEN === 'on')
    warnings.push('WS_ALLOW_QUERY_TOKEN=on puts player tokens in URLs, where proxies and access logs keep them.');
  if (!env.INVARIANT_WEBHOOK_URL)
    warnings.push('INVARIANT_WEBHOOK_URL is not set — the §10.4 economy-drift, backup-failure, oracle-halt '
      + 'and real-value-invariant alarms have nowhere to shout and reach only a log line. Set it (a Slack/'
      + 'Discord webhook) on BOTH processes: the worker fires most alarms, and the API is the only one '
      + 'that can page when the WORKER is dead.');
  if (env.CITY_WIRE_WEBHOOK_URL && env.CITY_WIRE_WEBHOOK_URL === env.INVARIANT_WEBHOOK_URL)
    errors.push('CITY_WIRE_WEBHOOK_URL and INVARIANT_WEBHOOK_URL point at the SAME channel — public city '
      + 'drama would bury the private §10.4/backup/oracle alarms. Use two distinct webhooks.');
  if (env.TRUST_PROXY && !['on', 'off'].includes(env.TRUST_PROXY))
    errors.push("TRUST_PROXY must be 'on' on Render or 'off' without its protected edge; numeric hop counts and arbitrary proxy modes are refused.");
  if (env.RENDER === 'true' && env.TRUST_PROXY !== 'on')
    errors.push("RENDER=true requires TRUST_PROXY='on' so client identity comes from Render's protected CF-Connecting-IP header.");
  if (env.RENDER !== 'true' && env.TRUST_PROXY === 'on')
    errors.push("TRUST_PROXY='on' requires RENDER=true; outside Render, callers can supply CF-Connecting-IP themselves.");
  if (env.RENDER !== 'true' && (!env.TRUST_PROXY || env.TRUST_PROXY === 'off') && env.RATE_LIMIT !== 'off')
    warnings.push('TRUST_PROXY is off: behind a load balancer every request looks like one IP, so the per-IP auth throttle collapses to a single shared bucket.');
  if (!env.MOD_KEY || (env.MOD_KEY || '').length < 24)
    warnings.push('MOD_KEY is short — it is the only credential on the mod perimeter (ban, mod-kill, confiscate, comp grants). Use a long random secret.');
  if (env.MOD_KEYS != null && String(env.MOD_KEYS).trim() !== '') {
    const parts = String(env.MOD_KEYS).split(',');
    const seenOps = new Set<string>();
    const seenSecrets = new Set<string>();
    const sharedSecrets = new Set([env.MOD_KEY, env.MOD_READ_KEY, env.RWA_REVIEWER_KEY].map((v) => String(v || '').trim()).filter(Boolean));
    for (const rawPart of parts) {
      const part = rawPart.trim();
      const idx = part.indexOf(':');
      if (!part || idx <= 0) {
        errors.push('MOD_KEYS contains a malformed entry — each entry must use operator:secret format.');
        continue;
      }
      const operator = part.slice(0, idx).trim();
      const secret = part.slice(idx + 1).trim();
      if (!operator || operator.length > 64) {
        errors.push('MOD_KEYS operator name must be 1..64 characters.');
      } else if (seenOps.has(operator.toLowerCase())) {
        errors.push(`MOD_KEYS contains duplicate operator name "${operator}".`);
      } else {
        seenOps.add(operator.toLowerCase());
      }
      if (secret.length < 24 || new Set(secret).size < 8) {
        errors.push(`MOD_KEYS secret for "${operator || 'unknown'}" is too weak (require >=24 chars and >=8 distinct characters).`);
      } else if (seenSecrets.has(secret)) {
        errors.push(`MOD_KEYS contains duplicate secrets across operators (operator "${operator}").`);
      } else if (sharedSecrets.has(secret)) {
        errors.push(`MOD_KEYS secret for "${operator}" must be distinct from MOD_KEY, MOD_READ_KEY, and RWA_REVIEWER_KEY.`);
      } else {
        seenSecrets.add(secret);
      }
    }
  }

  {
    const PREMIUM = Number(env.PLEX_PREMIUM_BPS ?? 10000) / 10000;
    const GENESIS_RATE = Number(env.PLEX_GENESIS_OMR_PER_ETH ?? 205882) * PREMIUM;
    const eth = Number(env.RESPAWN_FEE_ETH ?? 0.10);
    const omr = Number(env.PLEX_RESPAWN_OMR ?? Math.round(0.10 * GENESIS_RATE));
    const implied = eth > 0 ? omr / eth : null;
    if (implied !== null && Number.isFinite(GENESIS_RATE) && GENESIS_RATE > 0 && Math.abs(implied - GENESIS_RATE) / GENESIS_RATE > 0.05)
      warnings.push('The respawn\'s PLEX and ETH rails disagree on what value is worth: it implies '
        + `${Math.round(implied)} $OMR/ETH against the genesis rate's ${Math.round(GENESIS_RATE)}. `
        + 'Pre-market the $OMR price is the STATIC floor and ignores the ETH fee entirely, so whichever '
        + 'rail is cheap is the one people will use. Move PLEX_RESPAWN_OMR with RESPAWN_FEE_ETH.');
  }
  {
    const WAVES = [0.01, 0.025, 0.035, 0.045, 0.05];
    const fee = Number(env.MINT_FEE_ETH ?? 0.01);
    if (!WAVES.some((w: DomainValue) => Math.abs(fee - w) < 1e-9))
      warnings.push(`The live mint fee (${fee} ETH) is OFF the published tranche schedule `
        + `(${WAVES.join(' / ')} ETH). The schedule is a published commitment — set the fee to a `
        + 'MINT_TRANCHES wave, or publish a new table.');
  }

  {
    const disc = Number(env.BOND_DISCOUNT_BPS ?? 800); // rules.tail.js BONDS.DISCOUNT_BPS
    const tax = Number(env.SELL_TAX_BPS ?? 900); // rules.tail.js SELL_TAX.BPS
    // Market V2 uses fixed 400 bps manager fees (SELL_TAX_BPS=0 disables legacy V1 sell tax).
    if (tax > 0 && disc >= tax)
      warnings.push(`BOND_DISCOUNT_BPS (${disc}) is not below SELL_TAX_BPS (${tax}) — a bond flipped `
        + 'straight back through the pool now makes money, so bonding is a subsidy on selling rather '
        + 'than capital formation. Keep the discount strictly under the sell tax.');
  }

  // Market V2 / ETH rewards / custody completeness checks
  if (env.MARKET_V2_AUTOMATION_ENABLED === 'on') {
    for (const k of ['MARKET_V2_MANIFEST_PATH', 'MARKET_V2_MANIFEST_SHA256', 'MARKET_V2_RPC_URL', 'MARKET_V2_KEEPER_KEY']) {
      if (!String(env[k] || '').trim()) {
        errors.push(`MARKET_V2_AUTOMATION_ENABLED=on requires ${k} to be configured.`);
      }
    }
  }
  if (env.ETH_REWARDS_AUTOMATION_ENABLED === 'on') {
    for (const k of ['ETH_REWARDS_MANIFEST_PATH', 'ETH_REWARDS_MANIFEST_SHA256', 'MARKET_V2_RPC_URL']) {
      if (!String(env[k] || '').trim()) {
        errors.push(`ETH_REWARDS_AUTOMATION_ENABLED=on requires ${k} to be configured.`);
      }
    }
    if (!String(env.ETH_REWARDS_KEEPER_KEY || env.MARKET_V2_KEEPER_KEY || '').trim()) {
      errors.push('ETH_REWARDS_AUTOMATION_ENABLED=on requires ETH_REWARDS_KEEPER_KEY (or MARKET_V2_KEEPER_KEY).');
    }
  }
  if (env.ETH_STAKING_UI_ENABLED === 'on') {
    for (const k of ['OMR_GAME_TOKEN_ADDRESS', 'OMR_GAME_TOKEN_RUNTIME_HASH', 'CHAIN_RPC_URL']) {
      if (!String(env[k] || '').trim()) {
        errors.push(`ETH_STAKING_UI_ENABLED=on requires ${k} to be configured.`);
      }
    }
    const hasEthPin = Boolean(String(env.ETH_REWARDS_MANIFEST_PATH || '').trim() && String(env.ETH_REWARDS_MANIFEST_SHA256 || '').trim());
    const hasV2Pin = Boolean(String(env.MARKET_V2_MANIFEST_PATH || '').trim() && String(env.MARKET_V2_MANIFEST_SHA256 || '').trim());
    if (!hasEthPin && !hasV2Pin) {
      errors.push('ETH_STAKING_UI_ENABLED=on requires a SHA-256 pinned ETH_REWARDS_MANIFEST_PATH or MARKET_V2_MANIFEST_PATH.');
    }
  }
  if (String(env.OMR_CUSTODY_ADDRESS || '').trim() && !String(env.OMR_GAME_TOKEN_ADDRESS || '').trim()) {
    warnings.push('OMR_CUSTODY_ADDRESS is configured without OMR_GAME_TOKEN_ADDRESS — pre-debit OmertaRestrictedOMRV2.isRecipient checks are skipped.');
  }

  // Ink / Market V2 legacy-V1 isolation guard: refuse starting retired V1 watchers or keepers alongside Market V2 / Ink (57073).
  const legacySet = legacyV1EnvConflicts(env);
  if (legacySet.length) {
    errors.push(`Retired V1 legacy chain variables must remain unset alongside Market V2 / Ink (57073): ${legacySet.join(', ')}.`);
  }

  for (const [k, why] of Object.entries(RETIRED_ENV)) if (env[k]) warnings.push(`${k} is set but ${why}`);

  return { errors, warnings };
}

export const RETIRED_ENV = {
  TRADE_FEE_HOOK_ADDRESS: 'the swap trade fee is retired (2026-08-11) — a PoolKey holds one hook, and '
    + "the canonical pool's is the four-slice sell tax. Nothing reads this; unset it.",
  TRADE_FEE_BPS: 'the swap trade fee is retired (2026-08-11). Nothing reads this; unset it.',
  TRADE_VIG_BPS: 'the swap trade fee is retired (2026-08-11). Nothing reads this; unset it.',
};
