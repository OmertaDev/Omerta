-- OMERTÀ backend — M1 schema (see omerta-backend-spec.md §3)
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  auth_provider TEXT NOT NULL,
  auth_subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_ip TEXT, last_ip TEXT,
  -- Immutable signup provenance. NULL means legacy/untrusted and must never drive an automatic hold.
  created_ip_authority TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auth_provider, auth_subject)   -- one account per real identity (audit: no dup-identity race)
);
-- CREATE TABLE IF NOT EXISTS is a no-op on a live DB, so an inline column would never land on the
-- existing accounts table (the 2026-08-06 boot-crash lesson).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS created_ip_authority TEXT;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

-- Agent Alpha's first request must be recoverable before any bearer exists. Only a domain-separated
-- hash of its pre-written recovery credential is stored; the unique index is the database mutex that
-- maps concurrent/replayed bootstrap requests to one account without using account-scoped idempotency.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS guest_bootstrap_hash TEXT;

-- Legacy additive compatibility only: elapsed wall time is not recovery authority because an
-- untouched guest in bootstrap state has no other credential. Lifecycle events retire the mapping.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS guest_bootstrap_expires_at TIMESTAMPTZ;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS guest_bootstrap_token_version INT;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS guest_bootstrap_retired_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_guest_bootstrap_hash ON accounts (guest_bootstrap_hash);

CREATE TABLE IF NOT EXISTS account_persistent (
  account_id TEXT PRIMARY KEY,
  prestige INT NOT NULL DEFAULT 0,
  omr NUMERIC NOT NULL DEFAULT 0,
  staked NUMERIC NOT NULL DEFAULT 0,
  rewards NUMERIC NOT NULL DEFAULT 0,
  -- Make-Risk-Pay: unstaked principal UNBONDS for UNSTAKE_CD_MS before it is liquid — during the
  -- window it earns no yield and IS lootable (whack:loot), so the stake→extract path always has
  -- an exposure window. Released to `omr` lazily on accrual once unbond_at passes.
  unbonding NUMERIC NOT NULL DEFAULT 0,
  unbond_at TIMESTAMPTZ,
  wallet_address TEXT,
  recruits INT NOT NULL DEFAULT 0,
  onboard TEXT NOT NULL DEFAULT '{}',
  checkins_lifetime INT NOT NULL DEFAULT 0,
  referred_by TEXT, ref_paid BOOLEAN NOT NULL DEFAULT false,
  ref_spark BOOLEAN NOT NULL DEFAULT false,  -- the stepped EARLY referral payout fired (before full qualification)
  ref_l2_paid BOOLEAN NOT NULL DEFAULT false,  -- the tier-2 "family tree" finder's fee (to the grandrecruiter) fired for THIS account's qualification
  -- NULL = unreviewed/no shared-origin signal, TRUE = held from every referral value path,
  -- FALSE = an explicit shared-household clearance. Never overload the paid latches with review state.
  referral_same_ip_hold BOOLEAN,
  agent_flag BOOLEAN NOT NULL DEFAULT false,
  -- THE POPULATION: an NPC resident's account. The agent_flag TWIN — the account-level exclusion hook
  -- for the human-only surfaces (the Street Wage above all: a resident drawing emission would be theft
  -- from the endowment). Most other leaderboards need no change, since they rank by legend columns a
  -- resident never accrues — but any FUTURE step that gives residents a legend must exclude them on
  -- that board at the same time.
  npc_flag BOOLEAN NOT NULL DEFAULT false,
  deaths INT NOT NULL DEFAULT 0,
  -- §11 real-ETH entry fees (paid on-chain to OmertaFees, forwarded straight to the dev
  -- wallet — never in-game currency, never touches the §10.4 ledger). `minted` = paid the
  -- 0.01 ETH mint fee (the two-tier gate: only minted accounts can withdraw/mint gear).
  -- `mint_credits` / `respawn_tokens` are unspent on-chain payments the watcher credited.
  minted BOOLEAN NOT NULL DEFAULT false,
  mint_credits INT NOT NULL DEFAULT 0,
  respawn_tokens INT NOT NULL DEFAULT 0,
  season_revives_used INT NOT NULL DEFAULT 0,
  -- unspent paid stat RE-ROLLS (0.01 ETH each on-chain → RerollFeePaid → the watcher credits one);
  -- spent via POST /v1/character/reroll to re-roll the living character's (total-conserved) build.
  reroll_credits INT NOT NULL DEFAULT 0,
  -- M7 Phase 2 — the assassin's LEGEND (account-level, survives death like prestige/$OMR):
  -- lifetime feared-reputation (the "most feared" ladder) + lifetime confirmed kills.
  hitman_rep BIGINT NOT NULL DEFAULT 0,
  kills INT NOT NULL DEFAULT 0,
  boxing_wins INT NOT NULL DEFAULT 0,   -- lifetime fighter wins across the stable (a career legend that SURVIVES DEATH — the hitman-rep precedent)
  racer_wins INT NOT NULL DEFAULT 0,    -- lifetime racing-animal wins across the stable (a career legend that SURVIVES DEATH — the boxing-legend precedent)
  cartel_damage NUMERIC NOT NULL DEFAULT 0,   -- (World step two) lifetime cash looted from NPC rival families — THE WAR EFFORT (status, survives death)
  intel_ops INT NOT NULL DEFAULT 0,   -- (Wire step two) lifetime intel actions run — THE SPYMASTER (status, survives death)
  race_wins INT NOT NULL DEFAULT 0,   -- STREET RACES: lifetime race wins — THE WHEEL legend (status, survives death — the boxing-legend precedent)
  smuggled NUMERIC NOT NULL DEFAULT 0,   -- THE PORT step three: lifetime contraband value landed (clean collect + piracy take) — THE SMUGGLER'S LEGEND (status, survives death)
  -- NOTE: characters.active_at (Skills step two — shared skill-active cooldown) is added on the characters table below
  -- THE DYNASTY: the account-level RWA book survives death, so it's a generational fund — name it
  -- (a $OMR vanity sink). The name outlives every character and heads the legit-legend leaderboard.
  dynasty_name TEXT,
  -- THE LAW Phase 4 — the informant's mark. Set the moment an account turns state's evidence
  -- (`flip`): a permanent badge that FOLLOWS THE BLOODLINE (the heir carries it, like prestige) and
  -- makes the account a contract magnet — it VOIDS FAMILY OMERTÀ (fire/npcHit/postBounty on a rat
  -- ignore the family check, so even their own family — and the whole town, via the waived
  -- directed-contract floor — can hunt them). Pure status — no §10.4 surface.
  rat BOOLEAN NOT NULL DEFAULT false,
  -- THE STORE (ETH revenue packages) — account-level entitlements a real-ETH purchase grants. Both
  -- SURVIVE DEATH (a paid-for benefit carries to the heir, the `minted` precedent). `pass_until` is
  -- the Season Pass window; `patron` is the permanent ETH-patron status badge. NEITHER is §10.4
  -- currency — the Store grants only entitlements/access/status, so it writes zero `transactions` rows.
  pass_until TIMESTAMPTZ,
  patron BOOLEAN NOT NULL DEFAULT false,
  -- THE MADE MAN (economy v3 step 5, design §5 i / §11.2): the recurring $OMR subscription that buys
  -- STANDING, not power. Account-level and OUTSIDE the estate wipe by construction, so a paid window
  -- carries to the heir (the patron/pass_until precedent). Written by DIRECT SQL — it is absent from
  -- persistAccount's positional UPDATE, so the write is clobber-safe. NOT a §10.4 bucket: the dues
  -- are an ordinary ledgered $OMR burn (`made:dues`, which recycles to the desk like every sink).
  made_until TIMESTAMPTZ,
  wire_pending_days INT NOT NULL DEFAULT 0,  -- Store wire window bought with no living character (audit): parked here, applied at the next character's birth so a paid benefit is never dropped

  -- THE LEDGER (Season Pass reward track): a daily-claim track unlocked while the pass is active.
  -- pass_tier = highest tier claimed THIS season (reset when a fresh pass season starts); pass_at =
  -- the last claim (the ~daily cooldown). Account-level → the track survives death (the heir keeps
  -- claiming what the pass paid for). Rewards are status/consumables + a backed prize-pool $OMR stipend.
  pass_tier INT NOT NULL DEFAULT 0,
  pass_at TIMESTAMPTZ,
  -- THE DYNASTY FUND (RWA dividends + tiers): rwa_invested = cumulative $OMR ever invested (monotonic
  -- — drives the status tier ladder, never decreases). dividend_at = the last dividend claim (the
  -- ~daily cooldown). Dividends are paid from the sink-fed rwa_dividend_pool (a §10.4 transfer, never
  -- a mint — the stake-pool precedent), so holding RWA becomes a productive, generational asset.
  rwa_invested NUMERIC NOT NULL DEFAULT 0,
  dividend_at TIMESTAMPTZ,
  -- the Ledger's $OMR stipend is ACCRUED here at claim (in the same txn as the tier advance — never
  -- lost), then paid down from the backed prize pool by settlePassStipend (pool-bounded). Decoupling
  -- the durable owe from the pool payout means an empty/contended pool never consumes a reward and a
  -- payout failure never mis-advances the track (the stake-pool "pending, no forfeit" precedent).
  pass_owed NUMERIC NOT NULL DEFAULT 0,
  -- Server-persisted estate death report (UX-04) so the permadeath heir ceremony renders reliably
  -- across reloads and devices until acknowledged via POST /v1/character/death-ack.
  unseen_death_report JSONB
);

-- CHECK-IN LINEAGE GATE: the account survives death, so the once-per-day claim and its streak
-- must live here too. Character columns remain as a display/backward-compatibility mirror.
-- Kept as ALTERs so the gate lands on existing databases where CREATE TABLE IF NOT EXISTS is a no-op.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS referral_same_ip_hold BOOLEAN;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS checkin_day INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS checkin_streak INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS unseen_death_report JSONB;

CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  generation INT NOT NULL DEFAULT 1,
  alive BOOLEAN NOT NULL DEFAULT true,
  respect BIGINT NOT NULL DEFAULT 0,
  energy NUMERIC NOT NULL DEFAULT 50,
  nerve NUMERIC NOT NULL DEFAULT 10,
  health NUMERIC NOT NULL DEFAULT 100,
  cash NUMERIC NOT NULL DEFAULT 500,
  bank NUMERIC NOT NULL DEFAULT 0,
  muscle INT NOT NULL DEFAULT 5,
  cunning INT NOT NULL DEFAULT 5,
  speed INT NOT NULL DEFAULT 5,
  jail_until TIMESTAMPTZ,
  hosp_until TIMESTAMPTZ,
  loc TEXT NOT NULL DEFAULT 'docks',
  path TEXT,
  title TEXT,
  streak INT NOT NULL DEFAULT 0,
  checkin_day INT NOT NULL DEFAULT 0,
  lc_crime INT NOT NULL DEFAULT 0,
  ammo INT NOT NULL DEFAULT 25,
  cb INT NOT NULL DEFAULT 0,
  heat NUMERIC NOT NULL DEFAULT 0,
  trade_rep BIGINT NOT NULL DEFAULT 0,
  gta_at TIMESTAMPTZ,
  gun TEXT,
  vest TEXT,
  shoot_cd_until TIMESTAMPTZ,
  busts INT NOT NULL DEFAULT 0,
  lab TEXT,
  crew INT NOT NULL DEFAULT 0,
  crew_paid_at TIMESTAMPTZ,                         -- recurring sinks: crew wages ("the nut") accrue off this clock; unpaid past the window the crew downs tools
  heist_at TIMESTAMPTZ,
  season INT NOT NULL,
  -- §11 two-tier: mirrors account_persistent.minted onto the living street (and its heirs)
  -- so the character view can show "made" status. Account-level `minted` is the gate truth.
  minted BOOLEAN NOT NULL DEFAULT false,
  -- M7 Phase 2 — this STREET's kills this season (the fresh, contestable board); resets on
  -- season rollover and starts at 0 for an heir (dies with the man, unlike the account legend).
  season_kills INT NOT NULL DEFAULT 0,
  -- FIVE PILLARS #1 — HONOR ↔ INFAMY (−100..+100): the Fable identity axis, moved by deeds at
  -- existing sites (repay/save/settle vs welsh/rat/shank/oathbreak). NUMERIC so set-based clamped
  -- arithmetic (GREATEST/LEAST) is pg-mem-safe. Dies with the street; the heir echoes ×0.25.
  honor NUMERIC NOT NULL DEFAULT 0,
  npchit_at TIMESTAMPTZ,                          -- M7 Phase 3: NPC-hitman hire cooldown
  safe_until TIMESTAMPTZ,                          -- M7 Phase 4: safehouse — untargetable by fire/NPC-hit
  guard_price NUMERIC,                             -- M7 Phase 4: bodyguard-for-hire listing (NULL = not offering)
  fade_limit NUMERIC,                              -- Den step 2: open back-room dice challenge limit (NULL = not fading)
  poker_limit NUMERIC,                             -- Den step 3: open heads-up poker challenge limit (NULL = not dealing)
  -- D3: per-account daily cap on the PUBLIC wash route (a token bucket, like a business front's
  -- launderCapDay — heat was the only brake and it decays in minutes)
  wash_used NUMERIC NOT NULL DEFAULT 0,
  wash_at TIMESTAMPTZ,
  -- L3b — THE SHIELD CAP: a rolling-window token bucket on total safehouse TIME per day (the wash-bucket
  -- twin), so the earned survival shield can't keep a whale permanently off-grid. Refills
  -- SAFEHOUSE_DAILY_CAP_MS per day; entering a safehouse charges the granted stay against it.
  safehouse_used NUMERIC NOT NULL DEFAULT 0,
  safehouse_at TIMESTAMPTZ,
  -- D15: bust attempts on a rolling-24h token bucket (the wash/safehouse-bucket twin) — charged on
  -- the ATTEMPT, win or lose. Direct-SQL columns (outside persistCharacter's positional UPDATE).
  bust_used NUMERIC NOT NULL DEFAULT 0,
  bust_at TIMESTAMPTZ,
  -- THE REFILL CEILING: a rolling-window daily count of level-up refills (the wash-bucket twin).
  -- The refill is a nerve faucet whose rate is how often you level, and past level ~90 a crossing
  -- returns more nerve than the next level costs — self-sustaining, and the alpha's level-240
  -- speedrun reborn. The bucket keeps the early-game feel and bounds the late game by construction.
  refill_used NUMERIC NOT NULL DEFAULT 0,
  refill_at TIMESTAMPTZ,
  -- R1 audit F1: rolling-window cumulative $OMR invested into the Portfolio (the wash-bucket twin),
  -- so structuring (many sub-threshold buys) still draws RICO scrutiny once the window sum crosses.
  rwa_used NUMERIC NOT NULL DEFAULT 0,
  rwa_at TIMESTAMPTZ,
  respec_at TIMESTAMPTZ,                           -- D7: 24h between stat respecs (opposed rolls are shape-sensitive)
  guarded_by TEXT,                                 -- M7 Phase 4: my hired bodyguard's character id
  guarded_until TIMESTAMPTZ,                       -- M7 Phase 4: protection window (one absorb, then consumed)

  -- D2b: rolling racket/front income budget (a refilling token bucket of income-eligible
  -- ms). Caps total racket income to RACKET_DAILY_CAP hours/day regardless of how often a
  -- player touches an action, closing the "collect every <8h → ~24h/day" multiplier.
  -- Seeded at OFFLINE_CAP_MS so a first collect still yields the normal 8h burst.
  racket_credit_ms BIGINT NOT NULL DEFAULT 28800000,
  bank_credit_ms BIGINT NOT NULL DEFAULT 28800000,   -- Risk-to-Earn B2: daily bank-interest budget (seeded at OFFLINE_CAP_MS)
  -- Make-Risk-Pay: fresh deposits stay "in transit" for BANK_CLEAR_MS — the courier hasn't reached
  -- the vault, so a fire-kill loots CASH_LOOT_RATE of them too (cleared lazily on accrual).
  bank_intransit NUMERIC NOT NULL DEFAULT 0,
  bank_intransit_at TIMESTAMPTZ,
  -- THE LAW — the rap sheet. `heat_exposure` is the investigation meter: heat sustained above
  -- LAW.WATCH builds it lazily (§7.1, the business-scrutiny precedent), it bleeds passively, and
  -- crossing LAW.INDICT_AT files an indictment (`indicted_at` latch). A lawyer `retainer_until`
  -- softens the bust; `jury_bought` is a one-shot conviction-P cut for the current case; a rat's
  -- `witpro_until` is a state-funded untargetable relocation window. All reset with the street
  -- (the heir's row is fresh) — only the account-level `rat` badge follows the bloodline.
  heat_exposure NUMERIC NOT NULL DEFAULT 0,
  indicted_at TIMESTAMPTZ,
  retainer_until TIMESTAMPTZ,
  jury_bought BOOLEAN NOT NULL DEFAULT false,
  witpro_until TIMESTAMPTZ,
  world_raid_at TIMESTAMPTZ,                       -- THE LIVING WORLD P2: per-character NPC-raid cooldown
  pen_safe_until TIMESTAMPTZ,                      -- THE PEN: in-jail protection window (paid the yard boss — can't be shanked)
  hole_until TIMESTAMPTZ,                          -- THE PEN step two: solitary (a caught shank) — no yard actions, untouchable
  pen_faction TEXT,                                -- THE PEN step five: the yard crew this inmate runs with (cover from shanks; only functional while jailed)
  shank_at TIMESTAMPTZ,                            -- THE PEN: per-attacker shank cooldown (SIGN-OFF Tier 3) — direct-SQL, outside persistCharacter
  train_at TIMESTAMPTZ,                            -- PACING: per-session gym cooldown — direct-SQL, outside persistCharacter
  mission_at TIMESTAMPTZ,                          -- PACING: cooldown between mission claims (stops the ladder cascading) — direct-SQL
  street_action_at TIMESTAMPTZ,                    -- PACING: shared crime/deal cooldown — direct-SQL mutex, persisted across requests
  crew_sale_credit_ms BIGINT NOT NULL DEFAULT 0,   -- fractional worker-ms carried between lazy accrual windows
  welsher BOOLEAN NOT NULL DEFAULT false,          -- LOAN SHARKING: defaulted on a debt — can't borrow again (dies with the street)
  wanted_until TIMESTAMPTZ,                         -- LOAN step 4: WANTED — a defaulter under active pursuit (omertà stripped + NPC hunters + a pool bounty) until it lapses or they square up
  envelope_until TIMESTAMPTZ,                       -- THE ENVELOPE: standing graft to the cops — investigation meter builds slower while current (a $OMR sink)
  wire_until TIMESTAMPTZ,                           -- THE WIRE: the Street Wire premium-intelligence subscription window (a $OMR sink)
  wire_tier INT NOT NULL DEFAULT 0,                 -- THE WIRE step five: the active subscription TIER (0 none/lapsed; 1 Street Wire, 2 Wire Room, 3 Switchboard) — written by direct SQL (the disinfo_until pattern, off the persist positional UPDATE)
  disinfo_until TIMESTAMPTZ,                        -- THE WIRE step three: DISINFORMATION — while current, any WIRETAP reading you gets cooked private signals (a $OMR sink; an informant sees through it)
  active_at TIMESTAMPTZ,                            -- SKILLS step two: shared cooldown across capstone-unlocked ACTIVE abilities
  race_at TIMESTAMPTZ,                              -- STREET RACES: per-driver race cooldown (written by direct SQL, outside persist — the active_at pattern)
  port_used NUMERIC NOT NULL DEFAULT 0,             -- THE PORT: contraband bought in the rolling 24h supply window (the D3 wash-cap token bucket; direct SQL, outside persist)
  port_at TIMESTAMPTZ,                              -- …the window's start marker
  contraband NUMERIC NOT NULL DEFAULT 0,           -- THE PORT step four: warehoused landed contraband (BOOK VALUE at route.sell) — fenced later at a drifting price; direct SQL, dies with the street (heir starts at 0)
  berths INT NOT NULL DEFAULT 0,                    -- THE PORT step four: rented harbor slips — +1 fleet cap each; direct SQL
  is_npc BOOLEAN NOT NULL DEFAULT false,            -- THE POPULATION: an NPC resident (the convoys.is_npc precedent). A REAL character on every board — jumpable/contractable/robbable through the same audited paths — but excluded from the human-only surfaces (the wage, City Standing, ops, the funnel)
  npc_seed NUMERIC NOT NULL DEFAULT 0,              -- THE TURNOVER (step three): what a resident ARRIVED with. Lets the worker tell a resident who was BORN poor from one players have picked clean — a plain cash floor can't, and would respawn the cheap bands forever. Direct-SQL only (never in persistCharacter's positional UPDATE)
  last_accrued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE characters ADD COLUMN IF NOT EXISTS street_action_at TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS crew_sale_credit_ms BIGINT NOT NULL DEFAULT 0;

-- ── M2 street-side possessions (spec §3.2) ──
CREATE TABLE IF NOT EXISTS cars (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  trim_id TEXT NOT NULL,
  dmg INT NOT NULL DEFAULT 0,
  plate TEXT,                                    -- M8 vanity plate (display only, $OMR sink)
  listed BOOLEAN NOT NULL DEFAULT false,         -- Black Market escrow: the row STAYS (car conservation counts rows); melt/fence/repair reject it
  pledged BOOLEAN NOT NULL DEFAULT false,        -- Loan step 2: pledged as loan collateral — locked like `listed` (findCar/list reject); seized to the lender on default
  tune INT NOT NULL DEFAULT 0,                    -- STREET RACES: engine tune level (a cash-sink progression that adds race power)
  race_limit INT,                                 -- STREET RACES: listed to race for a wager up to this (consent-by-listing, the fade/bout pattern); NULL = not on the strip
  pink_slip BOOLEAN NOT NULL DEFAULT false,       -- STREET RACES step 2: offered for PINKS — the winner of a pink-slip race TAKES this car (ownership transfer, §10.4-neutral, cars conserve by row count). Cleared on a race/transfer.
  nos INT NOT NULL DEFAULT 0,                      -- STREET RACES step 2: nitrous charges (a per-car consumable — buy at a cash sink, spend one for a one-race power bump; absolute writes, pg-mem-safe)
  rarity TEXT NOT NULL DEFAULT 'common',           -- THE RARITY NFTs (v3 step 7): rolled + rng_audit'd when the car is EARNED (boosted / spawned), never bought with ETH. Pure status — no power curve reads it.
  minted_onchain BOOLEAN NOT NULL DEFAULT false,   -- EXTRACTED: the car is an ERC-1155 in the player's wallet. Out of play (loadOwned filters it out of owned.cars, so every in-game site stops seeing it) and therefore SAFE — carried to the heir instead of dying with the street.
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- THE PORT — maritime smuggling. A boat is an ownable vessel (bought like a car): a hold (cargo scale) +
-- speed (Coast Guard evasion). A run stores its state on the row (run_until = at sea; NULL = docked). Boats
-- can be impounded/sunk (the row deleted) and die with the street (the runEstate wipe).
CREATE TABLE IF NOT EXISTS boats (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  run_until TIMESTAMPTZ,                          -- at sea until this; NULL = docked
  run_route TEXT,                                 -- the active route (risk tier)
  run_hold INT NOT NULL DEFAULT 0,                -- cargo units this run
  run_cost NUMERIC NOT NULL DEFAULT 0,            -- what the cargo cost (the fine + loss-at-risk basis)
  run_escort BOOLEAN NOT NULL DEFAULT false,      -- an escort was hired (cuts interdiction)
  hull INT NOT NULL DEFAULT 0,                    -- step two: naval upgrade — +cargo hold per level
  engine INT NOT NULL DEFAULT 0,                  -- step two: naval upgrade — +knots per level
  rendezvous BOOLEAN NOT NULL DEFAULT false,      -- step two: docked + open to receive a mid-sea handoff (consent-by-listing)
  rarity TEXT NOT NULL DEFAULT 'common',          -- v3 step 7: rolled at the boatyard (earned in play), pure status
  minted_onchain BOOLEAN NOT NULL DEFAULT false,  -- v3 step 7: EXTRACTED — safe but inert (no runs, no piracy, no sale; survives the street)
  -- NOTE: step four warehouse (characters.contraband) + berths (characters.berths) are on the characters table below
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_boats_char ON boats (character_id);

-- step two: PIRACY — one interception attempt per pirate per live run (cleared when a boat's run starts/ends/moves)
CREATE TABLE IF NOT EXISTS port_intercepts (
  boat_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  PRIMARY KEY (boat_id, character_id)
);

CREATE TABLE IF NOT EXISTS character_items (
  character_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, item_id)
);

CREATE TABLE IF NOT EXISTS character_rackets (
  character_id TEXT NOT NULL,
  racket_id TEXT NOT NULL,
  PRIMARY KEY (character_id, racket_id)
);

CREATE TABLE IF NOT EXISTS character_assets (
  character_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  PRIMARY KEY (character_id, asset_id)
);

CREATE TABLE IF NOT EXISTS character_cargo (
  character_id TEXT NOT NULL,
  good_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, good_id)
);

-- Shared goods-shop supply and demand refresh with the four-hour price block.
CREATE TABLE IF NOT EXISTS goods_market_liquidity (
  good_id TEXT NOT NULL,
  district TEXT NOT NULL,
  price_block INT NOT NULL CHECK (price_block >= 0),
  bought INT NOT NULL DEFAULT 0 CHECK (bought >= 0),
  sold INT NOT NULL DEFAULT 0 CHECK (sold >= 0),
  human_bought INT NOT NULL DEFAULT 0 CHECK (human_bought >= 0),
  human_sold INT NOT NULL DEFAULT 0 CHECK (human_sold >= 0),
  PRIMARY KEY (good_id, district)
);

-- NFT gear is ACCOUNT-side (survives death, spec §3.2)
CREATE TABLE IF NOT EXISTS account_gear (
  account_id TEXT NOT NULL,
  gear_id TEXT NOT NULL,
  minted_onchain BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (account_id, gear_id)
);

CREATE TABLE IF NOT EXISTS character_guns (
  character_id TEXT NOT NULL,
  gun_id TEXT NOT NULL,
  PRIMARY KEY (character_id, gun_id)
);

-- ── M3 social systems (spec §3.3) ──
CREATE TABLE IF NOT EXISTS gangs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  tag TEXT NOT NULL UNIQUE,
  -- NPC FAMILIES (omerta-npc-families-design.md): founded by a RESIDENT so a solo player has
  -- somewhere to belong. The flag bars exactly two things — a COMMISSION seat (it cannot vote, and a
  -- silent ballot deadlocks decrees that move signed surfaces) and the FAMILY YIELD (real
  -- player-funded $OMR into a reserve nobody can spend from) — plus being declared war on (a family
  -- that never retaliates is a fixed-price standing farm). §10.4 deliberately still counts its
  -- treasury: that is a real bucket holding real ledgered value. Clears the moment a PLAYER takes
  -- the boss chair — the flag is about who RUNS it, and a player-run family must not be penalised.
  npc_flag BOOLEAN NOT NULL DEFAULT false,
  color TEXT,                                    -- M8 crest color, '#rrggbb' (display only, $OMR sink)
  seal INT NOT NULL DEFAULT 0,                   -- M8 family seal tier (display only; bought from omr_reserve)
  foundation INT NOT NULL DEFAULT 0,             -- THE FOUNDATION: family charity tier (bought from omr_reserve; public status + softens members' RICO conviction odds)
  treasury NUMERIC NOT NULL DEFAULT 0,
  omr_reserve NUMERIC NOT NULL DEFAULT 0,
  ammo_bank INT NOT NULL DEFAULT 0,
  lifetime_tribute NUMERIC NOT NULL DEFAULT 0,   -- standing for buyback payouts
  wars_won INT NOT NULL DEFAULT 0,               -- +10,000 standing each
  territory_earned NUMERIC NOT NULL DEFAULT 0,   -- (Territory step two) lifetime territory-racket income — THE EMPIRE (gang status)
  -- econ pass (audit: purchasable Commission standing): the CHAMBER ranks by THIS SEASON's showing
  -- (reset at rollover) — parked lifetime wealth no longer owns the head seat. The buyback family
  -- split keeps the lifetime formula (a different, signed surface). NUMERIC (pg-mem INT-arith quirk).
  season_tribute NUMERIC NOT NULL DEFAULT 0,
  season_wars NUMERIC NOT NULL DEFAULT 0,
  season INT NOT NULL DEFAULT 0,                 -- lazy rollover marker (the character pattern)
  weekly_week INT,
  weekly_progress NUMERIC NOT NULL DEFAULT 0,
  weekly_done BOOLEAN NOT NULL DEFAULT false,
  war_with TEXT,
  war_until TIMESTAMPTZ,
  war_score_us INT NOT NULL DEFAULT 0,
  war_score_them INT NOT NULL DEFAULT 0,
  -- THE DYNASTY FUND (family layer): the gang RWA book earns a ~daily dividend to the reserve
  -- (dividend_at = the cooldown; the stake-pool transfer, never a mint). rwa_invested = cumulative
  -- $OMR the FAMILY has invested (monotonic → the family crest tier). dynasty_name = the family fund's
  -- name (a $OMR vanity sink; heads the family-legit leaderboard). All §10.4-clean / status.
  dividend_at TIMESTAMPTZ,
  rwa_invested NUMERIC NOT NULL DEFAULT 0,
  dynasty_name TEXT,
  -- FIVE PILLARS #2/#3: oathbreaker_until = the mark a family wears after breaking a sworn pact
  -- (can't propose new treaties while marked — trust is priced). sov_points = lifetime sovereignty
  -- points from razing rival strongholds (NUMERIC, arith-safe; pure status, the war-effort twin).
  oathbreaker_until TIMESTAMPTZ,
  sov_points NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- role is the source of truth for command: 'boss' | 'underboss' | 'capo' | 'soldier'
CREATE TABLE IF NOT EXISTS gang_members (
  gang_id TEXT NOT NULL,
  character_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'soldier',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),   -- THE FOUNDATION step two: the bust-soften only helps members who joined BEFORE their indictment (freeload gate)
  post TEXT,                                      -- THE ROSTER (strategy package): the post this made man holds. One post per man, one man per post per family. NULL = on the street
  post_at TIMESTAMPTZ,                            -- when he took it — the reassign cooldown reads this
  PRIMARY KEY (gang_id, character_id)
);
-- (and the index below) must be added explicitly or the index build crashes at boot with
-- `column "post" does not exist`. joined_at backfills existing members with the migration timestamp.
ALTER TABLE gang_members ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE gang_members ADD COLUMN IF NOT EXISTS post TEXT;

ALTER TABLE gang_members ADD COLUMN IF NOT EXISTS post_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ix_gang_members_post ON gang_members(gang_id, post);

CREATE TABLE IF NOT EXISTS districts (
  id TEXT PRIMARY KEY,
  holder_gang TEXT,
  garrison NUMERIC NOT NULL DEFAULT 0,
  seized_at TIMESTAMPTZ,
  npc_holder TEXT,           -- THE OCCUPATION (World step five): an apex NPC outfit garrisons this core district; a family must LIBERATE it (seizeDistrict) — the perk is dormant until then
  watch_hour INT,            -- THE WATCH (strategy package): the UTC hour the holder declares their family stands ready. NULL = no watch declared, so every hour is a surprise
  contest_until TIMESTAMPTZ  -- THE SEALED BID (strategy package): a contest is running on this district until then. NULL = no contest open
);

-- THE SEALED BID: one sealed stake per family per contest. Amounts are SECRET until the contest
-- resolves — nothing reads this table for another gang's number, only for a COUNT of who's in.
CREATE TABLE IF NOT EXISTS district_bids (
  district_id TEXT NOT NULL,
  gang_id TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (district_id, gang_id)
);

INSERT INTO districts (id) SELECT 'docks'     WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='docks');

INSERT INTO districts (id) SELECT 'neon'      WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='neon');

INSERT INTO districts (id) SELECT 'foundry'   WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='foundry');

INSERT INTO districts (id) SELECT 'brick'     WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='brick');

INSERT INTO districts (id) SELECT 'canal'     WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='canal');

INSERT INTO districts (id) SELECT 'cathedral' WHERE NOT EXISTS (SELECT 1 FROM districts WHERE id='cathedral');
-- reboot (audit E1). cathedral stays free — the fallback on-ramp. Keep this mapping in lockstep with rules.js
-- WORLD.OCCUPATION.
UPDATE districts SET npc_holder='dockrats' WHERE id='docks'   AND holder_gang IS NULL AND npc_holder IS NULL AND garrison=0 AND seized_at IS NULL;

UPDATE districts SET npc_holder='zappa'    WHERE id='brick'   AND holder_gang IS NULL AND npc_holder IS NULL AND garrison=0 AND seized_at IS NULL;

UPDATE districts SET npc_holder='kryl'     WHERE id='canal'   AND holder_gang IS NULL AND npc_holder IS NULL AND garrison=0 AND seized_at IS NULL;

UPDATE districts SET npc_holder='moreau'   WHERE id='foundry' AND holder_gang IS NULL AND npc_holder IS NULL AND garrison=0 AND seized_at IS NULL;

UPDATE districts SET npc_holder='volkov'   WHERE id='neon'    AND holder_gang IS NULL AND npc_holder IS NULL AND garrison=0 AND seized_at IS NULL;
--   'kill'        — collectible ONLY by a completed hit (fire); a premium contract
-- reason + expiry are surfaced on the board; expired pots are refunded to their funders.
CREATE TABLE IF NOT EXISTS bounties (
  target_character TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'kill',
  amount NUMERIC NOT NULL,
  posted_by TEXT NOT NULL,                       -- character id of the FIRST poster (display only)
  anon BOOLEAN NOT NULL DEFAULT false,           -- hide the poster on the board
  reason TEXT,
  -- M7 Phase 2 directed contract: a named hitman has an EXCLUSIVE window (until opens_at) to
  -- fulfil it; after that it auto-escalates to open (anyone). NULL hitman = open from the start.
  hitman TEXT,
  opens_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  posted_by_gang TEXT,                           -- M7 Phase 4: set when the pot was OPENED by a family contract (board shows the family)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (target_character, kind)
);
-- M7 Phase 4: a family contract's share rides the same table with contributor = the GANG id and
-- funder_gang = true — refunds go to the treasury, and NO member of the funding family collects.
CREATE TABLE IF NOT EXISTS bounty_contributors (
  target_character TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'kill',
  contributor TEXT NOT NULL,                     -- funder's character id (or gang id when funder_gang)
  amount NUMERIC NOT NULL DEFAULT 0,             -- their tracked share of the pot (for refunds)
  funder_gang BOOLEAN NOT NULL DEFAULT false,    -- true = contributor is a gang id; refund → treasury
  PRIMARY KEY (target_character, kind, contributor)
);
-- Re-snapshotted on every top-up, so a member who joins before the NEXT tranche is covered too.
-- Torn down wherever the pot is (claim, cancel, refund/expiry sweep, the target's estate).
CREATE TABLE IF NOT EXISTS bounty_gang_roster (
  target_character TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'kill',
  gang_id TEXT NOT NULL,
  character_id TEXT NOT NULL,                    -- a made man of the funding family at funding time
  PRIMARY KEY (target_character, kind, character_id)
);

-- M7 Phase 2 — one row per confirmed gameplay kill. Drives repeat-bloodline rep diminishing
-- (killer_account × victim_account) and the kill feed. victim_account = the bloodline (heirs
-- keep the account); rep is what the killer earned (0 for rookie targets / agents).
CREATE TABLE IF NOT EXISTS kill_log (
  id TEXT PRIMARY KEY,
  killer_account TEXT NOT NULL,
  victim_account TEXT NOT NULL,
  victim_name TEXT NOT NULL,
  rep INT NOT NULL DEFAULT 0,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_kill_log_bloodline ON kill_log (killer_account, victim_account);

CREATE TABLE IF NOT EXISTS searches (
  hunter TEXT PRIMARY KEY,                       -- one active contract each (§5.2)
  target TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- hunting the watcher. Reads filter expires_at + join to `alive`, so a dead party's wire goes silent;
-- the worker sweeps expired rows. Pure intel — no §10.4 currency beyond the intel:* $OMR burn.
CREATE TABLE IF NOT EXISTS wiretaps (
  watcher_character TEXT NOT NULL,
  target_character TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- step four THE WATCHDOG: once-per-tap push-alert flags (a SUBSCRIBED watcher is pushed when the
  -- tapped mark crosses into a noteworthy state) — reset on a tap place/refresh (a fresh surveillance)
  alerted_hunt BOOLEAN NOT NULL DEFAULT false,
  alerted_wanted BOOLEAN NOT NULL DEFAULT false,
  alerted_indicted BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (watcher_character, target_character)
);

CREATE INDEX IF NOT EXISTS ix_wiretaps_target ON wiretaps (target_character);

-- THE WIRE step three: a standing HUMAN source on a rival — a recurring $OMR retainer that reads deeper
-- than a wiretap AND sees through DISINFORMATION (a mole can't be fed lies like a bug). (Disinformation
-- itself is a per-character window on characters.disinfo_until.)
CREATE TABLE IF NOT EXISTS wire_informants (
  watcher_character TEXT NOT NULL,
  target_character TEXT NOT NULL,
  paid_until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (watcher_character, target_character)
);

CREATE INDEX IF NOT EXISTS ix_wire_informants_target ON wire_informants (target_character);
-- watchSlots). Persists across a tap's lapse (a tap row is deleted on expiry; this survives so the worker
-- re-places it). Gated on an active subscription; dies with either party (the runEstate wipe).
CREATE TABLE IF NOT EXISTS wire_watches (
  watcher_character TEXT NOT NULL,
  target_character TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (watcher_character, target_character)
);

CREATE INDEX IF NOT EXISTS ix_wire_watches_target ON wire_watches (target_character);
-- BURNS the paid $OMR (a deflationary sink, vanity:landmark), a bigger flex takes the plaque over. The
-- name borne is the ACCOUNT's dynasty name (or the living street) — account-level, so it survives death.
CREATE TABLE IF NOT EXISTS landmarks (
  district_id TEXT PRIMARY KEY,
  holder_account TEXT NOT NULL,
  holder_name TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  dedicated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Escrowed Exchange order book (§5.4): cb | ammo | item; product is rejected.
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,
  seller_character TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  qty INT NOT NULL,
  unit_price NUMERIC NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  type TEXT NOT NULL,                            -- attack|attempt|whacked|busted|witness|sale|estate|war
  payload TEXT NOT NULL DEFAULT '{}',
  delivered BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- WEB PUSH (learn while away) — the worker pushes URGENT undelivered notifications to a player's phone.
-- `pushed` is a new column on the EXISTING notifications table → ALTER ... ADD COLUMN IF NOT EXISTS (the
-- outage lesson: a CREATE TABLE IF NOT EXISTS never adds a column to a live table).
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS pushed BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS ix_notifications_created_at ON notifications (created_at);

-- a player's browser push subscriptions (account-level, one per browser/device). A brand-new table, so
-- CREATE TABLE IF NOT EXISTS is safe on a live DB. Endpoint is the unique key (the browser's push URL).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_push_subs_account ON push_subscriptions (account_id);

-- opt-in personal alert channels (Discord webhook or Telegram bot/chat) for absent players
CREATE TABLE IF NOT EXISTS alert_channels (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  target TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, kind)
);

CREATE INDEX IF NOT EXISTS ix_alert_channels_account ON alert_channels (account_id);

-- single-use 15-min email magic-link / 6-digit cross-device login & guest upgrade codes
CREATE TABLE IF NOT EXISTS email_auth_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  purpose TEXT NOT NULL,
  account_id TEXT,
  invite_code TEXT,
  attempts INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_auth_codes_email ON email_auth_codes (email, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_auth_codes_expires_at ON email_auth_codes (expires_at);

-- ── M4 the Kitchen (spec §3.2, §7.10) ──
CREATE TABLE IF NOT EXISTS makings (
  character_id TEXT NOT NULL,
  drug_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, drug_id)
);

-- quality is the weighted average across merged batches
CREATE TABLE IF NOT EXISTS stash (
  character_id TEXT NOT NULL,
  drug_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  quality NUMERIC NOT NULL DEFAULT 1,
  PRIMARY KEY (character_id, drug_id)
);

-- one batch at a time per character
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL UNIQUE,
  drug_id TEXT NOT NULL,
  qty INT NOT NULL,
  done_at TIMESTAMPTZ NOT NULL
);

-- ── M4 growth (spec §3.2/§3.3, §7.13, §12, §10.3) ──
CREATE TABLE IF NOT EXISTS missions_done (
  character_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  PRIMARY KEY (character_id, mission_id)
);

-- The $OMR half of a mission reward pays ONCE PER ACCOUNT, not per character —
-- $OMR survives death, so a per-character check would re-mint it on every heir
-- (audit: mission $OMR is minted directly, not drawn from the fund).
CREATE TABLE IF NOT EXISTS mission_omr_claimed (
  account_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  PRIMARY KEY (account_id, mission_id)
);

CREATE TABLE IF NOT EXISTS daily_progress (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  counters TEXT NOT NULL DEFAULT '{}',
  claimed TEXT NOT NULL DEFAULT '[]',
  board TEXT,
  PRIMARY KEY (character_id, day)
);
ALTER TABLE daily_progress ADD COLUMN IF NOT EXISTS board TEXT;

-- Cash/token daily rewards survive a character only as ledgered value, so their replay latch must
-- survive too. `scope` separates boards and `claim_id` preserves each board's existing semantics.
CREATE TABLE IF NOT EXISTS account_daily_claims (
  account_id TEXT NOT NULL,
  day INT NOT NULL,
  scope TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  slot INT,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, day, scope, claim_id)
);

CREATE INDEX IF NOT EXISTS ix_account_daily_claims_day ON account_daily_claims(day);

CREATE UNIQUE INDEX IF NOT EXISTS ux_account_daily_claim_slot
  ON account_daily_claims(account_id, day, scope, slot);

CREATE TABLE IF NOT EXISTS economy_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS referrals (
  recruit_account TEXT PRIMARY KEY,
  recruiter_account TEXT NOT NULL,
  qualified_at TIMESTAMPTZ
);

-- Agent recruiters use a separate, explicitly reserved cash profile. No row means no recruiter
-- cash authority. `reserved` is the authorized liability ceiling for this campaign/epoch, while
-- `paid` and the per-milestone counters are transactionally advanced with each unique claim.
CREATE TABLE IF NOT EXISTS agent_acquisition_budgets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  epoch_key TEXT NOT NULL,
  liability_cap NUMERIC NOT NULL,
  reserved NUMERIC NOT NULL,
  paid NUMERIC NOT NULL DEFAULT 0,
  qualified_cash NUMERIC NOT NULL,
  retained_cash NUMERIC NOT NULL DEFAULT 0,
  max_recruits INT NOT NULL,
  qualified_claims_paid INT NOT NULL DEFAULT 0,
  retained_claims_paid INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_agent_acquisition_budget_epoch
  ON agent_acquisition_budgets (campaign_id, epoch_key);

CREATE UNIQUE INDEX IF NOT EXISTS ux_agent_acquisition_budget_one_active
  ON agent_acquisition_budgets (campaign_id) WHERE active;

CREATE INDEX IF NOT EXISTS ix_agent_acquisition_budget_active
  ON agent_acquisition_budgets (campaign_id, active, expires_at);

-- One causal row per directly attributed recruit/milestone. A held claim records a qualified
-- outcome that paid no agent cash (for example budget exhaustion or a review hold) without allowing
-- the action retry to manufacture a second claim.
CREATE TABLE IF NOT EXISTS agent_referral_claims (
  recruit_account TEXT NOT NULL,
  milestone TEXT NOT NULL,
  recruiter_account TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  budget_id TEXT,
  qualifier_version TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  hold_reason TEXT,
  earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ,
  PRIMARY KEY (recruit_account, milestone)
);

CREATE INDEX IF NOT EXISTS ix_agent_referral_claims_recruiter
  ON agent_referral_claims (recruiter_account, state, earned_at);
ALTER TABLE agent_referral_claims ADD COLUMN IF NOT EXISTS recruit_agent_at_claim BOOLEAN NOT NULL DEFAULT false;

-- daily "Spread the Word" social tasks: one claim per (account, day, task). Day-partitioned +
-- self-cleaning conceptually; petty cash faucet to grow organic word-of-mouth + referral volume.
CREATE TABLE IF NOT EXISTS social_claims (
  account_id TEXT NOT NULL,
  day INT NOT NULL,
  task_id TEXT NOT NULL,
  -- THE 4-HOUR STAND (founder-directed anti-abuse): a share is REGISTERED first (paid=false,
  -- posted_at stamped, proof stored), and pays only when claimed again after SOCIAL_MATURE_MS
  -- (4h) — in live verify mode the stored proof is re-checked against X (post deleted → no pay).
  -- A registration unclaimed for 48h lapses (the pending window in growth.js).
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid BOOLEAN NOT NULL DEFAULT false,
  proof TEXT,
  -- Rolling-upgrade bridge. Existing rows and inserts from a predecessor process inherit TRUE;
  -- current registrations explicitly write FALSE. A durable cutover marker globally sunsets the
  -- permissive verifier after 48h; the ordinary row TTL independently bounds each pending claim.
  legacy_proof_bridge BOOLEAN NOT NULL DEFAULT true,
  -- Server-generated share text/link frozen at registration. A rename/death during the four-hour
  -- stand cannot invalidate honest work, and payout never has to trust a client-supplied campaign.
  -- NULL is reserved for predecessor registrations and uses the bounded compatibility validator.
  proof_contract TEXT,
  PRIMARY KEY (account_id, day, task_id)
);
ALTER TABLE social_claims ADD COLUMN IF NOT EXISTS legacy_proof_bridge BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE social_claims ADD COLUMN IF NOT EXISTS proof_contract TEXT;

-- Receipt-aware housekeeping reads paid seven-day and pending 48-hour tails in bounded pages. Lead
-- with state/time so each page stays proportional to its limit as the player population grows.
CREATE INDEX IF NOT EXISTS ix_social_claims_sweep
  ON social_claims (paid, posted_at, account_id, day, task_id);

CREATE TABLE IF NOT EXISTS telemetry (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  account_id TEXT,
  event TEXT NOT NULL,
  props TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS bans (
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  by_mod TEXT,
  until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── M5 alpha hardening (spec §5, §10.2) ──
CREATE TABLE IF NOT EXISTS idempotency (
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  status INT NOT NULL,        -- 0 = reserved/in-flight; else the stored HTTP status
  body_hash TEXT NOT NULL,    -- binds the key to one request body (audit: reject key reuse w/ different body)
  response TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, key)
);

CREATE TABLE IF NOT EXISTS invite_codes (
  code TEXT PRIMARY KEY,
  uses_left INT NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_invite_codes_creator ON invite_codes (created_by);
-- either SIGNS an EIP-712 voucher (if the funded reserve covers it) or QUEUES (full
-- reserve: the chain never owes more than the Safe has funded into VoucherClaim).
CREATE TABLE IF NOT EXISTS vouchers (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,                          -- 'omr' | 'gear' | 'car' | 'boat' | 'deed'
  amount NUMERIC NOT NULL DEFAULT 0,           -- whole $OMR for omr; 1 for an NFT (gear/car/boat/deed)
  gear_id TEXT,                                -- gear class id (gear kind)
  nonce BIGINT NOT NULL UNIQUE,                -- server-unique uint256 nonce (replay guard)
  to_address TEXT NOT NULL,                    -- recipient EVM address
  deadline BIGINT NOT NULL,                    -- unix seconds (server signs short, < MAX_VOUCHER_TTL)
  status TEXT NOT NULL DEFAULT 'queued',       -- queued | signed | claimed
  signed_payload TEXT,                         -- JSON {voucher, signature}
  claimed_onchain BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Reserve accounting + nonce counter. funded_omr mirrors the OMR the Safe has funded
-- into the VoucherClaim tranche on-chain; the backend never signs beyond it.
CREATE TABLE IF NOT EXISTS chain_reserve (
  id INT PRIMARY KEY,
  funded_omr NUMERIC NOT NULL DEFAULT 0,
  next_nonce BIGINT NOT NULL DEFAULT 1,
  last_funded_at TIMESTAMPTZ
);

INSERT INTO chain_reserve (id, funded_omr) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM chain_reserve);

-- Sign-in-with-Ethereum challenges (wallet link, §4 EVM — replaces the deferred DAS check).
CREATE TABLE IF NOT EXISTS wallet_challenges (
  account_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- from an unlinked wallet lands with account_id NULL and is reconciled when its wallet links.
-- The ETH itself never touches this DB — the contract forwarded it to the dev wallet.
CREATE TABLE IF NOT EXISTS fee_payments (
  nonce BIGINT PRIMARY KEY,
  kind TEXT NOT NULL,                 -- 'mint' | 'respawn' | 'reroll'
  mint_dev_only BOOLEAN NOT NULL DEFAULT false, -- new mint allocation; legacy rows keep their historical split
  payer_address TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  tx_hash TEXT,
  account_id TEXT,
  credited BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_fee_payments_payer ON fee_payments (payer_address) WHERE NOT credited;

CREATE INDEX IF NOT EXISTS ix_fee_payments_portrait ON fee_payments (account_id)
  WHERE kind='mint' AND credited=true AND tx_hash IS NOT NULL;
-- wallet is linked the entitlement is granted now; else the row waits (account_id NULL) until
-- reconcileStore runs at link. §10.4-neutral — the grant is an entitlement/access/status, never currency.
CREATE TABLE IF NOT EXISTS store_payments (
  nonce BIGINT PRIMARY KEY,
  sku TEXT NOT NULL,                  -- a STORE.PACKAGES id
  payer_address TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  tx_hash TEXT,
  revenue_split JSONB,                -- exact decimal ETH legs and receipt route; null for historical rows and comps
  account_id TEXT,
  granted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE store_payments ADD COLUMN IF NOT EXISTS revenue_split JSONB;

CREATE INDEX IF NOT EXISTS ix_store_payments_payer ON store_payments (payer_address) WHERE NOT granted;

-- A log of every entitlement the Store granted (history + the ops feed). Not a §10.4 ledger — no
-- currency moves; the durable state is on account_persistent (pass_until/patron/mint_credits/…).
CREATE TABLE IF NOT EXISTS store_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  ref BIGINT,                         -- the store_payments nonce (comps use a synthetic nonce)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_store_grants_account ON store_grants (account_id);

-- step-three cosmetics: account-level ownership of a cosmetic decor STYLE (a Store entitlement, the
-- patron-badge precedent — SURVIVES DEATH). Display-only; applied to the owner's club (speakeasies.decor_style).
CREATE TABLE IF NOT EXISTS store_cosmetics (
  account_id TEXT NOT NULL,
  style TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, style)
);
-- the accounting seat R2's buy-bot will draw on — the vig_revenue twin on the RWA side. Out-of-band
-- real value (like vig_revenue): zero §10.4 rows. Idempotent on (source, ref).
CREATE TABLE IF NOT EXISTS rwa_revenue (
  source TEXT NOT NULL,               -- 'store'
  ref TEXT NOT NULL,                  -- the Store payment nonce
  rwa_eth NUMERIC NOT NULL,           -- the rwa share (gross × RWA_BPS)
  spent_eth NUMERIC NOT NULL DEFAULT 0, -- R2 (dormant): always 0 until the buy-bot ships
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref)
);

-- §11 watcher cursor: last on-chain block fully processed per event stream ('fees','claimed').
-- Lets the worker resume after downtime (getLogs backfill from here) instead of losing events
-- that fired while it was down, and stay `confirmations` behind head so a reorg can't be acted on.
CREATE TABLE IF NOT EXISTS chain_cursor (
  stream TEXT PRIMARY KEY,
  last_block BIGINT NOT NULL DEFAULT 0
);
-- the same due window collide on this PK instead of sending two transactions. `raw_tx` is persisted
-- BEFORE broadcast; it contains no secret and can be safely rebroadcast after a process crash.
CREATE TABLE IF NOT EXISTS v4_oracle_keeper_attempts (
  oracle_address      TEXT NOT NULL,
  baseline_timestamp  BIGINT NOT NULL,
  status              TEXT NOT NULL,
  tx_hash             TEXT,
  raw_tx              TEXT,
  nonce               BIGINT,
  claimed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at             TIMESTAMPTZ,
  confirmed_at        TIMESTAMPTZ,
  last_error          TEXT,
  PRIMARY KEY (oracle_address, baseline_timestamp),
  CONSTRAINT v4_oracle_keeper_status CHECK (
    status IN ('claimed','prepared','submitted','confirmed','reverted','failed','superseded','replaced')
  )
);
-- chain-event audit record that persists past that character's death (the chat_messages 'log'
-- precedent — test/migrate.js classifies it). Chain-dormant with the rest of the on-chain items rail.
CREATE TABLE IF NOT EXISTS nft_reimports (
  id TEXT PRIMARY KEY,                              -- txHash:logIndex (idempotency)
  wallet_address TEXT NOT NULL,                     -- the burner (Redeemed.from), checksummed
  token_id TEXT NOT NULL,                           -- the burned tokenId (string — > 2^53 safe)
  amount INT NOT NULL,
  kind TEXT NOT NULL,                               -- 'car' | 'boat' | 'gear' (gear joined §7 2026-08-21; rarity '' for gear)
  catalog_id TEXT NOT NULL,                         -- decoded model_id / boat kind
  rarity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',           -- 'pending' | 'applied'
  applied_character TEXT,                           -- the living character the row(s) were created on
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_nft_reimports_status ON nft_reimports (status);
-- family's treasury (lazy, collected on demand), and on a district seizure it TRANSFERS to the
-- victor. `minted_onchain` is the dormant Phase-3 chain layer (tradeable NFT — deferred).
CREATE TABLE IF NOT EXISTS territory_rackets (
  district_id TEXT PRIMARY KEY,
  owner_gang TEXT NOT NULL,
  tier INT NOT NULL DEFAULT 1,
  last_income_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  upkeep_at TIMESTAMPTZ NOT NULL DEFAULT now(),      -- recurring sinks: the operation's pad accrues off this clock (treasury pays); reset on pay/upgrade/seizure
  kind TEXT NOT NULL DEFAULT 'numbers',              -- (step three) the operation's BUSINESS: numbers (safe) / protection (med) / smuggling (hot) — income tilt + Bureau-crackdown risk
  scrutiny NUMERIC NOT NULL DEFAULT 0,               -- (step three) Bureau attention: grows from operating a hot type, decays; a crackdown seizes pending + fines the treasury
  scrutiny_at TIMESTAMPTZ NOT NULL DEFAULT now(),    -- the scrutiny clock (reset on a raid + on seizure — a seized op isn't born hot)
  fortitude INT NOT NULL DEFAULT 0,                  -- (step four) defense level — bought from the treasury; each level lowers a RIVAL raid's success (not the signed Bureau math)
  raid_cd_until TIMESTAMPTZ,                         -- (step four) per-racket cooldown after a rival raid attempt (win or lose) — protects the owner from being ground down
  specialist TEXT,                                   -- (step five) a family made-man assigned to run this operation: passive fortitude + scrutiny resistance (a status role, no §10.4)
  spec_power INT NOT NULL DEFAULT 0,                 -- snapshot of the specialist's effStat at assign (the fortitude-bonus basis; re-assign to refresh)
  op_at TIMESTAMPTZ,                                 -- (step five) last special-operation timestamp (the per-racket op cooldown)
  op_ghost_until TIMESTAMPTZ,                        -- (step five) smuggling "Ghost the Route" — the scrutiny-accrual-suppressed window
  established_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  minted_onchain BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS ix_territory_owner ON territory_rackets (owner_gang);
-- front; one front per (character, kind). Income → pocket cash (business:income); buy/upgrade are
-- cash sinks (business:buy / business:upgrade). Laundering rides the existing swap:buy ledger.
CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  tier INT NOT NULL DEFAULT 1,
  last_collect_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  launder_used NUMERIC NOT NULL DEFAULT 0,
  launder_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- step two (risk layer): laundering draws Bureau SCRUTINY (decays hourly off scrutiny_at);
  -- past the threshold a lazy raid roll can seize pending income + levy a fine. shakedown_at
  -- is the per-venue cooldown on rival extortion attempts.
  scrutiny NUMERIC NOT NULL DEFAULT 0,
  scrutiny_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  shakedown_at TIMESTAMPTZ,
  inside_at TIMESTAMPTZ,                            -- Heist step 2: per-venue INSIDE JOB cooldown (stamped win or lose)
  rake_cursor NUMERIC NOT NULL DEFAULT 0,           -- Den step 2: den volume already rakeback-claimed (casino kind only)
  rake_index_cursor TEXT,                          -- exact rational claimed rakeback index; NULL identifies legacy volume cursors
  upkeep_at TIMESTAMPTZ NOT NULL DEFAULT now(),     -- recurring sinks ("the pad"): upkeep accrues off this clock; pay resets it, upgrade squares it
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (character_id, kind)
);
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS rake_index_cursor TEXT;

CREATE INDEX IF NOT EXISTS ix_businesses_character ON businesses (character_id);
-- rounds + bottles and floored by the decor tier; it ranks the nightlife. Dies with the proprietor's
-- street (the business precedent). §10.4: all cash flows carry a character_id (speakeasy: vocabulary).
CREATE TABLE IF NOT EXISTS speakeasies (
  district_id TEXT PRIMARY KEY,
  owner_character TEXT NOT NULL,
  name TEXT,
  tier INT NOT NULL DEFAULT 0,                      -- decor tier (0 = The Backroom, as opened)
  prestige NUMERIC NOT NULL DEFAULT 0,             -- bumped by rounds/bottles, floored by tier — the nightlife rank
  income_at TIMESTAMPTZ NOT NULL DEFAULT now(),    -- base bar-take accrual clock (lazy, capped)
  -- step two — the Prohibition RAID (the business-raid pattern): NOTORIETY accrues from the club's illicit
  -- activity (the back-room table + patronage), decays hourly; past the threshold the owner's collect rolls
  -- a lazy raid that seizes pending income + fines the owner + SHUTTERS the club (shut_until).
  notoriety NUMERIC NOT NULL DEFAULT 0,
  notoriety_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  shut_until TIMESTAMPTZ,
  -- step three — the P2P BUYOUT: the owner lists a sale price (a consensual transfer, districts clear
  -- without a death); a buyer completes it via a taxed cash transfer (the round pattern). null = not for sale.
  sale_price NUMERIC,
  -- step three — the ETH COSMETIC DECOR tier: a display-only club skin (Store entitlement, account-level
  -- unlock in store_cosmetics, applied here). null = the stock look. Pure display — zero gameplay effect.
  decor_style TEXT,
  -- step four — the STANDOVER (a hostile forced-sale, an instant muscle contest): a per-club cooldown after
  -- any standover attempt (win or lose) so a club can't be leaned on back-to-back. null = fair game.
  standover_cd_until TIMESTAMPTZ,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_speakeasies_owner ON speakeasies (owner_character);

-- the guest list: who frequents each club, what they've spent, whether they're a REGULAR (status).
CREATE TABLE IF NOT EXISTS speakeasy_patrons (
  district_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  visits INT NOT NULL DEFAULT 0,
  spent_cash NUMERIC NOT NULL DEFAULT 0,
  spent_omr NUMERIC NOT NULL DEFAULT 0,
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),       -- per-(patron,club) round cooldown
  -- step two anti-grief (audit HIGH-1): a per-(patron,club) daily notoriety BUDGET (token bucket) caps how
  -- much heat ONE patron can add to a club below the raid threshold — so no single account can force a raid;
  -- a hot club needs genuine distinct traffic (a busy den). Legit play is uncapped; only the heat it adds is.
  noto_used NUMERIC NOT NULL DEFAULT 0,
  noto_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (district_id, character_id)
);

CREATE INDEX IF NOT EXISTS ix_speakeasy_patrons_char ON speakeasy_patrons (character_id);
-- THE FIGHT CIRCUIT (step two: THE STABLE) — a manager runs MANY fighters (BOXING.STABLE_MAX), so
-- the PK is a per-fighter id and character_id is the (non-unique) manager.
CREATE TABLE IF NOT EXISTS fighters (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,        -- the manager (a stable = many fighters per manager)
  name TEXT NOT NULL,
  power INT NOT NULL,
  chin INT NOT NULL,
  speed INT NOT NULL,
  wins INT NOT NULL DEFAULT 0,
  losses INT NOT NULL DEFAULT 0,
  injured_until TIMESTAMPTZ,        -- a lost bout lays the fighter up (no spam)
  bout_limit NUMERIC,               -- the stake this fighter will take (null = not taking bouts)
  exhib_at TIMESTAMPTZ,             -- per-fighter cooldown on NPC exhibition bouts
  booked_until TIMESTAMPTZ,         -- (step three) locked into a scheduled MAIN EVENT until it resolves
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_fighters_char ON fighters (character_id);

CREATE INDEX IF NOT EXISTS ix_fighters_wins ON fighters (wins DESC);

-- THE STABLE: player-owned racing animals (dogs & horses) — the boxing-stable pattern under The Track's
-- betting card. Own many per owner; each has speed/stamina/heart, a record, an injury clock, a consent
-- listing (race_limit) + a per-racer circuit cooldown. Racers DIE WITH THE STREET (the fighters precedent).
CREATE TABLE IF NOT EXISTS racers (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,        -- the owner (a stable = many racers per owner)
  kind TEXT NOT NULL,               -- 'dog' (greyhound) | 'horse' (racehorse)
  name TEXT NOT NULL,
  speed INT NOT NULL,
  stamina INT NOT NULL,
  heart INT NOT NULL,
  wins INT NOT NULL DEFAULT 0,
  losses INT NOT NULL DEFAULT 0,
  injured_until TIMESTAMPTZ,        -- a lost race lays the animal up (no spam)
  race_limit NUMERIC,               -- the wager this racer will take in a PvP match race (null = not listed)
  circuit_at TIMESTAMPTZ,           -- per-racer cooldown on the PvE circuit
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_racers_char ON racers (character_id);

CREATE INDEX IF NOT EXISTS ix_racers_wins ON racers (wins DESC);
-- OPEN stakes at a time (stakes_state.current); a new one materializes on the next entry after the last
-- settles. §10.4: a `stakes escrow` check (pool == Σ buyin − win − refund − take − death).
CREATE TABLE IF NOT EXISTS stakes_races (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',    -- open → resolved | refunded
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolves_at TIMESTAMPTZ NOT NULL,       -- registration closes here; the worker settles after
  pool INT NOT NULL DEFAULT 0             -- Σ escrowed buy-ins
);

CREATE TABLE IF NOT EXISTS stakes_entries (
  race_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  buyin INT NOT NULL,
  racer_name TEXT NOT NULL,               -- the entered racer's name (for display; the racer isn't escrowed)
  kind TEXT NOT NULL,
  form INT NOT NULL,                      -- the racer's form snapshotted at entry (the race is form + rand(VARIANCE))
  place INT,                             -- final placing, filled at settle
  PRIMARY KEY (race_id, character_id)
);

CREATE TABLE IF NOT EXISTS stakes_state ( id INT PRIMARY KEY, current TEXT );

INSERT INTO stakes_state (id, current) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM stakes_state);

-- the world TITLE BELT (step two): one champion, taken by beating the holder in a PvP bout. Pure status.
CREATE TABLE IF NOT EXISTS boxing_title (
  id INT PRIMARY KEY,
  holder_fighter TEXT, holder_char TEXT, holder_name TEXT, since TIMESTAMPTZ,
  defenses INT NOT NULL DEFAULT 0,   -- (step four) the reign: successful title defenses since winning it
  last_defense TIMESTAMPTZ,          -- (step four) the mandatory-defense clock — an inactive champ is stripped
  -- (step five) THE CALLOUT — the #1 contender forces a mandatory title challenge; the champ accepts
  -- (books a title main event) or DUCKS it past the deadline and forfeits the belt to the challenger.
  callout_fighter TEXT, callout_char TEXT, callout_deadline TIMESTAMPTZ
);

INSERT INTO boxing_title (id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM boxing_title);

-- THE MAIN EVENT (step three): a SCHEDULED prestige bout the crowd bets on. No principal cash wager —
-- the fighters fight for the belt/legend/record; the money is the SPECTATOR pot (a CASH parimutuel).
-- The worker resolves it at window close (the auction-settle model — single-writer, no player lock races).
CREATE TABLE IF NOT EXISTS boxing_bouts (
  id TEXT PRIMARY KEY,
  a_char TEXT NOT NULL, a_fighter TEXT NOT NULL, a_name TEXT NOT NULL,
  b_char TEXT NOT NULL, b_fighter TEXT NOT NULL, b_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked',   -- booked → resolved / cancelled
  winner_fighter TEXT,                     -- set at resolution
  a_form INT, b_form INT,                  -- (R34) form SNAPSHOTTED at booking — resolve reads these, NOT live
                                           -- stats, so a manager can't train up in the betting-close→worker-settle
                                           -- gap and rig the parimutuel (the Grand-Prix/stakes/futurity precedent).
  opens_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolves_at TIMESTAMPTZ NOT NULL,        -- betting closes + the worker resolves after this
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_boxing_bouts_status ON boxing_bouts (status);

-- one CASH bet per (bout, bettor) on one of the two fighters — escrowed into the pot (boxing:bet).
CREATE TABLE IF NOT EXISTS boxing_bets (
  bout_id TEXT NOT NULL,
  bettor_char TEXT NOT NULL,
  fighter TEXT NOT NULL,          -- which fighter they backed
  amount NUMERIC NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bout_id, bettor_char)
);

CREATE INDEX IF NOT EXISTS ix_boxing_bets_bout ON boxing_bets (bout_id);
-- claimed. CASH ONLY (stake ledgered casino:bet:numbers, a win casino:win:numbers) — the Den
-- never touches $OMR by design (see omerta-gambling-den-design.md §1).
CREATE TABLE IF NOT EXISTS numbers_tickets (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  pick INT NOT NULL,
  stake INT NOT NULL,
  PRIMARY KEY (character_id, day)
);

-- Den step two: the weekly FIGHT book (one bet per street per week; resolves lazily at week end
-- against the seed draw — unless the family holding neon FIXED it) and the fix record itself.
CREATE TABLE IF NOT EXISTS fight_bets (
  character_id TEXT NOT NULL,
  week INT NOT NULL,
  side TEXT NOT NULL,               -- 'a' (the favorite) | 'b' (the dog)
  stake INT NOT NULL,
  PRIMARY KEY (character_id, week)
);

CREATE TABLE IF NOT EXISTS fight_fixes (
  week INT PRIMARY KEY,
  gang_id TEXT NOT NULL,
  winner TEXT NOT NULL
);

-- THE TRACK: a daily race card (greyhounds + horses). One WIN bet per race per street per day,
-- resolved lazily the next day against the seed-drawn winner (the numbers/fight pattern). CASH only.
CREATE TABLE IF NOT EXISTS track_bets (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  race TEXT NOT NULL,               -- 'dogs' (greyhounds) | 'horses'
  runner INT NOT NULL,              -- the field index they backed
  stake INT NOT NULL,
  odds NUMERIC,                     -- (step three) the fixed odds LOCKED at bet time (a bookmaker's board); null = pre-step-three, falls back to the field odds
  bet_racer_id TEXT,                -- (audit HIGH) the identity of the runner backed: a player racerId, or NULL for an NPC. If a strong racer is ENTERED at the post AFTER the bet, the NPC you backed is SCRATCHED → the bet refunds (not paid the stale longshot price)
  PRIMARY KEY (character_id, day, race)
);
-- sell it after); the merged field (NPC + player entries) is what the town bets on. The worker banks the
-- racer's win the next day (status only). One entry per character per race per day.
CREATE TABLE IF NOT EXISTS track_entries (
  day INT NOT NULL,
  race TEXT NOT NULL,               -- 'dogs' | 'horses'
  post INT NOT NULL,                -- the field index (0-based) this racer occupies
  character_id TEXT NOT NULL,       -- the owner (for the legend + notify)
  racer_id TEXT NOT NULL,           -- the entered racer (may be gone by settle — bred/sold/dead; the snapshot stands)
  racer_name TEXT NOT NULL,
  form INT NOT NULL,                -- the racer's form snapshotted at entry (drives its win weight)
  settled BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (day, race, character_id)
);

CREATE INDEX IF NOT EXISTS ix_track_entries_open ON track_entries (day, race);
-- EXCLUDED from the estate wipe (a dead nominator's runner is scratched-refunded at resolve; a dead
-- bettor's escrow burns).
CREATE TABLE IF NOT EXISTS futurities (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',   -- open | resolved | scrapped
  resolves_at TIMESTAMPTZ NOT NULL,
  pool NUMERIC DEFAULT 0,                 -- the parimutuel BET escrow (nomination fees are NOT here — they burn to buyback)
  winner_racer TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS futurity_runners (
  futurity_id TEXT NOT NULL,
  racer_id TEXT NOT NULL,
  character_id TEXT NOT NULL,             -- the owner (for the purse + legend + notify)
  racer_name TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- 'dog' | 'horse'
  form INT NOT NULL,                      -- snapshotted at nomination (drives its finishing chance)
  place INT,
  PRIMARY KEY (futurity_id, character_id) -- one nomination per owner per card (no field-stuffing)
);

CREATE INDEX IF NOT EXISTS ix_futurity_runners ON futurity_runners (futurity_id);

CREATE TABLE IF NOT EXISTS futurity_bets (
  futurity_id TEXT NOT NULL,
  bettor_char TEXT NOT NULL,
  racer_id TEXT NOT NULL,                 -- the runner backed
  amount NUMERIC NOT NULL,
  PRIMARY KEY (futurity_id, bettor_char)  -- one bet per bettor per card
);

CREATE TABLE IF NOT EXISTS futurity_state ( id INT PRIMARY KEY, current TEXT );

INSERT INTO futurity_state (id, current) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM futurity_state);

-- Den step two: lifetime den stake volume (a COUNTER, not a money bucket — no §10.4 impact).
-- Casino-business owners earn rakeback against the volume that flowed since their cursor.
CREATE TABLE IF NOT EXISTS den_volume (
  id INT PRIMARY KEY,
  total NUMERIC NOT NULL DEFAULT 0,
  -- econ pass (audit: mint-on-top): the house's REALIZED edge (Σ PvE stakes − Σ PvE payouts, may run
  -- negative on a bad night) and what has been tipped out of it (street cuts + rakeback). Every
  -- distribution is capped at profit − distributed − open liability, so the den never emits beyond
  -- what the players actually lost. Both mirror the ledger exactly (§10.4 den checks).
  profit NUMERIC NOT NULL DEFAULT 0,
  distributed NUMERIC NOT NULL DEFAULT 0,
  rake_index TEXT NOT NULL DEFAULT '0',            -- exact per-owner cash entitlement, serialized numerator/denominator
  rake_checkpoint_volume NUMERIC,                  -- NULL until legacy claims are snapshotted before an ownership change
  rake_legacy_owners INT NOT NULL DEFAULT 0
);
ALTER TABLE den_volume ADD COLUMN IF NOT EXISTS rake_index TEXT NOT NULL DEFAULT '0';
ALTER TABLE den_volume ADD COLUMN IF NOT EXISTS rake_checkpoint_volume NUMERIC;
ALTER TABLE den_volume ADD COLUMN IF NOT EXISTS rake_legacy_owners INT NOT NULL DEFAULT 0;

INSERT INTO den_volume (id, total) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM den_volume);
-- cuts and rakeback can never tip out money the pot has already claimed.
-- ALTER not inline: den_volume EXISTS on live databases (the 2026-08-06 boot-crash lesson).
ALTER TABLE den_volume ADD COLUMN IF NOT EXISTS jackpot NUMERIC NOT NULL DEFAULT 0;
-- infinite deck (independent, unpredictable — the same server-authoritative RNG as dice) and stored
-- as comma-separated rank ints (1=Ace, 11/12/13=J/Q/K). Dies with the street (runEstate wipe).
CREATE TABLE IF NOT EXISTS blackjack_hands (
  character_id TEXT PRIMARY KEY,
  bet INT NOT NULL,
  dbl BOOLEAN NOT NULL DEFAULT FALSE,   -- doubled down (bet is staked twice, one card, auto-stand)
  player TEXT NOT NULL,                 -- the player's cards, comma-separated rank ints
  dealer TEXT NOT NULL                  -- the dealer's cards (only the up-card is revealed until stand)
);
-- most one OPEN tournament at a time (poker_state.current); a new one materializes on the next entry
-- after the last resolves. §10.4: a new escrow check (pool == Σ buyin − win − take − refund − death).
CREATE TABLE IF NOT EXISTS poker_tournaments (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',    -- open → resolved | refunded
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolves_at TIMESTAMPTZ NOT NULL,       -- registration closes here; the worker settles after
  pool INT NOT NULL DEFAULT 0             -- Σ escrowed buy-ins (a convenience mirror of the entries)
);

CREATE TABLE IF NOT EXISTS poker_entries (
  tournament_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  buyin INT NOT NULL,
  place INT,                             -- final placing, filled at settle
  hand TEXT,                             -- the dealt best-hand name, filled at settle
  PRIMARY KEY (tournament_id, character_id)
);

CREATE TABLE IF NOT EXISTS poker_state ( id INT PRIMARY KEY, current TEXT );

INSERT INTO poker_state (id, current) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM poker_state);
-- buyin − win − refund − take − death). The entrant's car POWER is SNAPSHOTTED at entry (the car isn't
-- escrowed — only the cash buy-in is — so it can be freely used/sold after; you race the form you entered).
CREATE TABLE IF NOT EXISTS grand_prix (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',    -- open → resolved | refunded
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolves_at TIMESTAMPTZ NOT NULL,       -- registration closes here; the worker settles after
  pool INT NOT NULL DEFAULT 0             -- Σ escrowed buy-ins (a convenience mirror of the entries)
);

CREATE TABLE IF NOT EXISTS grand_prix_entries (
  gp_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  buyin INT NOT NULL,
  power INT NOT NULL,                     -- the car's race power snapshotted at entry (the race is power + rand(VARIANCE))
  place INT,                             -- final placing, filled at settle
  PRIMARY KEY (gp_id, character_id)
);

CREATE TABLE IF NOT EXISTS grand_prix_state ( id INT PRIMARY KEY, current TEXT );

INSERT INTO grand_prix_state (id, current) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM grand_prix_state);
-- vendetta per pair (a repeat kill refreshes the clock). Zero money flows — pure status + the
-- directed-floor waiver. Design: omerta-vendetta-design.md.
CREATE TABLE IF NOT EXISTS vendettas (
  avenger_account TEXT NOT NULL,
  target_account TEXT NOT NULL,
  sworn TEXT NOT NULL,                 -- the dead street's name (who this is for)
  kills INT NOT NULL DEFAULT 1,        -- step two: how many times the target's line has bled the avenger's — the ESCALATION counter (deeper feud → longer TTL + a higher tier)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (avenger_account, target_account)
);
CREATE INDEX IF NOT EXISTS ix_vendettas_expires_at ON vendettas (expires_at);

-- step two: THE SIT-DOWN — a consensual peace offer between two bloodlines. The proposer offers; the
-- other bloodline accepts to clear BOTH-direction vendettas (a non-violent exit from a blood feud).
CREATE TABLE IF NOT EXISTS feud_peace_offers (
  from_account TEXT NOT NULL,
  target_account TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_account, target_account)
);
-- killed (a fire on the rat), the case collapses — runEstate subtracts the seed back off every
-- target they named and clears any indictment it caused. Pure status/exposure — no §10.4 currency.
CREATE TABLE IF NOT EXISTS informants (
  id TEXT PRIMARY KEY,
  witness_character TEXT NOT NULL,
  witness_account TEXT NOT NULL,
  target_character TEXT NOT NULL,
  target_account TEXT NOT NULL,
  seed NUMERIC NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- THE PEN — prison contraband: what an inmate is holding (a shiv for the yard). Bought from the
-- corrupt guard (a cash sink); ownership, not a §10.4 currency. Dies with the man (runEstate wipe).
CREATE TABLE IF NOT EXISTS pen_contraband (
  character_id TEXT NOT NULL,
  item TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, item)
);
-- (odds scale with crew size). Win = everyone's sentence clears + everyone WANTED; loss = the whole
-- crew eats the hole + a longer stretch. §10.4-clean (the cutkit is contraband, not currency).
CREATE TABLE IF NOT EXISTS pen_breaks (
  id TEXT PRIMARY KEY,
  leader_character TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planning',   -- planning | done | abandoned
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pen_break_members (
  break_id TEXT NOT NULL,
  character_id TEXT NOT NULL UNIQUE,         -- one active break per inmate (the heist precedent)
  ratted BOOLEAN NOT NULL DEFAULT false,     -- (step five) the silent flag — a snitch tips the guards; never surfaced by name
  PRIMARY KEY (break_id, character_id)
);
-- status='open') reconciles against the loan:* ledger (§10.4). `rate` is the interest fraction; the
-- outstanding debt is principal×(1+rate). Numbers are founder sign-off levers.
CREATE TABLE IF NOT EXISTS loans (
  id TEXT PRIMARY KEY,
  lender_character TEXT NOT NULL,
  borrower_character TEXT,                          -- NULL while open (offered, untaken)
  principal NUMERIC NOT NULL,
  rate NUMERIC NOT NULL,
  hours INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',              -- open | active | repaid | collected | cancelled
  offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  due_at TIMESTAMPTZ,
  offered_to TEXT,                                  -- step 2: directed (trust-line) offer — only this borrower can take (NULL = open board)
  collateral_min NUMERIC NOT NULL DEFAULT 0,        -- step 2: a SECURED offer requires a car worth ≥ this (0 = unsecured)
  collateral_car TEXT,                              -- step 2: the pledged car id once taken (NULL = none); seized to the lender on default
  for_sale NUMERIC                                  -- step 3: the paper market — the current lender's ASK price on this active loan (NULL = not for sale)
);
-- the `loan omr pledge escrow` check). An ALTER, never inline — `loans` is a live table and a
-- CREATE TABLE IF NOT EXISTS is a no-op on one (the 2026-08-06 boot-outage class).
ALTER TABLE loans ADD COLUMN IF NOT EXISTS collateral_omr NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS inherited BOOLEAN NOT NULL DEFAULT false;
-- regenerates lazily toward the fixture max on `strength_at`. A raid loots a bounded slice
-- (world:raid — a ledgered cash faucet capped by the reservoir/regen). Seeded lazily on first touch.
CREATE TABLE IF NOT EXISTS world_npcs (
  npc_id TEXT PRIMARY KEY,
  strength NUMERIC NOT NULL,
  strength_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enraged_until TIMESTAMPTZ,  -- (step two) a routed cartel is on high alert — defends +ENRAGE_DEF for a window
  held_by_gang TEXT,          -- (step three) THE FRONTIER: the family that last ROUTED this outfit controls its turf (toppled on the next rout)
  held_since TIMESTAMPTZ,     -- when the current family took the frontier
  garrison NUMERIC NOT NULL DEFAULT 0, -- (step four) the holding family's defense budget on the outpost — a rival INVADES by outbidding it
  tribute_at TIMESTAMPTZ      -- (step four) last frontier-tribute collection (lazy accrual anchor; the held outfit pays its overlord a bounded, capped tribute)
);
-- undefended outpost is reclaimed by the rebelling outfit). A tiny audit/idempotency ledger, not a money
-- surface. status: 'active' (rising / awaiting the reckoning) → 'resolved'.
CREATE TABLE IF NOT EXISTS world_uprisings (
  day INT PRIMARY KEY,
  npc_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);
-- (world:raid, the SAME bounded faucet as a solo raid, just shared). No stake (the cost is each
-- raider's own energy/ammo/heat at execute); a stale plan is swept, nothing to refund.
CREATE TABLE IF NOT EXISTS world_raids (
  id TEXT PRIMARY KEY,
  npc_id TEXT NOT NULL,
  leader_character TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planning',   -- planning | done | abandoned
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS world_raid_members (
  raid_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  hired BOOLEAN NOT NULL DEFAULT false,   -- THE HIRED GUNS: an NPC resident merc — firepower counts, cut forfeited
  PRIMARY KEY (raid_id, character_id)
);

CREATE INDEX IF NOT EXISTS ix_world_raid_members_char ON world_raid_members (character_id);

-- CREW HEISTS (THE BIG SCORE): the game's first co-op content. One row per job; members join
-- off the open board; the leader executes when full. The stake is sunk at plan (refunded only
-- on pre-execution disband); the take/jail/rat outcomes are ledgered per member (heist:crew*).
CREATE TABLE IF NOT EXISTS crew_heists (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  leader_character TEXT NOT NULL,
  target_business TEXT,                      -- step two: the INSIDE JOB's mark (a player's front)
  status TEXT NOT NULL DEFAULT 'planning',   -- planning | done | abandoned
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS crew_heist_members (
  heist_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'crew',         -- step two: the JOB role (brains/muscle/wheelman/gun) — each claimed once
  ratted BOOLEAN NOT NULL DEFAULT false,     -- the silent flag — never surfaced by name
  PRIMARY KEY (heist_id, character_id),
  UNIQUE (heist_id, role)                    -- defense in depth: a seat can never double even if a future writer skips the heist row lock
);

CREATE INDEX IF NOT EXISTS ix_heist_members_char ON crew_heist_members (character_id);

-- SMUGGLING CONVOYS: bulk goods in transit — visible, ambushable, turf-sheltered. One active
-- convoy per character; the manifest lives in convoy_cargo (goods are ownership, not §10.4
-- currency); the only money flow is the convoy:guards cash sink. Design: omerta-convoys-design.md.
CREATE TABLE IF NOT EXISTS convoys (
  id TEXT PRIMARY KEY,
  owner_character TEXT,                       -- NULL for an NPC convoy (step three — worker-run trucking players can hijack)
  is_npc BOOLEAN NOT NULL DEFAULT false,      -- step three: a worker-spawned NPC convoy (no owner; despawns on arrival)
  owner_gang TEXT,                            -- snapshot at depart (turf defense bonus)
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'loading',     -- loading | transit | done | lost
  guards INT NOT NULL DEFAULT 0,              -- the tier's defense value (fee already sunk)
  ambushed BOOLEAN NOT NULL DEFAULT false,    -- true once any attempt happened
  -- step two: up to MAX_AMBUSHES attempts per convoy (each fight WEARS the guards down for the
  -- next); insured freight stamps the base value LOST to hijacks here and the owner claims the
  -- pool-capped payout lazily at collect (the owner's row is never touched by an ambush).
  ambushes INT NOT NULL DEFAULT 0,
  insured BOOLEAN NOT NULL DEFAULT false,
  insured_loss NUMERIC NOT NULL DEFAULT 0,
  departed_at TIMESTAMPTZ,
  arrives_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_convoys_owner ON convoys (owner_character);

CREATE TABLE IF NOT EXISTS convoy_cargo (
  convoy_id TEXT NOT NULL,
  good_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  PRIMARY KEY (convoy_id, good_id)
);

-- step two: one ambush attempt per CHARACTER per convoy (the convoy-wide cap is convoys.ambushes)
CREATE TABLE IF NOT EXISTS convoy_ambushes (
  convoy_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  PRIMARY KEY (convoy_id, character_id)
);

-- step two: the freight-insurance pool — a zero-sum cash bucket (premiums in `convoy:insure`,
-- payouts out `convoy:payout`, payouts CAPPED at the pool so collusion can only redistribute
-- what shippers paid in — the stake_pool precedent). §10.4 check: pool = premiums − payouts.
CREATE TABLE IF NOT EXISTS convoy_insurance (
  id INT PRIMARY KEY,
  pool NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO convoy_insurance (id, pool) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM convoy_insurance);

-- THE COMMISSION: the top-5 families vote weekly on a city decree (active the FOLLOWING week,
-- tallied lazily). One vote per family per week, changeable; votes are public. No money moves.
CREATE TABLE IF NOT EXISTS commission_votes (
  week INT NOT NULL,
  gang_id TEXT NOT NULL,
  decree TEXT NOT NULL,
  -- step two (audit-hardened): the family's STANDING at cast time (re-casting refreshes it).
  -- The tally ranks the week's frozen ballots by this stamp and derives weights SEATS..1 from
  -- the rank, counting only the top SEATS ballots — so the electorate is bounded at the seat
  -- count and stale "I held the head seat for a minute" ballots rank where they belong.
  standing NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (week, gang_id)
);

-- Commission step two: the head of the table (seat 1's BOSS) may kill the sitting decree once
-- per week. Public record — the veto and who cast it show on the board. No money moves.
CREATE TABLE IF NOT EXISTS commission_vetoes (
  week INT PRIMARY KEY,
  gang_id TEXT NOT NULL,
  decree TEXT NOT NULL
);
-- conservation count; goods deduct from the trunk into the row). Cash escrow = the standing
-- bid, reconciled by the §10.4 `market escrow` check. Design: omerta-market-design.md.
CREATE TABLE IF NOT EXISTS market_listings (
  id TEXT PRIMARY KEY,
  seller_character TEXT NOT NULL,     -- the POSTER (for kind='order' that's the buyer)
  depot_id TEXT,                      -- business-funded procurement custody
  kind TEXT NOT NULL,                 -- 'car' | 'good' | 'order' (step two: standing WTB)
  car_id TEXT,                        -- kind='car'
  good_id TEXT,                       -- kind='good' | 'order'
  qty INT NOT NULL DEFAULT 0,         -- good: units escrowed OUT of the trunk; order: units still WANTED (absolute writes — pg-mem INT quirk)
  filled_qty INT NOT NULL DEFAULT 0,  -- order: units delivered by sellers, sitting in the warehouse until the buyer claims
  district TEXT,                      -- good/order: the dock (buyer/seller must stand there)
  price NUMERIC NOT NULL,             -- goods/orders: unit price; cars: the minimum bid
  buy_now NUMERIC,                    -- cars: optional instant price
  reserve NUMERIC,                    -- cars (step two): hidden reserve — under it the hammer never falls
  bid NUMERIC,                        -- the single standing bid (cars; NULL = open)
  bidder TEXT,                        -- who holds it (their cash is escrowed via market:bid)
  status TEXT NOT NULL DEFAULT 'live',-- live | sold | cancelled | expired
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_market_seller ON market_listings (seller_character);

CREATE INDEX IF NOT EXISTS ix_market_status ON market_listings (status);
-- (no §10.4 surface); earned actor-side at each loop's touchpoints, gift-greasable only below
-- GIFT_CAP. Dies with the street. Design: omerta-underworld-design.md.
CREATE TABLE IF NOT EXISTS npc_standing (
  character_id TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  standing NUMERIC NOT NULL DEFAULT 0,
  touched_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- last business — idle standings cool (lazy decay on read)
  PRIMARY KEY (character_id, npc_id)
);

-- Underworld step two: the daily LEAD — the first business each day with your best fixture
-- pays bonus standing, once. One row per claimed day (old rows are inert; wiped with the street).
-- Step four: `streak` = consecutive claimed days as of this row (yesterday's streak + 1).
CREATE TABLE IF NOT EXISTS npc_leads (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  npc_id TEXT NOT NULL,
  streak INT NOT NULL DEFAULT 1,
  PRIMARY KEY (character_id, day)
);

-- Underworld audit #3: per-fixture per-day accumulated RAW-bump standing gain, for the daily
-- cap (lead/errand bonuses are exempt and not counted here). Old rows are inert; wiped at death.
CREATE TABLE IF NOT EXISTS npc_gain (
  character_id TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  day INT NOT NULL,
  gained INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, npc_id, day)
);

-- Underworld step four: GRUDGES with teeth — a fixture holding one caps your tier with them
-- (no tier-3 service) until squared by penance. Count > 0 = grudged. Dies with the street
-- (the fixtures forgive the dead; the standing loss still echoes via bloodline memory).
CREATE TABLE IF NOT EXISTS npc_grudges (
  character_id TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  count INT NOT NULL DEFAULT 0,
  since TIMESTAMPTZ NOT NULL DEFAULT now(), -- step five: the healing clock — one grudge fades per GRUDGE_DECAY_DAYS; any write restarts it
  PRIMARY KEY (character_id, npc_id)
);

-- Underworld step five: the ERRAND CHAIN — a fixture's storyline: do their drawn daily task
-- on CHAIN_STEPS separate days for a big standing jump. One active chain per street
-- (character PK); starting a new one replaces the old (the half-done job is dropped).
CREATE TABLE IF NOT EXISTS npc_errands (
  character_id TEXT PRIMARY KEY,
  npc_id TEXT NOT NULL,
  step INT NOT NULL DEFAULT 0,
  started_day INT NOT NULL,
  last_day INT
);

-- Underworld step four: the weekly FAVOR — one per street per week, claimed from any
-- un-grudged tier-3 fixture (a resource package, never money).
CREATE TABLE IF NOT EXISTS npc_favors (
  character_id TEXT NOT NULL,
  week INT NOT NULL,
  npc_id TEXT NOT NULL,
  PRIMARY KEY (character_id, week)
);

CREATE TABLE IF NOT EXISTS character_skills (
  character_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  learned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (character_id, skill_id)
);

-- D4: NPC-hit per-TARGET cooldown — one rival can no longer be repeat-reset every 6h by a whale
-- cycling their payer cooldown (each attempt stamps the pair, win or lose).
CREATE TABLE IF NOT EXISTS npc_hits (
  payer TEXT NOT NULL,
  target TEXT NOT NULL,
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (payer, target)
);
-- STATUS in R1: `shares` is a ticker-denominated collectible (not a §10.4 currency), `cost_omr` the
-- lifetime $OMR spent (display cost basis). The only ledgered flow is the 'rwa:invest' $OMR burn.
CREATE TABLE IF NOT EXISTS portfolios (
  account_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  shares NUMERIC NOT NULL DEFAULT 0,
  cost_omr NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, ticker)
);

-- The FAMILY book: the gang's legit holdings — a seize-resistant status flex bought by the boss/
-- underboss from the family $OMR reserve (the seal precedent). Dies with a dissolved family.
CREATE TABLE IF NOT EXISTS gang_portfolios (
  gang_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  shares NUMERIC NOT NULL DEFAULT 0,
  cost_omr NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (gang_id, ticker)
);
-- Portfolio precedent, never in the runEstate wipe). PURE STATUS: tier + comma-joined feature ids +
-- lifetime $OMR sunk (the "estate value"). The only ledgered flow is the 'estate:*' $OMR burn.
CREATE TABLE IF NOT EXISTS estates (
  account_id TEXT PRIMARY KEY,
  name TEXT,
  tier INT NOT NULL DEFAULT 0,
  features TEXT NOT NULL DEFAULT '',        -- comma-joined feature ids (pg-mem-safe; avoid arrays)
  spent_omr NUMERIC NOT NULL DEFAULT 0      -- lifetime $OMR sunk into the estate (a status figure)
);
-- row is ever written, so the §10.4 sweep stays drift-0. CONTROL (rent/turf) is earned in-game
-- (Phase 2); the on-chain tradeable token is Phase 3 (audit + counsel gated). One deed per account.
CREATE TABLE IF NOT EXISTS street_deeds (
  account_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,                     -- lower-cased, for the city-wide uniqueness index
  district TEXT NOT NULL,                    -- the core district the street sits inside
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ix_street_deeds_name ON street_deeds (name_lc);

CREATE INDEX IF NOT EXISTS ix_street_deeds_district ON street_deeds (district);

ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS building_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS ix_street_deeds_building ON street_deeds (building_id);

CREATE TABLE IF NOT EXISTS street_deed_building_assignments (
  building_id TEXT PRIMARY KEY,
  street_name TEXT NOT NULL UNIQUE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Lifetime unique-street issuance. The singleton locks cross-account claims; burns, extraction,
-- resale and death never decrement it. Seed upgrades from every existing identity, on-chain or not.
CREATE TABLE IF NOT EXISTS street_deed_supply (
  id INT PRIMARY KEY CHECK (id = 1),
  issued INT NOT NULL DEFAULT 0 CHECK (issued >= 0)
);

INSERT INTO street_deed_supply (id, issued)
  SELECT 1, COUNT(*) FROM street_deeds ON CONFLICT (id) DO NOTHING;
-- (the territory-seize precedent, so `corner_at` resets). All account_id-keyed → survive death by
-- construction (a dead usurper's control simply lapses on `control_until`; the deed's owner heir keeps it).
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS controller_account TEXT;
              -- a rival who shook the corner (null = owner controls)
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS control_until TIMESTAMPTZ;
            -- when the rival's control lapses back to the owner
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS corner_at TIMESTAMPTZ;
               -- the corner-take accrual clock (reset on claim + on a seizure/collect)
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS shakedown_at TIMESTAMPTZ;
            -- per-deed cooldown on a corner shakedown
-- A fresh epoch on canonical ownership transitions prevents a visitor permit reviving after resale.
-- Existing deeds are activated explicitly by their authenticated owner; reads never mint this token.
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS home_authority_token TEXT;

-- Phase 3 — THE SECONDARY MARKET (off-chain core). A deed holder LISTS their street for sale; a DEEDLESS
-- buyer buys it → the deed + its provenance transfer to the buyer's account, control resets (the buyer
-- earns the corner). §10.4: `deed:sale` a taxed cash transfer (the bodyguard:hire pattern). No escrow.
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS sale_price BIGINT;
-- with it again its holder RE-IMPORTS (burns → the Redeemed watcher re-keys it to the burner's account).
-- `onchain_token_id` = uint256(keccak256(name)) as a decimal string, the deterministic re-import lookup.
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS onchain_token_id TEXT;
                -- non-null = extracted (held on-chain, inert in-game)
CREATE INDEX IF NOT EXISTS ix_street_deeds_token ON street_deeds (onchain_token_id);
-- wallet — a deed sold on a secondary market must stop receiving its extractor's allocations, or
-- account A's stock would land in a vault the buyer now owns.
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS onchain_owner TEXT;
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS last_transfer_block BIGINT;
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS last_transfer_log_index BIGINT;
-- deed" and push its stock allocation into that deed's ERC-6551 TBA. Cleared on re-import is unneeded
-- (the resolver filters on `onchain_token_id IS NOT NULL`, so a re-imported deed drops out anyway).
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS extracted_by_account TEXT;
             -- who extracted it (survives the account_id re-key)
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS extracted_at TIMESTAMPTZ;
-- stock lands, so the extractor attests they may hold the instruments it can receive. ON THE ROW so
-- it survives the on-chain re-key (the record travels with the deed the delivery targets).
ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS attested_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ix_street_deeds_extractor ON street_deeds (extracted_by_account);

-- THE LEGEND ENGINE — the provenance record of everything that happened on a deed (§4). Account-keyed
-- like the deed (survives death — the record is the value). Pure-status append log; never a currency.
CREATE TABLE IF NOT EXISTS street_deed_history (
  id BIGSERIAL PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,                        -- claim | fell | empire | title | war | blood
  detail TEXT NOT NULL DEFAULT '',           -- a pre-humanized, markup-stripped one-liner
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_deed_history_acct ON street_deed_history (account_id, at DESC);

-- Deed discovery issuance.
-- Progress is account-level: death never refreshes the primary property reward. Investigation
-- does not reserve a building; only the final atomic claim consumes its permanent identity.
CREATE TABLE IF NOT EXISTS street_deed_discoveries (
  account_id TEXT NOT NULL,
  building_id TEXT NOT NULL,
  steps INT NOT NULL DEFAULT 0 CHECK (steps >= 0 AND steps <= 4),
  last_step_at TIMESTAMPTZ,
  qualified_at TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'exploration' CHECK (source IN ('exploration','quest')),
  source_ref TEXT,
  policy_version INT NOT NULL DEFAULT 1,
  objective_evidence TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (account_id, building_id)
);

-- Existing unclaimed three-click progress stays at version 1 and grants no title under the
-- investigation route. New actions explicitly write version 2 and verified objective evidence.
ALTER TABLE street_deed_discoveries ADD COLUMN IF NOT EXISTS policy_version INT NOT NULL DEFAULT 1;

ALTER TABLE street_deed_discoveries ADD COLUMN IF NOT EXISTS objective_evidence TEXT NOT NULL DEFAULT '[]';

ALTER TABLE street_deed_discoveries DROP CONSTRAINT IF EXISTS street_deed_discoveries_steps_check;

ALTER TABLE street_deed_discoveries ADD CONSTRAINT street_deed_discoveries_steps_check CHECK (steps >= 0 AND steps <= 4);

CREATE TABLE IF NOT EXISTS street_deed_primary_claims (
  account_id TEXT PRIMARY KEY,
  street_name TEXT NOT NULL,
  building_id TEXT,
  source TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS street_deed_discovery_migrations (
  id INT PRIMARY KEY CHECK (id = 1)
);
INSERT INTO street_deed_primary_claims (account_id,street_name,source)
  SELECT account_id,MIN(name),'legacy' FROM street_deeds
    WHERE account_id NOT LIKE 'onchain:%'
      AND NOT EXISTS (SELECT 1 FROM street_deed_discovery_migrations WHERE id=1)
    GROUP BY account_id ON CONFLICT (account_id) DO NOTHING;
INSERT INTO street_deed_primary_claims (account_id,street_name,source)
  SELECT extracted_by_account,MIN(name),'legacy' FROM street_deeds
    WHERE extracted_by_account IS NOT NULL AND extracted_by_account NOT LIKE 'onchain:%'
      AND NOT EXISTS (SELECT 1 FROM street_deed_discovery_migrations WHERE id=1)
    GROUP BY extracted_by_account ON CONFLICT (account_id) DO NOTHING;
INSERT INTO street_deed_primary_claims (account_id,street_name,source)
  SELECT account_id,'Legacy deed claim','legacy-history' FROM street_deed_history
    WHERE kind='claim' AND account_id NOT LIKE 'onchain:%'
      AND NOT EXISTS (SELECT 1 FROM street_deed_discovery_migrations WHERE id=1)
    GROUP BY account_id ON CONFLICT (account_id) DO NOTHING;
INSERT INTO street_deed_discovery_migrations (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
-- End deed discovery issuance.
-- and the on-chain deed re-keyed to them; if they have no linked account (or already hold a street) the
-- re-import WAITS. Dormant unless STREET_DEED_ADDRESS is set. §10.4-neutral (ownership, not currency).
CREATE TABLE IF NOT EXISTS deed_reimports (
  ref TEXT PRIMARY KEY,                             -- txHash:logIndex (idempotency)
  wallet_address TEXT NOT NULL,                     -- the burner (Redeemed.from), checksummed
  token_id TEXT NOT NULL,                           -- the burned deed tokenId (keccak(name), decimal string)
  status TEXT NOT NULL DEFAULT 'pending',           -- 'pending' | 'applied'
  applied_account TEXT,                             -- the account the deed was re-keyed to
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at TIMESTAMPTZ
);
-- $OMR conservation stays exact; reconciled by the 'auction escrow' invariant). bidder = account_id
-- ($OMR is account-level → survives death, so a bid needs no death handling). Settled by the worker.
CREATE TABLE IF NOT EXISTS auctions (
  lot_id TEXT PRIMARY KEY,                  -- '<week>:<slot>'
  week INT NOT NULL,
  archetype TEXT NOT NULL,
  current_bid NUMERIC NOT NULL DEFAULT 0,
  bidder TEXT,                              -- account_id of the standing top bidder
  status TEXT NOT NULL DEFAULT 'live',      -- 'live' | 'settled'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Won lots — account-level trophies (survive death; the heir inherits the collection).
CREATE TABLE IF NOT EXISTS auction_wins (
  account_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  archetype TEXT NOT NULL,
  name TEXT NOT NULL,
  serial TEXT NOT NULL,
  price NUMERIC NOT NULL,
  won_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, lot_id)
);
-- runVigInvariants) proves "extraction ≤ inflow": funded reserve + prize pool ≤ $OMR bought ≤
-- revenue-backed. Dormant until the chain is wired (M6 pattern) — nothing extracts here.
CREATE TABLE IF NOT EXISTS vig_revenue (
  source TEXT NOT NULL,               -- 'fee' (mint/respawn); later 'cosmetic' | 'rent' | 'pass'
  ref TEXT NOT NULL,                  -- idempotency key within source (the fee nonce, …)
  kind TEXT,                          -- 'mint' | 'respawn' | …
  gross_eth NUMERIC NOT NULL,         -- the full real-ETH payment
  vig_eth NUMERIC NOT NULL,           -- the Vig's share (gross × VIG_BPS); the rest is dev revenue
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref)
);

CREATE TABLE IF NOT EXISTS vig_buyback (
  id TEXT PRIMARY KEY,
  eth_spent NUMERIC NOT NULL,         -- ETH the bot spent buying $OMR (≤ unspent Vig revenue)
  omr_bought NUMERIC NOT NULL,        -- hard $OMR acquired on the DEX
  price_omr_per_eth NUMERIC NOT NULL, -- the execution price (test: a param; mainnet: TWAP)
  to_reserve NUMERIC NOT NULL,        -- $OMR routed to the withdrawal reserve (funds extraction)
  to_prize NUMERIC NOT NULL,          -- $OMR routed to the season prize pool
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- the desk, the bond oracle, PLEX and the ETH vault all read. ALTER, never inline — the table exists.
-- `real` DEFAULTs true so historical rows stay counted (the drop:claim history discipline).
ALTER TABLE vig_buyback ADD COLUMN IF NOT EXISTS tx_hash TEXT;

ALTER TABLE vig_buyback ADD COLUMN IF NOT EXISTS real BOOLEAN NOT NULL DEFAULT true;
CREATE UNIQUE INDEX IF NOT EXISTS vig_buyback_tx_hash_uniq ON vig_buyback (lower(tx_hash)) WHERE tx_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS vig_prize_pool (
  id INT PRIMARY KEY,
  balance NUMERIC NOT NULL DEFAULT 0, -- unpaid hard $OMR available for season prizes
  paid_total NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO vig_prize_pool (id, balance) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM vig_prize_pool);
-- ONLY writes; §10.4 (in-game `transactions`) is untouched. The chain layer (the OmertaBond contract + a
-- Bonded watcher) is DORMANT, mainnet-gated on legal + audit. Numbers are founder sign-off levers.
CREATE TABLE IF NOT EXISTS bonds (
  id TEXT PRIMARY KEY,
  nonce BIGINT UNIQUE NOT NULL,        -- idempotency (the on-chain Bonded nonce; comps use a synthetic nonce)
  account_id TEXT,                     -- the bonder (null = parked for reconcile-at-link, the Store precedent)
  payer_address TEXT,                  -- the depositing wallet (for reconcile-at-link when the bond pre-dates the link)
  principal_eth NUMERIC NOT NULL,      -- real ETH deposited
  payout_omr NUMERIC NOT NULL,         -- treasury OMR owed to the bonder (discounted), vested linearly
  oracle_price NUMERIC NOT NULL,       -- OMR-per-ETH at bond time (mainnet: the DEX TWAP; here a param)
  discount_bps INT NOT NULL,           -- the bonder's incentive (≤ MAX_DISCOUNT_BPS)
  claimed_omr NUMERIC NOT NULL DEFAULT 0,
  vest_ms BIGINT NOT NULL,             -- linear vesting window
  tx_hash TEXT,                        -- the on-chain Bonded tx (null = a mod comp/QA bond: no REAL-ETH accounting)
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_bonds_account ON bonds (account_id);

-- the tranche: the treasury's budgeted OMR for bonding (the anti-Ponzi cap — committed can never exceed it),
-- + the POL ETH acquired (paired into the OMR-ETH pool on mainnet).
CREATE TABLE IF NOT EXISTS bond_reserve (
  id INT PRIMARY KEY,
  capacity_omr NUMERIC NOT NULL DEFAULT 0,   -- the budgeted OMR the treasury will bond out (set via mod/bond/fund)
  committed_omr NUMERIC NOT NULL DEFAULT 0,  -- Σ payout_omr of all bonds (invariant: ≤ capacity_omr)
  pol_eth NUMERIC NOT NULL DEFAULT 0,         -- Σ POL share of bonded ETH (deepens the OMR-ETH pool on mainnet)
  dev_eth NUMERIC NOT NULL DEFAULT 0,         -- Σ dev share of bonded ETH (founder revenue — forwarded in-tx on-chain; recorded here)
  rwa_eth NUMERIC NOT NULL DEFAULT 0,         -- Σ stock-float share of bonded ETH (v2 §6; mirrored as rwa_revenue source='bond')
  next_nonce BIGINT NOT NULL DEFAULT 1        -- monotonic quote-nonce allocator (OmertaBond's usedNonce space; independent of chain_reserve)
);

INSERT INTO bond_reserve (id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM bond_reserve);
-- re-swapping). ref = the swap tx hash (idempotency). A real=false row is a QA record that the
-- booking leg must never touch ('no comp swap is booked' in runDexBotInvariants).
CREATE TABLE IF NOT EXISTS dex_swaps (
  ref TEXT PRIMARY KEY,
  eth_spent NUMERIC NOT NULL,
  omr_received NUMERIC NOT NULL,
  price_omr_per_eth NUMERIC NOT NULL,  -- the ACHIEVED price (omr_received / eth_spent) — what gets booked
  real BOOLEAN NOT NULL DEFAULT false,
  booked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- pol_pairings: the POL bot's books. The root cap is Σ real eth_paired ≤ bond_reserve.pol_eth —
-- the bot can never pair ETH the bond programme did not deliver. No booking leg: the journal IS
-- the books (POL moves no in-game value; the position is minted to the Safe).
CREATE TABLE IF NOT EXISTS pol_pairings (
  ref TEXT PRIMARY KEY,
  eth_paired NUMERIC NOT NULL,
  omr_paired NUMERIC NOT NULL,
  price_omr_per_eth NUMERIC NOT NULL,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- what it earned and stops earning. STATUS ONLY: it feeds the underwriter score, no payout attaches.
-- Chain-dormant — nothing writes it until the PositionManager reader lands with the live pool.
CREATE TABLE IF NOT EXISTS lp_depth (
  wallet_address TEXT PRIMARY KEY,
  liquidity_eth NUMERIC NOT NULL DEFAULT 0,
  eth_days NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Distinct from the on-chain dailyCapOMR (the WALL against a leaked signer) — this is the POLICY
-- throttle on what we CHOOSE to sign. day = the UTC day index (the ticker-ballot clock).
CREATE TABLE IF NOT EXISTS bond_offerings (
  day INT PRIMARY KEY,
  offered_omr NUMERIC NOT NULL DEFAULT 0,   -- what the GM put on offer for this day
  quoted_omr NUMERIC NOT NULL DEFAULT 0,    -- Σ payout_omr of quotes signed against this day
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- the bond QUOTE SIGNER's ledger: each server-signed EIP-712 BondQuote (the piece the on-chain OmertaBond
-- contract's bond() accepts). Persisting the quote lets the Bonded watcher recover the EXACT price/discount
-- the event omits (it emits only the resolved payout + POL/Vig split). nonce is the on-chain replay key.
CREATE TABLE IF NOT EXISTS bond_quotes (
  nonce BIGINT PRIMARY KEY,            -- the OmertaBond usedNonce key (allocated from bond_reserve.next_nonce)
  account_id TEXT,                     -- the requester (for the record; the payer wallet is the on-chain identity)
  payer_address TEXT NOT NULL,         -- the quote is bound to this wallet (contract enforces msg.sender == payer)
  principal_eth NUMERIC NOT NULL,      -- ETH the bonder deposits (== msg.value on-chain)
  price NUMERIC NOT NULL,              -- OMR-per-ETH at quote time (the oracle TWAP)
  discount_bps INT NOT NULL,           -- the bonder's incentive (≤ MAX_DISCOUNT_BPS)
  payout_omr NUMERIC NOT NULL,         -- the discounted OMR the quote pays out (for display/pre-check)
  vest_seconds BIGINT NOT NULL,        -- linear vesting window (≤ MAX_VEST)
  deadline BIGINT NOT NULL,            -- unix seconds the quote is valid until (≤ MAX_QUOTE_TTL)
  signature TEXT NOT NULL,             -- the server's EIP-712 signature over the quote
  chain_id BIGINT,                     -- signing domain; legacy null rows cannot be auto-released
  bond_address TEXT,                   -- signing contract, retained independently of current config
  expiry_proof TEXT,                   -- finalized unused-nonce evidence when a reservation is released
  status TEXT NOT NULL DEFAULT 'quoted', -- 'quoted' | 'bonded' | 'expired' after chain-verified unused expiry
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_bond_quotes_account ON bond_quotes (account_id);

CREATE INDEX IF NOT EXISTS ix_bond_quotes_expiry ON bond_quotes (status, deadline);

-- ── M2 economy singletons (spec §3.4, §7.12) ──
-- Constant-product AMM, single row, row-locked on every swap.
CREATE TABLE IF NOT EXISTS amm_pool (
  id INT PRIMARY KEY,
  cash_reserve NUMERIC NOT NULL,
  omr_reserve NUMERIC NOT NULL
);
-- vacancy a fresh seed pays for, whereas metering dollars would let the day-one fill of an empty
-- city (~48 seeds replacing nobody) eat the whole allowance before anyone had been robbed.
CREATE TABLE IF NOT EXISTS population_state (
  id INT PRIMARY KEY,
  day INT NOT NULL DEFAULT 0,       -- the day the counter belongs to (rolls it over lazily)
  retired INT NOT NULL DEFAULT 0    -- residents replaced so far that day
);

INSERT INTO population_state (id) VALUES (1) ON CONFLICT DO NOTHING;

-- An hourly resident selection survives a worker restart; effects and pending removal commit together.
ALTER TABLE population_state ADD COLUMN IF NOT EXISTS behaviour_turn JSONB;

CREATE TABLE IF NOT EXISTS street_tax (
  id INT PRIMARY KEY,
  pool NUMERIC NOT NULL DEFAULT 0,
  fund NUMERIC NOT NULL DEFAULT 0,
  last_buyback TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- dead/wedged worker took ALL detection dark AND stopped every settlement, silently. The worker stamps
-- this each hourly tick; /health and the ops dashboard surface its age so a monitor can catch it.
CREATE TABLE IF NOT EXISTS worker_heartbeat (
  id      INT PRIMARY KEY DEFAULT 1,
  beat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT worker_heartbeat_one CHECK (id = 1)
);

INSERT INTO worker_heartbeat (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Bounded worker scans keep their high-water mark and last committed page here. The cursor advances
-- in the same transaction as a page's effects, so a restart repeats at most one rolled-back page and
-- a continuously growing tail cannot prevent the scan from wrapping to the beginning.
CREATE TABLE IF NOT EXISTS worker_sweep_cursors (
  sweep_key TEXT PRIMARY KEY,
  after_key TEXT,
  upper_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT worker_sweep_cursor_pair CHECK ((after_key IS NULL) = (upper_key IS NULL))
);
-- review needs. GET dashboard reads are NOT logged (they're not actions). Append-only; retained by a
-- worker sweep like the troll box.
CREATE TABLE IF NOT EXISTS mod_actions (
  id     TEXT PRIMARY KEY,
  at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip     TEXT,
  method TEXT NOT NULL,
  path   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_mod_actions_at ON mod_actions (at DESC);

-- Risk-to-Earn Phase 4: BACKED EMISSION. The soft-$OMR pool staking rewards are paid FROM (a
-- transfer, not a mint) — funded by a slice of the 12h buyback (cash sinks → $OMR → yield), so
-- staking stops being an unbounded mint and becomes redistribution bounded by economic activity.
CREATE TABLE IF NOT EXISTS stake_pool (
  id INT PRIMARY KEY,
  balance NUMERIC NOT NULL DEFAULT 0,   -- soft $OMR available to pay staking rewards
  lifetime_funded NUMERIC NOT NULL DEFAULT 0,
  lifetime_paid NUMERIC NOT NULL DEFAULT 0
);
-- (dividend:omr — a TRANSFER, both sides inside omrBuckets). So RWA becomes a productive asset that
-- pays a $OMR yield, bounded by what invests fund (pool-capped, the stake-pool "backed emission" rule).
CREATE TABLE IF NOT EXISTS rwa_dividend_pool (
  id INT PRIMARY KEY,
  pool NUMERIC NOT NULL DEFAULT 0,
  lifetime_funded NUMERIC NOT NULL DEFAULT 0,
  lifetime_paid NUMERIC NOT NULL DEFAULT 0
);
-- account through the dividend (the "no reserve→personal path" guarantee), and the family dividend is
-- genuinely funded by the family's OWN investing. Same shape, same §10.4 bucket treatment.
CREATE TABLE IF NOT EXISTS rwa_family_dividend_pool (
  id INT PRIMARY KEY,
  pool NUMERIC NOT NULL DEFAULT 0,
  lifetime_funded NUMERIC NOT NULL DEFAULT 0,
  lifetime_paid NUMERIC NOT NULL DEFAULT 0
);

-- Seed the singletons once (idempotent; virtual pool ≈ $500 / $OMR).
-- Time-boxed RECRUITMENT DRIVE ("the push") — a mod-started window during which referral CASH
-- payouts multiply. A singleton; inactive when `until` is null/past (mult reads as 1).
CREATE TABLE IF NOT EXISTS referral_push (
  id INT PRIMARY KEY,
  until TIMESTAMPTZ,
  mult NUMERIC NOT NULL DEFAULT 1
);

INSERT INTO amm_pool (id, cash_reserve, omr_reserve)
  SELECT 1, 10000000, 20000 WHERE NOT EXISTS (SELECT 1 FROM amm_pool);

INSERT INTO referral_push (id, mult) SELECT 1, 1 WHERE NOT EXISTS (SELECT 1 FROM referral_push);

INSERT INTO street_tax (id, pool, fund)
  SELECT 1, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM street_tax);

INSERT INTO stake_pool (id, balance) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM stake_pool);
-- `lifetime_in` / `lifetime_sold` are the desk's books, and the `desk inventory backed` invariant
-- reconciles the balance against them.
CREATE TABLE IF NOT EXISTS desk_inventory (
  id INT PRIMARY KEY,
  balance NUMERIC NOT NULL DEFAULT 0,        -- $OMR on the shelf, waiting for the auction
  lifetime_in NUMERIC NOT NULL DEFAULT 0,    -- everything the sinks have ever handed over
  lifetime_sold NUMERIC NOT NULL DEFAULT 0,  -- everything the desk has ever sold back (step 3)
  lifetime_bought NUMERIC NOT NULL DEFAULT 0 -- everything the buyback restocked off the market (step 4)
);

INSERT INTO desk_inventory (id, balance) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM desk_inventory);
-- descends the way a Dutch clock should; `anchor_eth_per_omr` is snapshotted at open so the whole
-- session prices off ONE reading and a mid-auction oracle move cannot re-price a live lot.
CREATE TABLE IF NOT EXISTS desk_auctions (
  id TEXT PRIMARY KEY,
  day INT NOT NULL UNIQUE,
  qty_omr NUMERIC NOT NULL,               -- the lot: yesterday's returned inventory, capped
  anchor_eth_per_omr NUMERIC NOT NULL,    -- the band's anchor at open (the 30-day TWAP, inverted)
  open_price NUMERIC NOT NULL,            -- OPEN_BPS × anchor
  reserve_price NUMERIC NOT NULL,         -- BAND.UPPER_BPS × anchor — the reserve IS the band
  opens_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  sold_omr NUMERIC NOT NULL DEFAULT 0,
  eth_taken NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'live'     -- live | closed
);
-- (the store/bond/sell-tax anti-fabrication gate: "the desk received this much ETH" must never be
-- assertable by a comp route).
CREATE TABLE IF NOT EXISTS desk_sales (
  ref TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL,
  account_id TEXT,
  omr NUMERIC NOT NULL,
  price_eth_per_omr NUMERIC NOT NULL,
  eth NUMERIC NOT NULL,
  pol_eth NUMERIC NOT NULL DEFAULT 0,
  founder_eth NUMERIC NOT NULL DEFAULT 0,
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_desk_sales_auction ON desk_sales(auction_id);
-- actual on-chain event, and a comp books ZERO ETH — a mod call must never be able to assert that
-- the pool earned fees it did not, because that budget is what bounds the buy side.
CREATE TABLE IF NOT EXISTS pol_fees (
  ref TEXT PRIMARY KEY,
  eth NUMERIC NOT NULL,
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS desk_buys (
  ref TEXT PRIMARY KEY,
  eth_spent NUMERIC NOT NULL,
  omr_bought NUMERIC NOT NULL,            -- hard OMR acquired; the same number is credited to the shelf
  price_eth_per_omr NUMERIC NOT NULL,
  anchor_eth_per_omr NUMERIC NOT NULL,    -- the band anchor it was judged against, for the record
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO rwa_dividend_pool (id, pool) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM rwa_dividend_pool);

INSERT INTO rwa_family_dividend_pool (id, pool) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM rwa_family_dividend_pool);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  character_id TEXT,
  account_id TEXT,
  currency TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  reason TEXT NOT NULL,
  counterparty TEXT
);
CREATE INDEX IF NOT EXISTS ix_transactions_account_id ON transactions (account_id);

CREATE TABLE IF NOT EXISTS rng_audit (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  character_id TEXT,
  action TEXT NOT NULL,
  roll NUMERIC NOT NULL,
  outcome TEXT NOT NULL
);

-- A durable crime occurrence, including failed attempts. Direct SQL prevents a
-- stale character snapshot from clobbering it; prepared answers never bind to clocks.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS crime_puzzle_revision BIGINT NOT NULL DEFAULT 0;

-- ── Indexes & integrity (audit hardening) — after all tables exist ──
-- No two LIVING characters may share a name (referral codes resolve by name, §7.13).
CREATE UNIQUE INDEX IF NOT EXISTS ux_char_name_alive ON characters (name) WHERE alive;
-- Case-insensitive uniqueness on characters/gangs is enforced atomically via pg_advisory_xact_lock
-- at creation/rename so pre-existing legacy case-variant rows in production never break boot migrations.
CREATE INDEX IF NOT EXISTS ix_gangs_lower_name ON gangs (LOWER(name));
CREATE INDEX IF NOT EXISTS ix_gangs_lower_tag ON gangs (LOWER(tag));
-- case-insensitively via lower(c.name)=lower($1); the unique index above is case-sensitive so it
-- couldn't serve them → a seq-scan of characters on every unauthenticated card/profile/unfurl hit.
CREATE INDEX IF NOT EXISTS ix_char_lower_name ON characters (lower(name));

-- Hot paths that would otherwise full-scan under load: the Streets board, gang
-- rosters, the exchange, and the nightly §10.4 ledger sweep.
CREATE INDEX IF NOT EXISTS ix_char_respect ON characters (respect);
-- also serves the estate/chain paths that read a bloodline's DEAD rows (`ORDER BY alive DESC`) and the
-- `account_id IN (…)` batch reads. Coverage across 78 sites beats 0.03ms on one of them.
CREATE INDEX IF NOT EXISTS ix_char_account ON characters (account_id);
-- These predicate columns were added after the original schema. They must land before PostgreSQL parses
-- the partial index during an in-place upgrade; the derived column pass runs only after schema.sql.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS minted BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS npc_flag BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS ix_account_persistent_agent_cursor
  ON account_persistent (account_id) WHERE agent_flag;

CREATE INDEX IF NOT EXISTS ix_account_persistent_recruit_candidates
  ON account_persistent (referred_by, account_id)
  WHERE referred_by IS NOT NULL AND minted AND NOT agent_flag AND NOT npc_flag;

CREATE INDEX IF NOT EXISTS ix_char_alive_account_respect
  ON characters (account_id, respect) WHERE alive;

CREATE INDEX IF NOT EXISTS ix_telemetry_account_at ON telemetry (account_id, at);

CREATE INDEX IF NOT EXISTS ix_gang_members_gang ON gang_members (gang_id);

CREATE INDEX IF NOT EXISTS ix_listings_created ON listings (created_at);

CREATE INDEX IF NOT EXISTS ix_tx_currency_reason ON transactions (currency, reason);

-- Lineage cutover reconciliation reads only the current/previous UTC day after its first full pass.
-- Keep the time key behind the two exact filters so restarts do not revisit the lifetime ledger.
CREATE INDEX IF NOT EXISTS ix_tx_currency_reason_at ON transactions (currency, reason, at);

-- The five-minute economy monitor reads a bounded recent window across all sources.
CREATE INDEX IF NOT EXISTS ix_tx_at_id ON transactions (at, id);

CREATE INDEX IF NOT EXISTS ix_tx_character ON transactions (character_id);

CREATE INDEX IF NOT EXISTS ix_rng_action ON rng_audit (action);

-- (red-team R16) funnelStats filters telemetry by event ('broadcast_share'/'first_week_step'); without
-- this the admin dashboard's 15s poll seq-scanned the whole (fastest-growing) telemetry table twice.
CREATE INDEX IF NOT EXISTS ix_telemetry_event ON telemetry (event);

CREATE INDEX IF NOT EXISTS ix_telemetry_account_event ON telemetry (account_id, event);
-- O(1) latest-action fence for GET /v1/agent/turn and POST /v1/agent/act without scanning/sorting
-- tens of thousands of historical agent_turn_action rows for high-level accounts.
CREATE INDEX IF NOT EXISTS ix_telemetry_account_event_at_id ON telemetry (account_id, event, at DESC, id DESC);

-- The social-proof receipt repair walks this retained event class by an exact (at,id) keyset. The
-- composite order lets LIMIT bound physical work instead of sorting the full retained event set.
CREATE INDEX IF NOT EXISTS ix_telemetry_event_at_id ON telemetry (event, at, id);

CREATE INDEX IF NOT EXISTS ix_notif_char_undelivered ON notifications (character_id) WHERE NOT delivered;

-- one wallet address binds to at most one account (§4), enforced case-insensitively
CREATE UNIQUE INDEX IF NOT EXISTS ux_wallet_address ON account_persistent (wallet_address) WHERE wallet_address IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_wallet_address_lower ON account_persistent (lower(wallet_address)) WHERE wallet_address IS NOT NULL;
-- that moment. The next epoch's wage = respect gained since. The epoch stamp is the idempotency
-- latch (a re-run of the same epoch finds no character stamped epoch-1 and pays nothing twice).
CREATE TABLE IF NOT EXISTS wage_snapshots (
  character_id TEXT PRIMARY KEY REFERENCES characters(id),
  epoch BIGINT NOT NULL,
  respect NUMERIC NOT NULL DEFAULT 0
);

-- THE DEV FUND — the founder's revenue bucket on the real-value boundary (a §10.4 $OMR bucket,
-- the stake_pool twin). Fed by the withdrawal exit toll's dev share (tax:dev); claimed to the
-- founder's own account via POST /v1/mod/dev/claim (tax:dev:claim — a bucket transfer, never a mint).
CREATE TABLE IF NOT EXISTS dev_fund (
  id INT PRIMARY KEY,
  omr NUMERIC NOT NULL DEFAULT 0,
  lifetime NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO dev_fund (id, omr, lifetime) SELECT 1, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM dev_fund);

-- THE TROLL BOX (founder-directed): public city chat + family-only rooms. Pure talk — zero §10.4
-- surface. `name` is a snapshot so history survives death/rename; channel = 'city' or a gang id.
-- Retention is the worker's 7-day sweep; death disposition: ledger (a dead man's words stand).
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  character_id TEXT NOT NULL REFERENCES characters(id),
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_chat_channel_at ON chat_messages (channel, at);
-- wipe by construction), swept on retention like the troll box. The personalized "your bet paid $X" beat
-- rides the notification stream; this is the public "what just happened" board. §10.4-FREE — a log, no ledger.
CREATE TABLE IF NOT EXISTS event_results (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  icon TEXT NOT NULL,
  headline TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}',
  winner_name TEXT,
  pool NUMERIC NOT NULL DEFAULT 0,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_event_results_at ON event_results (resolved_at);

-- ONE-CLICK X SIGN-IN: OAuth2 PKCE state (single-use, 15-min TTL, swept by the worker). An authed
-- start binds the state to the guest account for a claim-in-place upgrade; the bearer never rides a URL.
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  purpose TEXT NOT NULL,
  account_id TEXT,
  invite TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_oauth_states_created_at ON oauth_states (created_at);
-- PENDING proposal until `accepted`, then active until `until`. Breaking an active pact early is
-- the OATHBREAK (gangs.oathbreaker_until + boss honor). Rows die with either family (dissolution).
CREATE TABLE IF NOT EXISTS gang_relations (
  gang_a TEXT NOT NULL,
  gang_b TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'pact',
  proposed_by TEXT NOT NULL,                     -- the proposing gang's id (the OTHER side accepts)
  accepted BOOLEAN NOT NULL DEFAULT false,
  until TIMESTAMPTZ,                             -- set at accept: now + DIPLOMACY.PACT_MS
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (gang_a, gang_b)
);

-- #2 COALITIONS — the EU4 anti-hegemon: bosses band together against a DOMINANT family. While a
-- coalition holds ≥ COALITION_MIN member families, members get the war-chest + seize discounts vs
-- the target. Expires (lazy-filtered + worker-swept); dies with the target or a member (rows pruned).
CREATE TABLE IF NOT EXISTS coalitions (
  id TEXT PRIMARY KEY,
  target_gang TEXT NOT NULL,
  formed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS coalition_members (
  coalition_id TEXT NOT NULL,
  gang_id TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (coalition_id, gang_id)
);
-- Upkeep accrues on its own clock with the EU4 overextension multiplier; unpaid 3d → crumbling
-- (garrison 0). Razed on district seizure + on dissolution.
CREATE TABLE IF NOT EXISTS sov_structures (
  district_id TEXT PRIMARY KEY,
  gang_id TEXT NOT NULL,
  tier INT NOT NULL DEFAULT 1,
  window_hour INT NOT NULL DEFAULT 0,            -- UTC hour the 2h vulnerability window opens
  built_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  upkeep_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  siege_cd_until TIMESTAMPTZ                       -- legacy (retired): the cooldown is now PER-ATTACKER
);
-- from every other attacker (audit HIGH-1). Each attacker is still throttled 24h; a hated hegemon
-- still faces many families' sieges (the anti-snowball contest). Cleared when the structure is razed.
CREATE TABLE IF NOT EXISTS sov_siege_cooldowns (
  district_id TEXT NOT NULL,
  gang_id TEXT NOT NULL,                           -- the ATTACKER
  cd_until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (district_id, gang_id)
);
-- reward is claimed (the missions pay-once precedent). Death disposition: WIPED (a fresh street
-- walks the stories again — the roguelike spine).
CREATE TABLE IF NOT EXISTS campaign_progress (
  character_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  step INT NOT NULL DEFAULT 0,
  done INT NOT NULL DEFAULT 0,                   -- progress within the current task step
  branch TEXT,                                   -- the choice taken (colors the finale + reward)
  completed BOOLEAN NOT NULL DEFAULT false,
  claimed BOOLEAN NOT NULL DEFAULT false,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (character_id, campaign_id)
);

-- #5 THE BLOODLINE — the dynasty's death record, written by runEstate at every death.
-- ACCOUNT-level (no character_id — it IS the record of the dead, outside the estate wipe by
-- construction); survives forever. Epithets/titles derive at read (pure status).
CREATE TABLE IF NOT EXISTS bloodline (
  account_id TEXT NOT NULL,
  generation INT NOT NULL,
  name TEXT NOT NULL,
  died_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cause TEXT,                                    -- killer's name, or THE COMMISSION / the Law
  level INT NOT NULL DEFAULT 1,
  kills INT NOT NULL DEFAULT 0,                  -- that street's season kills at death
  honor NUMERIC NOT NULL DEFAULT 0,              -- honor at death (feeds the epithet)
  PRIMARY KEY (account_id, generation)
);

CREATE INDEX IF NOT EXISTS ix_relations_b ON gang_relations (gang_b);

CREATE INDEX IF NOT EXISTS ix_coalition_target ON coalitions (target_gang);

CREATE INDEX IF NOT EXISTS ix_sov_gang ON sov_structures (gang_id);

-- ═══ MARRIAGES & SOLDIERS (founder picks #2+#3) ═══
-- DYNASTIC MARRIAGE — account×account (the vendetta pair pattern), SURVIVES DEATH (the heirs stay
-- in-laws). Monogamous: at most one accepted row per account (enforced in code under the char lock).
CREATE TABLE IF NOT EXISTS dynasty_marriages (
  account_a TEXT NOT NULL,                        -- sorted pair (a < b)
  account_b TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  accepted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_a, account_b)
);
-- divorce-one-action-before-the-kill dodge) and (2) the same pair can't re-marry inside the window
-- (slows marry/divorce vendetta-laundering cycles). Upserted on every accepted-marriage split.
CREATE TABLE IF NOT EXISTS dynasty_divorces (
  account_a TEXT NOT NULL,
  account_b TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_a, account_b)
);

-- THE CONSIGLIERE — each dynasty names ONE adviser (another account); pure status both ways.
CREATE TABLE IF NOT EXISTS consiglieri (
  dynasty_account TEXT PRIMARY KEY,               -- the house doing the naming
  adviser_account TEXT NOT NULL,
  accepted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_consiglieri_adviser ON consiglieri (adviser_account);

-- NAMED SOLDIERS (XCOM) — recruited muscle with one trait; assist jobs, take a cut, get injured,
-- DIE for good (alive=false rows stay as the memorial). Death disposition: WIPED (they die with
-- the street — a fresh street hires fresh muscle).
CREATE TABLE IF NOT EXISTS soldiers (
  id TEXT PRIMARY KEY,                            -- crypto.randomUUID() in code (the loans/convoys convention)
  character_id TEXT NOT NULL,
  name TEXT NOT NULL,
  trait TEXT NOT NULL,
  xp INT NOT NULL DEFAULT 0,
  injured_until TIMESTAMPTZ,
  on_job BOOLEAN NOT NULL DEFAULT false,          -- the assigned "second" (at most one per street)
  alive BOOLEAN NOT NULL DEFAULT true,
  died_at TIMESTAMPTZ,
  cause TEXT,
  hired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_soldiers_char ON soldiers (character_id);
-- them, estate-wiped); target = the mark's ACCOUNT (dirt on a dead street is worthless — deleted at
-- the mark's estate). TTL'd; `demand`/`extort_deadline` set while an extortion window is open.
CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  holder_character TEXT NOT NULL,
  target_account TEXT NOT NULL,
  target_name TEXT NOT NULL,                      -- the street the dirt was dug on (display)
  kind TEXT NOT NULL,
  demand NUMERIC,
  extort_deadline TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_secrets_target ON secrets (target_account);

-- the per-(digger, target) shovel cooldown
CREATE TABLE IF NOT EXISTS digs (
  character_id TEXT NOT NULL,
  target_account TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (character_id, target_account)
);

-- THE COLLECTION — the account-level "ever owned / ever done" completion ledger. Survives death,
-- selling, seizure (the Pokédex compulsion). Pure status — the log moves no value.
CREATE TABLE IF NOT EXISTS collection_log (
  account_id TEXT NOT NULL,
  category TEXT NOT NULL,
  item_id TEXT NOT NULL,
  first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, category, item_id)
);
-- it survives death by construction (no character_id → outside the estate wipe + the disposition
-- guard, the deed/dynasty posture). Pure status: no currency, no ledger row, no power.
CREATE TABLE IF NOT EXISTS firsts (
  first_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  holder_name TEXT,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_firsts_account ON firsts(account_id);
-- and never recovers. The atomic `minted = minted + 1 WHERE minted < cap RETURNING minted` is both
-- the cap enforcement and the serial allocation, in one statement.
CREATE TABLE IF NOT EXISTS limited_runs (
  run_id TEXT PRIMARY KEY,
  minted INT NOT NULL DEFAULT 0
);

-- the run + its serial ride the CAR row: a run car is mechanically an ordinary catalog model (value,
-- melt, race power all read model_id), so this adds no balance surface — only identity.
ALTER TABLE cars ADD COLUMN IF NOT EXISTS run_id TEXT;

ALTER TABLE cars ADD COLUMN IF NOT EXISTS serial INT;
-- take them. The material itself is an owned quantity on the character (NOT a currency): lootable
-- on a fire-kill, dies with the street, never in the §10.4 set.
CREATE TABLE IF NOT EXISTS shipment_days (
  day INT PRIMARY KEY,
  district TEXT NOT NULL,
  taken INT NOT NULL DEFAULT 0
);

-- the day's city stock, STAMPED at materialization from the then-current living-player count (an
-- existing table, so a new column is an ALTER — a CREATE TABLE IF NOT EXISTS is a no-op on a live DB
-- and would leave the column missing, which is the 2026-08-06 boot crash). 0 = a pre-scaling day.
ALTER TABLE shipment_days ADD COLUMN IF NOT EXISTS cap INT NOT NULL DEFAULT 0;

-- and the population it was sized against, stamped with it. The board SHOWS this ("the city runs N
-- made men"), and counting the city on every read would put a scan on a polled screen — the 30s tick
-- re-renders whatever is open, so a board query runs once per player per half-minute forever.
ALTER TABLE shipment_days ADD COLUMN IF NOT EXISTS pop INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS shipment_takes (
  day INT NOT NULL,
  character_id TEXT NOT NULL,
  n INT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, character_id)
);

-- the SINK the material gates: numbered, ACCOUNT-level, purely cosmetic pieces. Account-keyed →
-- survives death by construction (the deed/estate posture; no character_id to wipe).
CREATE TABLE IF NOT EXISTS bespoke_pieces (
  account_id TEXT NOT NULL,
  commission_id TEXT NOT NULL,
  serial INT NOT NULL,
  holder_name TEXT,
  made_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (commission_id, serial)
);

CREATE INDEX IF NOT EXISTS ix_bespoke_account ON bespoke_pieces(account_id);
-- The upsert in commissionPiece serializes that shared write; MAX(existing) on first touch lets an
-- upgraded database begin after every number it minted before this counter existed.
CREATE TABLE IF NOT EXISTS bespoke_serials (
  commission_id TEXT PRIMARY KEY,
  minted INT NOT NULL DEFAULT 0
);

ALTER TABLE characters ADD COLUMN IF NOT EXISTS shipment INT NOT NULL DEFAULT 0;
-- table, because nothing needs buying: the backing asset arrives directly. `rwa_reserve` and
-- `rwa_buys` are therefore gone.
CREATE TABLE IF NOT EXISTS eth_vault (
  account_id TEXT PRIMARY KEY,
  eth NUMERIC NOT NULL DEFAULT 0,      -- ETH allocated to this bloodline out of what the treasury holds
  cost_omr NUMERIC NOT NULL DEFAULT 0, -- lifetime $OMR burned for it (display)
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- `tools/pgcheck.js` §7c boots the build on a database that still declares them UUID and fails by
-- name if any survives as uuid.
ALTER TABLE eth_vault ALTER COLUMN account_id TYPE TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS vault_used NUMERIC NOT NULL DEFAULT 0;
 -- rolling-24h claim bucket
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS vault_at TIMESTAMPTZ;
-- HOLDINGS are invisible to precisely the `allocated <= held` check that exists to catch them, so a
-- comp that booked units would quietly raise the ceiling on what may be delivered.
CREATE TABLE IF NOT EXISTS stock_buys (
  ref TEXT PRIMARY KEY,                  -- the fill key (txHash:logIndex on-chain; a mod ref off it)
  ticker TEXT NOT NULL,                  -- free text, NOT PORTFOLIO.TICKERS: what the treasury holds is
                                         -- whatever exists on-chain, not our in-game status catalog
  units NUMERIC NOT NULL DEFAULT 0,      -- units acquired (0 on a comp)
  eth_spent NUMERIC NOT NULL DEFAULT 0,  -- treasury ETH it cost (0 on a comp)
  price_eth_per_unit NUMERIC NOT NULL,   -- recorded for reconciliation; never used to value a holding
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- unallocated units, which is exactly the over-allocation the wall exists to catch, not absorb.
-- ALTER, never inline — stock_buys exists on live databases (the 2026-08-06 boot-crash lesson).
ALTER TABLE stock_buys ADD COLUMN IF NOT EXISTS distributed BOOLEAN NOT NULL DEFAULT false;
-- PARSE — every branch of it, not just the join — which is exactly how the 2026-07-30 outage took
-- `loadOwned` down, and it is invisible to pg-mem. Match what you will be joined against.
CREATE TABLE IF NOT EXISTS stock_allocations (
  epoch_id TEXT NOT NULL,             -- `broker_epochs.id` is TEXT
  account_id TEXT NOT NULL,           -- `broker_weights.account_id` is TEXT — see the note above
  ticker TEXT NOT NULL,
  units NUMERIC NOT NULL DEFAULT 0,
  delivered BOOLEAN NOT NULL DEFAULT false,  -- step 7 sets it; nothing does today
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- audit timestamp only; allocations NEVER expire
  PRIMARY KEY (epoch_id, account_id, ticker)
);
-- passed at 100 <= 200, so nothing anywhere noticed. `delivered` is kept and maintained as the
-- derived "fully delivered" convenience; `delivered_units` is the truth the plan reads.
ALTER TABLE stock_allocations ADD COLUMN IF NOT EXISTS delivered_units NUMERIC NOT NULL DEFAULT 0;

-- BACKFILL, and it is load-bearing: without it every row already marked delivered would read
-- `delivered_units = 0` after the migration and be re-planned in full — a double delivery of stock
-- that already left the vault. Idempotent (a re-run finds nothing left at 0).
UPDATE stock_allocations SET delivered_units = units WHERE delivered AND delivered_units = 0;

CREATE INDEX IF NOT EXISTS ix_stock_alloc_ticker ON stock_allocations(ticker);

CREATE INDEX IF NOT EXISTS ix_stock_alloc_account ON stock_allocations(account_id);
-- flips an allocation — a comp must never be able to assert a player received stock it did not (the
-- treasury.js txHash-gate discipline). `delivered <= allocated` is the nightly wall (runTreasuryInvariants).
CREATE TABLE IF NOT EXISTS stock_deliveries (
  delivery_id  TEXT PRIMARY KEY,                 -- StockVault deliveryId (reused across a re-scan → no-op)
  epoch_id     TEXT NOT NULL,                    -- the stock_allocations row this fulfils
  account_id   TEXT NOT NULL,
  ticker       TEXT NOT NULL,
  units        NUMERIC NOT NULL DEFAULT 0,
  deed_token_id TEXT NOT NULL,                   -- the Street Deed onchain_token_id whose TBA received it
  tba          TEXT,                             -- the resolved ERC-6551 token-bound account
  tx_hash      TEXT,                             -- non-null = a REAL on-chain delivery; null = a comp/QA record
  status       TEXT NOT NULL DEFAULT 'delivered',-- 'delivered' (real) | 'simulated' (comp)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_stock_deliveries_acct ON stock_deliveries(account_id, ticker);
-- never confirms retries once sent_at ages out of the resend window. ALTER, never inline — a column
-- added inside CREATE TABLE IF NOT EXISTS never lands on an existing table (the 2026-08-06 outage).
ALTER TABLE stock_deliveries ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
-- account_id resolves from the MINTER's SIWE wallet (the Store pay-before-link pattern); NULL for an
-- unlinked minter (the token is a pure trophy either way — it gates nothing).
CREATE TABLE IF NOT EXISTS dynasty_tokens (
  token_id      TEXT PRIMARY KEY,                -- sequential uint256, stored as a decimal string
  nonce         BIGINT,                          -- the mint voucher nonce (from the Minted event)
  minter_address TEXT NOT NULL,                  -- the wallet that claimed the mint (lowercased)
  owner_address TEXT,                            -- current observed owner (lowercased; Transfer watcher)
  account_id    TEXT,                            -- the minter's account, if their wallet was linked
  frozen        BOOLEAN NOT NULL DEFAULT false,  -- true after the first owner→owner transfer
  frozen_at     TIMESTAMPTZ,
  snapshot      JSONB,                           -- the portrait row frozen at transfer (render input)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_dynasty_tokens_acct ON dynasty_tokens(account_id);

-- Canonical log position prevents a repeated backfill from rolling ownership backwards.
ALTER TABLE dynasty_tokens ADD COLUMN IF NOT EXISTS last_transfer_block BIGINT;

ALTER TABLE dynasty_tokens ADD COLUMN IF NOT EXISTS last_transfer_log_index BIGINT;
-- the heir inherits the phone; no character_id column, so the estate wipe never touches it).
-- Retention: the worker's 30-day sweep (talk is ephemeral, not a ledger).
CREATE TABLE IF NOT EXISTS dm_messages (
  id TEXT PRIMARY KEY,
  from_account TEXT NOT NULL,
  to_account TEXT NOT NULL,
  from_name TEXT NOT NULL,          -- sender's street name at send time (snapshot)
  to_name TEXT NOT NULL,            -- recipient's street name at send time (snapshot)
  body TEXT NOT NULL,
  seen BOOLEAN NOT NULL DEFAULT false,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE dm_messages ALTER COLUMN from_account TYPE TEXT;
 -- the account-id unification (see eth_vault)
ALTER TABLE dm_messages ALTER COLUMN to_account TYPE TEXT;

CREATE INDEX IF NOT EXISTS ix_dm_to_seen ON dm_messages (to_account, seen);

CREATE INDEX IF NOT EXISTS ix_dm_from_at ON dm_messages (from_account, at);

-- CELLPHONE step two: BLOCKED LINES. Account-level both sides (a block outlives death — you
-- blocked the bloodline, not the street; the heir stays blocked until you relent). `name` is a
-- display snapshot at block time (the dm name-snapshot discipline). Zero §10.4 surface.
CREATE TABLE IF NOT EXISTS dm_blocks (
  blocker_account TEXT NOT NULL,
  blocked_account TEXT NOT NULL,
  name TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_account, blocked_account)
);

ALTER TABLE dm_blocks ALTER COLUMN blocker_account TYPE TEXT;
 -- the account-id unification (see eth_vault)
ALTER TABLE dm_blocks ALTER COLUMN blocked_account TYPE TEXT;
-- (§10.4-positive); completion permanently changes the city (the skyline) + an eternal plaque.
-- One 'building' row at a time; the deterministic PK makes a concurrent materialize a clean 23505.
CREATE TABLE IF NOT EXISTS megaprojects (
  id TEXT PRIMARY KEY,                 -- '<monumentId>:<seq>'
  monument TEXT NOT NULL,              -- MEGAPROJECT.MONUMENTS id
  seq INT NOT NULL,                    -- build order (count of monuments completed before it)
  target NUMERIC NOT NULL,
  progress NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'building',   -- building | complete
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

-- the plaque: ACCOUNT-level (survives death — a DYNASTY raised this; the Portfolio precedent).
-- No character_id column → outside the estate wipe + DISPOSITION guard by construction.
CREATE TABLE IF NOT EXISTS megaproject_contributions (
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  contributed NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, account_id)
);

ALTER TABLE megaproject_contributions ALTER COLUMN account_id TYPE TEXT;
 -- the account-id unification (see eth_vault)
-- (red-team B3) the plaque's hot reads: top-N by contribution + the rank count
CREATE INDEX IF NOT EXISTS ix_megacontrib_top ON megaproject_contributions (project_id, contributed DESC);

-- THE DUELING LADDER (slate #5 — the ranked ELO circuit): consent-by-listing PvP duels on the
-- audited casino:pvp taxed transfer; the rating is pure status. duel_elo/duel_limit are
-- DIRECT-SQL columns (never in the positional persist — clobber-safe, absolute writes).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS duel_elo INT NOT NULL DEFAULT 1000;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS duel_limit INT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS duel_at TIMESTAMPTZ;
  -- challenger cooldown (direct-SQL col)
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS duel_wins INT NOT NULL DEFAULT 0;
 -- lifetime legend (survives death)
-- the duel log: ACCOUNT-pair keyed for the anti-Sybil K-diminishing (a fresh alt street doesn't
-- reset the pair); no character_id → outside the estate wipe + DISPOSITION guard by construction.
CREATE TABLE IF NOT EXISTS duels (
  id TEXT PRIMARY KEY,
  account_a TEXT NOT NULL,           -- sorted pair (a < b)
  account_b TEXT NOT NULL,
  winner_account TEXT NOT NULL,
  day INT NOT NULL,                  -- dayOf() at the duel (the per-day pair diminishing window)
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE duels ALTER COLUMN account_a TYPE TEXT;
 -- the account-id unification (see eth_vault)
ALTER TABLE duels ALTER COLUMN account_b TYPE TEXT;

ALTER TABLE duels ALTER COLUMN winner_account TYPE TEXT;

CREATE INDEX IF NOT EXISTS ix_duels_pair_day ON duels (account_a, account_b, day);
-- event_results already has one. The retention writes are append-at-the-right-edge (at ≈ now()), which
-- is the cheapest btree maintenance there is.
CREATE INDEX IF NOT EXISTS ix_telemetry_at ON telemetry (at);

CREATE INDEX IF NOT EXISTS ix_chat_at ON chat_messages (at);

CREATE INDEX IF NOT EXISTS ix_dm_at ON dm_messages (at);

CREATE INDEX IF NOT EXISTS ix_duels_at ON duels (at);

CREATE INDEX IF NOT EXISTS ix_idempotency_created ON idempotency (created_at);

-- CLUE SCROLLS (slate #4 — the RuneScape treasure trail): a rare crime drop starts a multi-step
-- riddle hunt derived from the §7.11 seed; the final dig opens a CASKET (a bounded cash faucet).
-- One active scroll per street; it DIES with the street (DISPOSITION: wiped).
CREATE TABLE IF NOT EXISTS clue_scrolls (
  character_id TEXT PRIMARY KEY REFERENCES characters(id),
  salt TEXT NOT NULL,                -- the deterministic seed for every step of THIS hunt
  step INT NOT NULL DEFAULT 1,
  steps INT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE characters ADD COLUMN IF NOT EXISTS clue_at TIMESTAMPTZ;
      -- post-casket drop cooldown (direct-SQL col)
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS caskets INT NOT NULL DEFAULT 0;
-- are settled all-or-nothing as an `estate:staff` $OMR burn. Unpaid past the walk window the staff
-- WALK (rows deleted, arrears cleared — you stiffed them, they left; rehire from scratch).
CREATE TABLE IF NOT EXISTS estate_staff (
  account_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  hired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, staff_id)
);

ALTER TABLE estates ADD COLUMN IF NOT EXISTS staff_paid_at TIMESTAMPTZ;
  -- the household wage clock
ALTER TABLE estates ADD COLUMN IF NOT EXISTS gala_until TIMESTAMPTZ;
     -- the live gala window
ALTER TABLE estates ADD COLUMN IF NOT EXISTS galas_hosted INT NOT NULL DEFAULT 0;

ALTER TABLE estates ADD COLUMN IF NOT EXISTS gala_best INT NOT NULL DEFAULT 0;
 -- biggest turnout (status)
-- THE GALA's guest list: one attendance per guest per gala (the gala is keyed by its window end).
-- Account-level both sides (pure status, survives death); guest name snapshotted (the chat pattern).
CREATE TABLE IF NOT EXISTS gala_guests (
  host_account TEXT NOT NULL,
  guest_account TEXT NOT NULL,
  gala_key TIMESTAMPTZ NOT NULL,     -- = the gala's gala_until (identifies the party)
  guest_name TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (host_account, guest_account, gala_key)
);

CREATE INDEX IF NOT EXISTS ix_gala_guests_host ON gala_guests (host_account, gala_key);
CREATE INDEX IF NOT EXISTS ix_gala_guests_at ON gala_guests (at);
-- the rest FORFEIT to the street-tax pool (commission:forfeit). Rows survive dissolution (the escrow
-- must settle — a dead family's deposit forfeits, the dead-funder precedent).
CREATE TABLE IF NOT EXISTS commission_proposals (
  week INT NOT NULL,
  gang_id TEXT NOT NULL,                 -- gangs.id is TEXT; this was the ONE uuid gang_id (see eth_vault)
  decree TEXT NOT NULL,
  deposit NUMERIC NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- open | refunded | forfeited
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, gang_id)
);

ALTER TABLE commission_proposals ALTER COLUMN gang_id TYPE TEXT;
-- the audits' standing rule). House loans are normal `loans` rows with lender_character='HOUSE'
-- (the bounty_contributors sentinel precedent — every characters JOIN naturally excludes them).
CREATE TABLE IF NOT EXISTS loan_house (
  id INT PRIMARY KEY CHECK (id = 1),
  pool NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO loan_house (id, pool) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
-- pots). Rake is carved from the pot (casino:ring:take — half → street tax, half burns, the
-- audited casino:pvp split). A dead player's stack burns (casino:ring:death, the dead-funder rule).
CREATE TABLE IF NOT EXISTS poker_tables (
  id TEXT PRIMARY KEY,
  bb INT NOT NULL,                     -- the table stake (everyone antes the big blind — ante poker)
  street TEXT,                         -- NULL = no live hand | preflop | flop | turn | river
  deck TEXT,                           -- JSON [[rank,suit],…] — the undealt remainder
  board TEXT,                          -- JSON [[rank,suit],…] — community cards
  pot NUMERIC NOT NULL DEFAULT 0,
  current_bet NUMERIC NOT NULL DEFAULT 0,
  acting_seat INT,
  act_deadline TIMESTAMPTZ,
  hand_no INT NOT NULL DEFAULT 0,
  last_result TEXT,                    -- JSON summary of the last hand (public — shown at the rail)
  last_action_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS poker_ring_seats (
  table_id TEXT NOT NULL,
  seat INT NOT NULL,
  character_id TEXT NOT NULL,
  name TEXT NOT NULL,                  -- snapshot (the chat pattern)
  stack NUMERIC NOT NULL,
  hole TEXT,                           -- JSON [[rank,suit],[rank,suit]] — REDACTED from every other seat
  in_hand BOOLEAN NOT NULL DEFAULT false,
  bet_street NUMERIC NOT NULL DEFAULT 0,
  acted BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (table_id, seat)
);

CREATE INDEX IF NOT EXISTS ix_ring_seats_char ON poker_ring_seats (character_id);

-- THE BRACKET (multi-table elimination): the existing tournament escrow, run in ROUNDS of heats.
ALTER TABLE poker_tournaments ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'showdown';

ALTER TABLE poker_tournaments ADD COLUMN IF NOT EXISTS round INT NOT NULL DEFAULT 0;

ALTER TABLE poker_tournaments ADD COLUMN IF NOT EXISTS next_round_at TIMESTAMPTZ;

ALTER TABLE poker_entries ADD COLUMN IF NOT EXISTS eliminated BOOLEAN NOT NULL DEFAULT false;

-- ── DUELS TIER-4 DEEPENING (design omerta-tier1-deepening-design.md §1) ──
-- duel_style: the chosen weapon stance (direct-SQL, off the positional persist — clobber-safe).
-- duel_titles: lifetime season championships (account-level → survives death, the boxing-belt legend).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS duel_style TEXT;
   -- brawler | gunslinger | fencer (NULL = no stance yet)
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS duel_titles INT NOT NULL DEFAULT 0;
-- book value (NOT a §10.4 currency — the Port contraband twin; fenced via heist:fence, loot-able on a
-- fire-kill). heists_pulled: lifetime successful heists (account-level → survives death, the crew legend).
ALTER TABLE crew_heist_members ADD COLUMN IF NOT EXISTS cased BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE crew_heist_members ADD COLUMN IF NOT EXISTS hired BOOLEAN NOT NULL DEFAULT false;
-- is an attackable outfit. war_pool is a strength/loot reservoir (NPC gangs only, regen-bounded — NOT a
-- §10.4 bucket, the world strength precedent); family_war is the account-level blood-war status legend.
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS war_pool NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS war_pool_at TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS family_raid_at TIMESTAMPTZ;
 -- per-attacker blood-war raid cooldown
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS family_war NUMERIC NOT NULL DEFAULT 0;
 -- lifetime loot from NPC families (status, survives death)
-- THE MANHUNT (blood war step three): an NPC family remembers a raider who escaped the scene counter and
-- sends someone after them later (a worker-resolved, shield-honouring hospitalization). One pending per family.
CREATE TABLE IF NOT EXISTS family_aggro (
  gang_id TEXT PRIMARY KEY,
  target_character TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL
);
-- accrues on landed raids during the window; a win is STATUS ONLY (account_persistent.family_wars_won).
-- §10.4: the only value flow is the EXISTING gang:war treasury sink at declaration — no spoils, no faucet.
CREATE TABLE IF NOT EXISTS npc_wars (
  attacker_gang TEXT NOT NULL,
  npc_gang TEXT NOT NULL,
  score INT NOT NULL DEFAULT 0,
  ends_at TIMESTAMPTZ NOT NULL,
  declared_by TEXT NOT NULL,        -- the character who declared (resolves to the account for the win trophy)
  resolved BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (attacker_gang, npc_gang)
);

CREATE INDEX IF NOT EXISTS ix_npc_wars_ends ON npc_wars (ends_at) WHERE NOT resolved;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS family_wars_won INT NOT NULL DEFAULT 0;
-- family (it runs one campaign at a time); a target can't be piled on by two at once (picker excludes a
-- live incoming aggression) and gets gangs.npc_aggro_until peace after one lapses (the per-target cooldown).
CREATE TABLE IF NOT EXISTS npc_aggression (
  npc_gang TEXT PRIMARY KEY,
  target_gang TEXT NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  next_strike_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_npc_aggression_target ON npc_aggression (target_gang);

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS npc_aggro_until TIMESTAMPTZ;
-- family HOLD it as a vassal paying bounded tribute to the treasury (the World-frontier pattern on families).
-- held_by_gang is the CONQUEROR's gang id on the NPC family row; contestable by re-routing.
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS held_by_gang TEXT;
        -- which player family holds this NPC family (NULL = unheld)
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS held_since TIMESTAMPTZ;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS tribute_at TIMESTAMPTZ;
   -- lazy conquest-tribute clock
ALTER TABLE crew_heists ADD COLUMN IF NOT EXISTS fenced BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS heist_loot NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS heists_pulled INT NOT NULL DEFAULT 0;

-- ── CLUE SCROLLS TIER-4 DEEPENING (design omerta-tier1-deepening-design.md §3) ──
-- tier: the trail tier rolled at drop (easy→master) — sets the step count, casket band, relic rarity.
ALTER TABLE clue_scrolls ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'easy';

-- ── SOVEREIGNTY TIER-4 DEEPENING (design omerta-tier1-deepening-design.md §5) ──
-- income_at: the lazy income clock (a held stronghold yields tribute to the treasury, the territory pattern).
ALTER TABLE sov_structures ADD COLUMN IF NOT EXISTS income_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- ── SOLDIERS TIER-4 DEEPENING (design omerta-tier1-deepening-design.md §6) ──
-- soldiers_led: lifetime successful jobs led with an assigned soldier (account-level → survives death,
-- the commander legend). Bumped in game.js soldierResult on a successful assist.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS soldiers_led INT NOT NULL DEFAULT 0;
-- in cook/collect/accrual; written by direct SQL → clobber-safe). product_moved: lifetime GROSS product
-- moved (account-level → survives death, the KINGPIN legend — pure status, outside §10.4).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS lab_purity INT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS lab_yield INT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS lab_stealth INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS product_moved NUMERIC NOT NULL DEFAULT 0;
-- tycoon_earned: lifetime racket + front income earned (account-level → survives death, THE TYCOON
-- legend — pure status, outside §10.4; the racket:income cash still rides its ledgered faucet).
ALTER TABLE character_rackets ADD COLUMN IF NOT EXISTS level INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS tycoon_earned NUMERIC NOT NULL DEFAULT 0;
-- rides its §10.4 sink. (The Architect crown is derived at read from the skyline — no cross-account
-- write under the megaprojects singleton lock, so no deadlock surface.)
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS monument_built NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS monument_built NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS season_monument_built NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS season_cartel_damage NUMERIC NOT NULL DEFAULT 0;
-- → survives death; honor itself dies with the street + echoes 25% to the heir). Pure STATUS — the honor
-- legend axis. Bumped in honor.js:bumpHonor (the account is held under the caller's char lock).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS honor_peak NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS honor_low NUMERIC NOT NULL DEFAULT 0;

-- ── CONVOYS TIER-4 DEEPENING (design omerta-tier3-deepening-design.md §Convoys) ──
-- THE TEAMSTER / THE HIGHWAYMAN legends: lifetime value delivered clean / hijacked off the roads
-- (account-level → survive death, the port-smuggled precedent; pure STATUS, outside §10.4).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS freight_delivered NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS freight_hijacked NUMERIC NOT NULL DEFAULT 0;

-- THE RIG: one buyable hauler per character (armor→guard-def, engine→transit); dies with the street.
CREATE TABLE IF NOT EXISTS rigs (
  character_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  armor_lvl INT NOT NULL DEFAULT 0,
  engine_lvl INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- the weekly Road Boss / Teamster-of-the-Week contest log (account-keyed → survives death; worker-swept ~8d).
CREATE TABLE IF NOT EXISTS convoy_hauls (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value NUMERIC NOT NULL DEFAULT 0,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_convoy_hauls_win ON convoy_hauls (kind, at);

CREATE INDEX IF NOT EXISTS ix_convoy_hauls_acct ON convoy_hauls (account_id, at);
-- route_key namespaces the loop: 'convoy:<origin>:<dest>' (a directional land lane) / 'port:<routeId>'
-- (a sea route). EMISSION-SAFE (raises convoy ambush exposure / port interdiction only). Dies with the street.
CREATE TABLE IF NOT EXISTS route_notoriety (
  character_id TEXT NOT NULL,
  route_key TEXT NOT NULL,
  notoriety NUMERIC NOT NULL DEFAULT 0,
  noted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (character_id, route_key)
);

-- THE UNDERWRITER (Reserve Bond Tier-4): the earn-in-game backer-prestige axis. pledged_omr is a
-- $OMR-burn-fed account legend (survives death, ranked); bond_charter is the sequential cosmetic seal.
-- Both written by DIRECT SQL only (OFF persistAccount's positional list — the pledged-columns discipline).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS pledged_omr NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS bond_charter INT NOT NULL DEFAULT 0;

-- THE PATRON PROGRAM (Store Tier-4): patron_spent is the lifetime ETH-equivalent contribution meter
-- (bumped only on REAL contributions — a txHash'd ETH purchase or a PLEX burn; status, survives death);
-- pass_seasons is the Ledger prestige (lifetime tracks completed). Both DIRECT SQL only (OFF persistAccount).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS patron_spent NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS pass_seasons INT NOT NULL DEFAULT 0;

-- BUSINESS EMPIRE Tier-4: THE LAUNDERER legend (lifetime cash washed through own fronts; survives death,
-- account-level, OFF persistAccount → clobber-safe) + per-front SPECIALIZATION (build-identity, dies with
-- the street via the businesses estate wipe) + the hostile-takeover per-front cooldown.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS laundered_lifetime NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS spec TEXT;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS spec_at TIMESTAMPTZ;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS takeover_cd_until TIMESTAMPTZ;

-- THE COMMISSION Tier-4: THE STATESMAN (lifetime political capital, survives death, ranked; DIRECT SQL
-- only, OFF persistAccount → clobber-safe) + THE OVERRIDE (seated floor families override the head veto).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS statecraft NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE commission_proposals ADD COLUMN IF NOT EXISTS proposer_account TEXT;
 -- bumps this account's statecraft on ENACT
CREATE TABLE IF NOT EXISTS commission_overrides (
  week INT NOT NULL, gang_id TEXT NOT NULL, PRIMARY KEY (week, gang_id)
);

-- THE ESTATE & AUCTION HOUSE Tier-4: THE COLLECTOR legend (lifetime + this-season $OMR sunk into
-- prestige — status, survives death; DIRECT SQL only, OFF persistAccount → clobber-safe; NUMERIC += pg-mem-safe)
-- + the PLAYER-CONSIGNMENT resale market (a $OMR bidder→seller transfer with a house TAKE that BURNS).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS prestige_sunk NUMERIC NOT NULL DEFAULT 0;
 -- lifetime $OMR sunk into estate+auction prestige (Collector legend)
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS season_sunk NUMERIC NOT NULL DEFAULT 0;
   -- this-season prestige spend (Patron crown; reset in runSeasonRollover)
ALTER TABLE auction_wins ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT false;
           -- the trophy is on the block (no double-list; the consignment escrow discipline)
CREATE TABLE IF NOT EXISTS auction_consignments (
  id TEXT PRIMARY KEY,                       -- app-generated (crypto.randomUUID)
  seller_account TEXT NOT NULL,
  trophy_lot_id TEXT NOT NULL,               -- the auction_wins.lot_id being resold (unique per historical lot)
  archetype TEXT NOT NULL,
  name TEXT NOT NULL,
  serial TEXT NOT NULL,
  reserve NUMERIC NOT NULL,
  current_bid NUMERIC NOT NULL DEFAULT 0,    -- on status='live' rows this IS the $OMR escrow (added to omrBuckets)
  bidder TEXT,                               -- account_id of the standing top bidder
  status TEXT NOT NULL DEFAULT 'live',       -- 'live' | 'sold' | 'unsold' | 'cancelled'
  closes_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_consign_live ON auction_consignments (status, closes_at);

CREATE INDEX IF NOT EXISTS ix_consign_seller ON auction_consignments (seller_account);
-- one player's spam cannot spend another's budget. Only NEGATIVE answers need storing: a positive
-- follow marks the task claimed forever, and a paid share is marked paid — neither is ever re-asked.
CREATE TABLE IF NOT EXISTS x_checks (
  account_id TEXT NOT NULL,
  kind       TEXT NOT NULL,               -- 'follow' | 'post'
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, kind)
);
-- the redemption window's per-account rolling-24h cap (the D3 wash-bucket pattern, on the account).
-- Direct-SQL columns: absent from persistAccount's positional UPDATE, so they cannot be clobbered.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS exchange_used NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS exchange_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS exchange_pool (
  id INT PRIMARY KEY,
  balance NUMERIC NOT NULL DEFAULT 0,        -- cash available to pay redemptions
  lifetime_funded NUMERIC NOT NULL DEFAULT 0,
  lifetime_paid NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO exchange_pool (id) VALUES (1) ON CONFLICT DO NOTHING;

-- THE FAMILY YIELD. What individual staking rewards and personal RWA dividends are repurposed into:
-- a pot distributed to the top families by standing, so family politics carries a real economic
-- prize and OMR has a reason to be held by an organisation rather than sold by a person.
CREATE TABLE IF NOT EXISTS family_yield_pool (
  id INT PRIMARY KEY,
  balance NUMERIC NOT NULL DEFAULT 0,        -- soft $OMR awaiting distribution
  lifetime_funded NUMERIC NOT NULL DEFAULT 0,
  lifetime_paid NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO family_yield_pool (id) VALUES (1) ON CONFLICT DO NOTHING;
-- quiet market. Recorded alongside pol/dev; the same ETH also lands in rwa_revenue (source='bond'),
-- which is what the buy bot actually draws on, so `bond ETH split == principal` reconciles.
ALTER TABLE bond_reserve ADD COLUMN IF NOT EXISTS rwa_eth NUMERIC NOT NULL DEFAULT 0;
-- a simulate books the episode but NO revenue, so a comp can never fabricate float backing (the
-- store/bond txHash discipline).
CREATE TABLE IF NOT EXISTS sell_tax_events (
  ref TEXT PRIMARY KEY,                       -- the log key (txHash:logIndex on-chain; a mod ref off it)
  omr_taxed NUMERIC NOT NULL,                 -- OMR the contract carved out of the sell
  price_omr_per_eth NUMERIC NOT NULL,         -- what it was valued at (the TWAP the bot realized)
  gross_eth NUMERIC NOT NULL,                 -- omr_taxed / price
  dev_eth NUMERIC NOT NULL DEFAULT 0,
  rwa_eth NUMERIC NOT NULL DEFAULT 0,         -- mirrored into rwa_revenue (source='tax') when real
  lp_eth NUMERIC NOT NULL DEFAULT 0,
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- on-chain log; a mod/QA simulate records the episode and books NO revenue (the anti-fabrication
-- gate — "the treasury received this much" must never be assertable by a QA call).
CREATE TABLE IF NOT EXISTS bank_revenue (
  source TEXT NOT NULL,                       -- 'harvest' (the waterfall id it reconciles against)
  ref TEXT NOT NULL,                          -- the log key (txHash:logIndex on-chain)
  asset TEXT NOT NULL,                        -- the underlying the fee was taken in ('USDC', 'WETH')
  amount NUMERIC NOT NULL DEFAULT 0,          -- in whole units of `asset`, NOT wei and NOT ETH
  payer TEXT,                                 -- the position whose harvest was billed (informational)
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref)
);
-- The pool's books. `balance` is bought-but-not-yet-distributed; the two totals are lifetime, and
-- `runBankInvariants` reconciles all three against the row-level tables below in both directions.
CREATE TABLE IF NOT EXISTS bank_city_pool (
  id            INT PRIMARY KEY DEFAULT 1,
  balance       NUMERIC NOT NULL DEFAULT 0,
  bought_total  NUMERIC NOT NULL DEFAULT 0,
  paid_total    NUMERIC NOT NULL DEFAULT 0
);

-- Each market buy of $OMR made with protocol profit. `real` is the anti-fabrication gate: a comp or
-- QA call records the episode and books ZERO spend, because fabricated revenue would let the pool
-- distribute $OMR that no hard token stands behind.
CREATE TABLE IF NOT EXISTS bank_buys (
  ref         TEXT PRIMARY KEY,                 -- the log key; idempotent on re-delivery
  asset       TEXT NOT NULL,                    -- what was spent ('USDC', 'WETH') — NOT wei
  spent       NUMERIC NOT NULL DEFAULT 0,
  omr_bought  NUMERIC NOT NULL DEFAULT 0,
  tx_hash     TEXT,
  real        BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One published distribution. UNIQUE on the window is the idempotency backstop that makes a worker
-- sweep safe to run every tick: a second pass over the same days is a no-op, never a second payout.
CREATE TABLE IF NOT EXISTS bank_epochs (
  id          TEXT PRIMARY KEY,
  start_day   INT NOT NULL,
  end_day     INT NOT NULL,
  pool_omr    NUMERIC NOT NULL DEFAULT 0,       -- the pot this epoch had to share
  total_score NUMERIC NOT NULL DEFAULT 0,
  players     INT NOT NULL DEFAULT 0,
  paid_omr    NUMERIC NOT NULL DEFAULT 0,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (start_day, end_day)
);

-- Who received what, and the score it was computed from — so any player can audit their own share
-- and anyone can audit the distribution.
CREATE TABLE IF NOT EXISTS bank_payouts (
  epoch_id   TEXT NOT NULL,
  account_id TEXT NOT NULL,
  score      NUMERIC NOT NULL DEFAULT 0,
  omr        NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (epoch_id, account_id)
);

CREATE INDEX IF NOT EXISTS ix_bank_payouts_account ON bank_payouts(account_id);
-- currency: zero transactions rows, zero §10.4 surface. Dies with the street (runEstate wipe)
-- with a MASTERY.HEIR_KEEP_BPS echo to the heir — the founder-signed death rule.
CREATE TABLE IF NOT EXISTS masteries (
  character_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  xp NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, track_id)
);

-- The lifetime legend — account-level, survives death whole (the hitman-rep/season-kills duality:
-- the street's LEVEL is the contestable face, the bloodline's lifetime XP is the monument).
-- Status only: rank titles + the leaderboard, zero gameplay power.
CREATE TABLE IF NOT EXISTS mastery_legend (
  account_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  xp NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, track_id)
);

-- THE TRADES step two: the level-50 trait choice (one of two per track, permanent, dies with the
-- street — the estate wipes it; the DYNAST trait is read at the estate BEFORE the wipe to deepen
-- that track's heir echo). Pure status/modifier state — never a currency.
CREATE TABLE IF NOT EXISTS character_traits (
  character_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  trait_id TEXT NOT NULL,
  PRIMARY KEY (character_id, track_id)
);

-- PATHS v2: the career-switch cooldown clock (direct-SQL column, off persistCharacter's positional
-- UPDATE — the respec_at pattern). XP-rate arbitrage (home ×1.5 / rival ×0.6) made the 25 $OMR burn
-- too cheap a throttle on its own.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS path_at TIMESTAMPTZ;

-- THE TRADES step four (stats by use): the rolling daily token bucket metering use-trained stat
-- points (the D3 wash / port supply pattern — used decays continuously over 24h). Direct-SQL
-- columns, off persistCharacter's positional UPDATE.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS statuse_used NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS statuse_at TIMESTAMPTZ;

-- THE REGIMEN (omerta-training-expansion-design.md): five trainable DISCIPLINES beyond the three
-- core stats, each ONE named touchpoint. XP is not a currency (zero §10.4 surface); trained on the
-- SAME gym cooldown clock as the core stats (breadth, never rate). DIES WITH THE STREET.
CREATE TABLE IF NOT EXISTS character_disciplines (
  character_id TEXT NOT NULL,
  discipline TEXT NOT NULL,
  xp INT NOT NULL DEFAULT 0,
  PRIMARY KEY (character_id, discipline)
);

-- the NPC trainer drills — one per fixture per day (seed-drawn), claimed once. Progress is READ
-- from daily_progress.counters (zero new counting surface). Dies with the street.
CREATE TABLE IF NOT EXISTS npc_drills (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  npc TEXT NOT NULL,
  PRIMARY KEY (character_id, day, npc)
);
-- counters when the legwork stop opens so the required action is verified as a DELTA. Dies with
-- the street (estate wipe) — the heir draws fresh work.
CREATE TABLE IF NOT EXISTS hustles (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  step INT NOT NULL DEFAULT 0,
  baseline TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (character_id, day)
);

-- PEN step six: the daily yard-character conversation — once per (inmate, day). Dies with the
-- street (estate wipe); the seed-drawn cast lives in PEN.YARD_CAST (rules tail).
CREATE TABLE IF NOT EXISTS pen_talks (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  PRIMARY KEY (character_id, day)
);
-- once-ever bound is what caps the career: cash faucet at its lifetime total per account), so this
-- table is NEVER estate-wiped (the first_week/onboard posture).
CREATE TABLE IF NOT EXISTS career_claims (
  account_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (account_id, task_id)
);

ALTER TABLE career_claims ALTER COLUMN account_id TYPE TEXT;
-- posture; no character_id column, so the estate wipe never touches it by construction). It records
-- ONLY acts whose existing notify already NAMES the aggressor to the victim — the info-economy rule.
CREATE TABLE IF NOT EXISTS rival_events (
  id UUID PRIMARY KEY,                             -- a row id, not an account id — stays UUID
  victim_account TEXT NOT NULL,
  aggressor_account TEXT NOT NULL,
  kind TEXT NOT NULL,                              -- jump | shakedown | rob | car_theft | takeover | kill
  detail JSONB NOT NULL DEFAULT '{}',
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE rival_events ALTER COLUMN victim_account TYPE TEXT;
 -- the account-id unification (see eth_vault)
ALTER TABLE rival_events ALTER COLUMN aggressor_account TYPE TEXT;

CREATE INDEX IF NOT EXISTS ix_rival_events_victim ON rival_events (victim_account, at DESC);

-- the mirror of the above: loadOwned reads MY outgoing strikes on every authed request (the coach's
-- "have you answered them" fold), so the aggressor side needs its own index or that is a seq scan
-- on the hottest function in the game.
CREATE INDEX IF NOT EXISTS ix_rival_events_aggressor ON rival_events (aggressor_account, at DESC);

-- the victim's car-theft shield: a player loses at most ONE car per window to theft, however many
-- thieves try (direct-SQL under the withTwoCharacters victim lock — outside persistCharacter's list)
ALTER TABLE characters ADD COLUMN IF NOT EXISTS car_stolen_at TIMESTAMPTZ;

-- STREET WAR step two: the trunk-robbery + sabotage victim shields (one landed robbery / one landed
-- sabotage per victim per window, however many attackers try — the car_stolen_at posture; direct
-- SQL on the locked victim row, outside persistCharacter's positional list)
ALTER TABLE characters ADD COLUMN IF NOT EXISTS trunk_robbed_at TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS sabotaged_at TIMESTAMPTZ;
-- how: 'met' (any completed two-party action), 'intel' (a tap/dossier), 'called' (they rang you
-- first — a caller reveals their own number).
CREATE TABLE IF NOT EXISTS contacts (
  owner_account TEXT NOT NULL,
  contact_account TEXT NOT NULL,
  how TEXT NOT NULL,
  -- STREET LIFE step two: how many of THEIR jobs you have finished. This is the relationship, and
  -- it is what makes a contact's requests grow — a resident who has watched you deliver six times
  -- asks for a bigger load and pays for it. Account-keyed like the row it sits on, so the standing
  -- survives death: the heir inherits a made relationship, not a cold call.
  jobs INT NOT NULL DEFAULT 0,
  met_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_account, contact_account)
);

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS jobs INT NOT NULL DEFAULT 0;

-- Observations are account-owned, character-specific snapshots. Reading a board never updates them.
CREATE TABLE IF NOT EXISTS player_intel (
  owner_account TEXT NOT NULL,
  target_character TEXT NOT NULL,
  facts JSONB NOT NULL,
  source TEXT NOT NULL,
  source_name TEXT,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  learned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_account, target_character)
);

-- migration seed: pre-gate DM threads mean both parties already have each other's line
INSERT INTO contacts (owner_account, contact_account, how)
  SELECT DISTINCT from_account::text, to_account::text, 'called' FROM dm_messages ON CONFLICT DO NOTHING;

INSERT INTO contacts (owner_account, contact_account, how)
  SELECT DISTINCT to_account::text, from_account::text, 'called' FROM dm_messages ON CONFLICT DO NOTHING;

-- WORD ON THE STREET: per-district daily tasks; accept snapshots the daily counters (the hustle
-- baseline rule — stockpiled morning work can't pre-pay a task). Dies with the street.
CREATE TABLE IF NOT EXISTS corner_jobs (
  character_id TEXT NOT NULL,
  day INT NOT NULL,
  district TEXT NOT NULL,
  slot INT NOT NULL,
  baseline TEXT NOT NULL,
  claimed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (character_id, day, district, slot)
);
-- proves the work), at most one step a day, so a chain is genuinely three days of showing up.
-- Dies with the street: the corner does not remember a dead man's half-finished week.
CREATE TABLE IF NOT EXISTS corner_chains (
  character_id TEXT NOT NULL,
  district TEXT NOT NULL,
  step INT NOT NULL DEFAULT 0,
  last_day INT,                                   -- the day the last step landed (one step per day)
  started_day INT NOT NULL,
  PRIMARY KEY (character_id, district)
);

-- THE CALL: one open request per street from an NPC contact (freight run / come-see-me), paid from
-- the CONTACT'S OWN cash (recycle-only — the population step-two rule). Dies with the street.
CREATE TABLE IF NOT EXISTS contact_calls (
  character_id TEXT PRIMARY KEY,
  npc_character TEXT NOT NULL,
  kind TEXT NOT NULL,
  good_id TEXT,
  qty INT,
  district TEXT NOT NULL,
  pay NUMERIC NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
-- always equal posted − paid − takes − refunded − death − loot, exactly like the market's.
-- Visible to whoever holds the poster's NUMBER (the black book is what makes it reachable).
CREATE TABLE IF NOT EXISTS favors (
  id TEXT PRIMARY KEY,
  poster_character TEXT NOT NULL,
  good_id TEXT NOT NULL,
  qty INT NOT NULL,
  pay NUMERIC NOT NULL,                             -- escrowed at post; the runner nets pay − take
  district TEXT NOT NULL,                           -- where the goods are wanted (the runner must stand there)
  status TEXT NOT NULL DEFAULT 'open',              -- open | filled | cancelled | expired
  runner_character TEXT,                            -- who ran it (NULL while open)
  note TEXT,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_favors_open ON favors (status, expires_at);

CREATE INDEX IF NOT EXISTS ix_favors_poster ON favors (poster_character);
-- ticks and crashes, the materialize discipline). Pure STATUS — no currency moves, no §10.4 surface;
-- nothing is reset or seized, which is the call that keeps this shippable into a thin alpha.
CREATE TABLE IF NOT EXISTS season_records (
  season INT PRIMARY KEY,
  mod_id TEXT,                        -- which SEASON_MODS twist ran
  champion_account TEXT,              -- the individual: highest City Standing when the books closed
  champion_name TEXT, champion_standing INT,
  family_gang TEXT,                   -- the family: most core districts held (tiebreak season standing)
  family_name TEXT, family_tag TEXT, family_districts INT,
  crowned BOOLEAN NOT NULL DEFAULT false,   -- the claim latch (see recordReckoning)
  decompressed BOOLEAN NOT NULL DEFAULT false, -- per-season decompression latch (applySeasonDecompression)
  duel_champion_awarded BOOLEAN NOT NULL DEFAULT false, -- per-season duel champion latch
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE season_records ADD COLUMN IF NOT EXISTS decompressed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE season_records ADD COLUMN IF NOT EXISTS duel_champion_awarded BOOLEAN NOT NULL DEFAULT false;
-- Standing, so counting it back into City Standing would be a self-reinforcing loop on the very
-- metric that picked the winner.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS season_crowns INT NOT NULL DEFAULT 0;
-- gets neither side and is exactly today's family, so nothing existing breaks. charter_at stamps the
-- last change for the cooldown; free the first time, then a $OMR sink from the family reserve.
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS charter TEXT;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS charter_at TIMESTAMPTZ;

-- THE MORNING PAPER: when this street last FOLDED the while-you-were-gone digest (the paper reads
-- everything since this mark; a fresh street reads the last day). Stamped by direct SQL under the
-- character lock — outside persistCharacter's positional list (the active_at posture).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS paper_at TIMESTAMPTZ;
-- dynasty_marriages / dm_blocks, and outside the estate wipe + the migrate DISPOSITION guard by
-- construction. Status + coordination only: NO treasury, NO turf, NO escrow → zero §10.4 surface.
CREATE TABLE IF NOT EXISTS crews (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  leader_account TEXT NOT NULL,             -- the boss; on leave the oldest member succeeds (removeMember shape)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS crew_members (
  crew_id TEXT NOT NULL,
  account_id TEXT PRIMARY KEY,              -- one crew per account (the PK is the cap enforcement)
  name TEXT NOT NULL,                       -- snapshot for display (survives rename/death, the chat/gang pattern)
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_crew_members_crew ON crew_members (crew_id);

-- pending invites: a leader/member offers, the named account accepts. TTL-swept by the worker.
CREATE TABLE IF NOT EXISTS crew_invites (
  crew_id TEXT NOT NULL,
  account_id TEXT NOT NULL,                 -- the invited player's account
  from_name TEXT NOT NULL,                  -- who sent it (display)
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (crew_id, account_id)
);

CREATE INDEX IF NOT EXISTS ix_crew_invites_acct ON crew_invites (account_id);

-- THE ROLODEX step two — the crew RECRUITING flag (the push half: a crew advertises on the discovery
-- board) + join REQUESTS (the invite twin: a solo player asks, the leader accepts). Account-keyed →
-- survives death, outside the estate wipe by construction. Status/coordination only, zero §10.4.
ALTER TABLE crews ADD COLUMN IF NOT EXISTS recruiting BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE crews ADD COLUMN IF NOT EXISTS recruiting_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS crew_requests (
  crew_id TEXT NOT NULL,
  account_id TEXT NOT NULL,                  -- the player asking to join
  from_name TEXT NOT NULL,                   -- who asked (display snapshot)
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (crew_id, account_id)
);

CREATE INDEX IF NOT EXISTS ix_crew_requests_crew ON crew_requests (crew_id);
-- heir keeps the family's seasons); pure STATUS, zero §10.4. Written under the char lock in
-- runSeasonRollover, idempotent on the PK.
CREATE TABLE IF NOT EXISTS season_recaps (
  account_id TEXT NOT NULL,
  season INT NOT NULL,
  level INT NOT NULL,
  kills INT NOT NULL DEFAULT 0,
  prestige_gained INT NOT NULL DEFAULT 0,
  title TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, season)
);
-- the account legend, so the delta still works), and outside the estate wipe by construction (no
-- character_id). PURE STATUS — no currency, no §10.4 surface; the reward is a rotating title only.
CREATE TABLE IF NOT EXISTS weekly_bulletin (
  account_id TEXT NOT NULL,
  week INT NOT NULL,
  snapshot NUMERIC NOT NULL DEFAULT 0,
  claimed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (account_id, week)
);
-- on an `honor` night the row is born settled (the title landed at answer time — no cash). Character-keyed
-- → joined the estate wipe (a dead answerer isn't paid). The worker prunes rows past the backfill window.
CREATE TABLE IF NOT EXISTS primetime_rally (
  day INT NOT NULL,
  character_id TEXT NOT NULL,
  settled BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (day, character_id)
);

CREATE TABLE IF NOT EXISTS primetime_siege_targets (
  day INT PRIMARY KEY,
  target INT NOT NULL
);

-- HAPPY HOUR (step two) — rounds bought per (night, street). value pays cash per round immediately (no
-- settle); honor bumps gambling mastery XP. Character-keyed → joined the estate wipe; the worker prunes it.
CREATE TABLE IF NOT EXISTS primetime_happy (
  day INT NOT NULL,
  character_id TEXT NOT NULL,
  rounds INT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, character_id)
);
-- so this table adds ZERO §10.4 surface. Account-keyed target (survives their death; the pot is on
-- their CURRENT street, resolved at read). Dies with the crew.
CREATE TABLE IF NOT EXISTS crew_targets (
  crew_id TEXT PRIMARY KEY,
  target_account TEXT NOT NULL,
  target_name TEXT NOT NULL,        -- snapshot for display
  kind TEXT NOT NULL DEFAULT 'kill',
  set_by TEXT NOT NULL,             -- the leader account who called it
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- with the street; a fresh heir isn't looking until they say so. No new table — discovery is READS
-- over characters + a toggle, §10.4-free.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS lfg BOOLEAN NOT NULL DEFAULT false;
-- DISPOSITION guard by construction — no character_id column). One objective per (crew, week).
-- §10.4: ONE bounded cash faucet `crew:objective` (once per week per member, only on completion).
CREATE TABLE IF NOT EXISTS crew_objectives (
  crew_id TEXT NOT NULL,
  week INT NOT NULL,                        -- floor(dayOf()/7) — the week this goal belongs to
  kind TEXT NOT NULL,                       -- crimes | kills | earn (drawn deterministically at materialize)
  target INT NOT NULL,                      -- kind base × crew size at materialize (a bigger crew, a bigger goal)
  progress INT NOT NULL DEFAULT 0,          -- combined crew progress (= Σ member contributions)
  done BOOLEAN NOT NULL DEFAULT false,      -- crossed the target; the completion ping fired once
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (crew_id, week)
);

-- per-member contribution + claim ledger (the "what your crew did" texture + once-per-member claim gate)
CREATE TABLE IF NOT EXISTS crew_objective_progress (
  crew_id TEXT NOT NULL,
  week INT NOT NULL,
  account_id TEXT NOT NULL,
  n INT NOT NULL DEFAULT 0,                 -- this member's contribution to the goal
  claimed BOOLEAN NOT NULL DEFAULT false,   -- collected their cut of a completed objective
  PRIMARY KEY (crew_id, week, account_id)
);

CREATE INDEX IF NOT EXISTS ix_crew_obj_prog ON crew_objective_progress (crew_id, week);

-- Per-account weekly claim latch that survives crew dissolution and prevents crew-hopping double-claims.
CREATE TABLE IF NOT EXISTS crew_objective_claims (
  account_id TEXT NOT NULL,
  week INT NOT NULL,
  crew_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, week)
);

-- a crew legend: how many weekly jobs the crew has cracked (bumped once per objective at completion).
ALTER TABLE crews ADD COLUMN IF NOT EXISTS objectives_done INT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS lfg_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ix_characters_lfg ON characters (lfg) WHERE lfg;
-- is STATUS (proteges_raised — Sybil-proof by the game's own posture); the protégé gets a bounded onboarding
-- cash faucet at level milestones. `seeking_mentor` is the LFG pattern (direct SQL, dies with the street).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS seeking_mentor BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS seeking_mentor_at TIMESTAMPTZ;

-- IDENTITY — a free, player-chosen "about me" blurb (the MySpace-page element; distinct from the paid
-- vanity title sink and the derived honor epithet). Status text, ZERO §10.4. Dies with the street (a new
-- heir writes a new story — no estate-wipe entry needed, the heir is a fresh characters row).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS bio TEXT;

-- THE AHA MOMENT (First Blood) — the scripted first-rival beat. stage 0 none / 1 assigned / 2 settled;
-- aha_rival is the assigned resident's character id, aha_rival_name a snapshot for the coach copy.
-- Dies with the street (a fresh heir gets a fresh beat). Direct-SQL writes → off persistCharacter.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS aha_stage INT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS aha_rival TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS aha_rival_name TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS proteges_raised INT NOT NULL DEFAULT 0;

-- one mentor per protégé, ever (PK on protégé). claimed_mask is the once-ever milestone bitmask.
CREATE TABLE IF NOT EXISTS mentorships (
  protege_account TEXT PRIMARY KEY,
  mentor_account TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  graduated BOOLEAN NOT NULL DEFAULT false,   -- set when the protégé reaches GRADUATE_LVL (mentor legend +1)
  claimed_mask INT NOT NULL DEFAULT 0          -- bit i set = milestone i's protégé cash already paid
);

CREATE INDEX IF NOT EXISTS ix_mentorships_mentor ON mentorships (mentor_account);

-- THE MENTOR step two — the care package cooldown (per protégé). mentorships already exists in prod, so
-- this is an ALTER ... ADD COLUMN IF NOT EXISTS (the outage lesson: never a new inline column on a live table).
ALTER TABLE mentorships ADD COLUMN IF NOT EXISTS gift_at TIMESTAMPTZ;

-- pending offers (the crew-invite pattern) — a veteran offers, the newcomer accepts/declines; swept on TTL.
CREATE TABLE IF NOT EXISTS mentor_offers (
  mentor_account TEXT NOT NULL,
  protege_account TEXT NOT NULL,
  from_name TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mentor_account, protege_account)
);

CREATE INDEX IF NOT EXISTS ix_mentor_offers_protege ON mentor_offers (protege_account);

CREATE INDEX IF NOT EXISTS ix_characters_seeking ON characters (seeking_mentor) WHERE seeking_mentor;

-- THE VOUCH — the symmetric peer bond (you stake your name on someone; if they vouch back it's mutual).
-- ACCOUNT-keyed both sides → SURVIVES DEATH (outside the estate wipe by construction, no character_id). A
-- LOG of endorsements; pure status, no ledger. Fresh CREATE TABLE IF NOT EXISTS → live-DB-safe.
CREATE TABLE IF NOT EXISTS vouches (
  voucher_account TEXT NOT NULL,
  target_account TEXT NOT NULL,
  from_name TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (voucher_account, target_account)
);

CREATE INDEX IF NOT EXISTS ix_vouches_target ON vouches (target_account);
-- (the outage lesson). `login_day` is the day-number (dayOf) of the last claim; `login_streak` the run;
-- `streak_best` the lifetime high-water legend.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS login_streak INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS login_day INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS streak_best INT NOT NULL DEFAULT 0;

-- THE STREAK MILESTONES — the highest run-day milestone awarded (monotonic; once-ever per milestone,
-- keyed off streak_best). Account-level → survives death. A bounded `streak:milestone` cash faucet.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS streak_milestone INT NOT NULL DEFAULT 0;

-- THE DISPATCH — the opt-in "while you were gone" email digest (dormant until an email provider key is
-- set). Email is collected explicitly + opt-in; digest_at is the last-sent stamp (cooldown gate). All
-- account-level, ALTER-added the outage-lesson way (a CREATE TABLE IF NOT EXISTS is a no-op on a live DB).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS email TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS digest_optin BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS digest_at TIMESTAMPTZ;
-- number of free accounts a spammer opens. `email_verified` is the gate the sweep reads; the
-- confirmation click is the only thing that sets it.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;

-- NOTE (R4-H9-001): `ux_account_persistent_verified_email` is owned exclusively by
-- `migrations/0005_verified_email_unique.sql`, which deduplicates legacy duplicate verified
-- emails first and builds the unique index CONCURRENTLY without blocking writes under SCHEMA_LOCK_KEY.

-- One confirmation per ADDRESS per cooldown, ACROSS accounts. Without this the double opt-in just
-- moves the abuse one message down: N accounts each trigger a confirmation to the same victim.
CREATE TABLE IF NOT EXISTS email_confirm_sent (
  email TEXT PRIMARY KEY,
  at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- THE CAPO'S LICENSE: worker-computed count of an agent's minted+retained+levelled human recruits
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS capo_recruits INT NOT NULL DEFAULT 0;

-- Capo perks are valid only while the bounded worker scan has refreshed this account. A null/expired
-- stamp fails closed to zero perks, so an account cannot preserve a stale tier by keeping its hot row
-- locked whenever the sweep passes it.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS capo_recruits_at TIMESTAMPTZ;
-- so CREATE TABLE IF NOT EXISTS is live-DB-safe (the 2026-08-06 outage class is columns on
-- EXISTING tables, not new tables).
CREATE TABLE IF NOT EXISTS commission_ticker_votes (
  day INT NOT NULL,
  gang_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  standing NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day, gang_id)
);

-- The resolved record the buy KEEPER (Phase B) consumes — one row per day, written once by the
-- worker sweep after the day rolls (idempotent on the PK). `weighted` is the winning weight so the
-- record shows HOW decisive the chamber was; a deadlocked/silent day records the DEFAULT ticker.
CREATE TABLE IF NOT EXISTS ticker_ballot_results (
  day INT PRIMARY KEY,
  ticker TEXT NOT NULL,
  votes INT NOT NULL DEFAULT 0,
  weighted INT NOT NULL DEFAULT 0,
  decided_by TEXT NOT NULL DEFAULT 'default',   -- 'chamber' | 'default'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Existing-table additions must be ALTERs for live upgrades. `registry_sent_at` is the worker's
-- claim/retry lease; `registry_tx_hash` is written only after the on-chain publication succeeds.
ALTER TABLE ticker_ballot_results ADD COLUMN IF NOT EXISTS registry_sent_at TIMESTAMPTZ;

ALTER TABLE ticker_ballot_results ADD COLUMN IF NOT EXISTS registry_tx_hash TEXT;
-- "registry synced and deliberately empty" from "chain-dormant, never synced"; only the latter uses
-- the launch allowlist for local development.
CREATE TABLE IF NOT EXISTS stock_token_catalog_state (
  id INT PRIMARY KEY,
  chain_id INT NOT NULL,
  registry_address TEXT NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_token_catalog (
  asset_key TEXT PRIMARY KEY,
  robinhood_asset_id_hash TEXT NOT NULL,
  ticker TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  token_address TEXT NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT false,
  registry_index INT NOT NULL DEFAULT 0,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE stock_token_catalog ADD COLUMN IF NOT EXISTS registry_index INT NOT NULL DEFAULT 0;

-- Version-snapshot Commission ballot preparation. These tables are additive to the legacy
-- ticker-keyed ballot and remain dormant until the later health/custody cutover. Task 5 writes
-- database-authoritative preparation evidence only: no RPC, funds, publication, or finality.
CREATE TABLE IF NOT EXISTS ticker_ballot_days_v2 (
  day INT PRIMARY KEY CONSTRAINT ck_ticker_ballot_days_v2_day_range
    CHECK (day >= 0 AND day <= 99999999),
  state TEXT NOT NULL CHECK (state IN
    ('open','closed_ready','skipped_catalog_unavailable','skipped_catalog_empty',
     'skipped_no_valid_candidate')),
  chain_id INT NOT NULL CHECK (chain_id = 4663),
  registry_address TEXT NOT NULL,
  catalog_version NUMERIC(78,0) NOT NULL CHECK (catalog_version >= 0),
  catalog_snapshot_hash TEXT NOT NULL,
  max_eth_wei NUMERIC(78,0) NOT NULL CHECK (max_eth_wei > 0),
  opened_by TEXT NOT NULL,
  open_details_hash TEXT NOT NULL,
  opened_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  purchase_until TIMESTAMPTZ,
  CHECK (closes_at > opened_at),
  CHECK ((state = 'closed_ready') = (purchase_until IS NOT NULL)),
  CHECK (purchase_until IS NULL OR purchase_until = closes_at + interval '7200 seconds')
);

CREATE TABLE IF NOT EXISTS commission_ticker_votes_v2 (
  day INT NOT NULL CONSTRAINT ck_commission_ticker_votes_v2_day_range
    CHECK (day >= 0 AND day <= 99999999),
  family_id TEXT NOT NULL,
  asset_version_key TEXT NOT NULL,
  ticker TEXT NOT NULL,
  standing NUMERIC(78,0) NOT NULL CHECK (standing >= 0),
  closed_valid BOOLEAN,
  closed_counted BOOLEAN,
  closed_weight INT CHECK (closed_weight >= 0 AND closed_weight <= 5),
  closed_exclusion_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day, family_id),
  CONSTRAINT ck_commission_ticker_votes_v2_closed_tuple CHECK (
    (closed_valid IS NULL AND closed_counted IS NULL AND closed_weight IS NULL
      AND closed_exclusion_reason IS NULL)
    OR
    (closed_valid IS NOT NULL AND closed_counted IS NOT NULL AND closed_weight IS NOT NULL
      AND (
        (closed_valid AND closed_counted AND closed_weight BETWEEN 1 AND 5
          AND closed_exclusion_reason IS NULL)
        OR
        (closed_valid AND NOT closed_counted AND closed_weight = 0
          AND closed_exclusion_reason = 'outside_top_five')
        OR
        (NOT closed_valid AND NOT closed_counted AND closed_weight = 0
          AND closed_exclusion_reason IS NOT NULL)
      ))
  )
);

CREATE INDEX IF NOT EXISTS ix_commission_ticker_votes_v2_candidate
  ON commission_ticker_votes_v2(day, asset_version_key, family_id);

CREATE INDEX IF NOT EXISTS ix_commission_ticker_votes_v2_family_day
  ON commission_ticker_votes_v2(family_id, day);
-- by the BASE award itself, which is the structural reason a progression multiplier can never reach
-- the distribution key (test/activity.js THE STAKING WALL).
CREATE TABLE IF NOT EXISTS activity_log (
  account_id TEXT NOT NULL,
  day        INT  NOT NULL,
  tag        TEXT NOT NULL,
  n          INT  NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day, tag)
);

CREATE INDEX IF NOT EXISTS ix_activity_log_day ON activity_log(day);

-- The activation window. Lapses on purpose: a recurring sink, not a one-time purchase.
CREATE TABLE IF NOT EXISTS broker_activations (
  account_id  TEXT PRIMARY KEY,
  tier        INT  NOT NULL,
  until       TIMESTAMPTZ NOT NULL,
  spent_omr   NUMERIC NOT NULL DEFAULT 0,   -- lifetime, for the status ladder
  activated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Published epochs. The allocator writes weights and DELIVERS NOTHING — delivery is step 7 and is
-- gated on counsel. An epoch that has not been delivered can still be cancelled; a stream cannot.
CREATE TABLE IF NOT EXISTS broker_epochs (
  id          TEXT PRIMARY KEY,
  start_day   INT NOT NULL,
  end_day     INT NOT NULL,
  total_weight NUMERIC NOT NULL DEFAULT 0,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (start_day, end_day)
);

CREATE TABLE IF NOT EXISTS broker_weights (
  epoch_id   TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tier       INT NOT NULL,
  score      NUMERIC NOT NULL,
  weight     NUMERIC NOT NULL,
  PRIMARY KEY (epoch_id, account_id)
);

CREATE INDEX IF NOT EXISTS ix_broker_weights_account ON broker_weights(account_id);
-- number. `gross` records the payment the slice was carved from, so the router's mirror checks can
-- hold booked == gross × the declared bps without re-deriving from another table.
CREATE TABLE IF NOT EXISTS community_revenue (
  source     TEXT NOT NULL,               -- 'fee' | 'store' | 'tax' | 'harvest' (router COMMUNITY_SOURCES)
  ref        TEXT NOT NULL,               -- the payment's own key (nonce / txHash:logIndex)
  currency   TEXT NOT NULL DEFAULT 'eth',
  gross      NUMERIC NOT NULL DEFAULT 0,  -- the full payment the slice came from, in `currency`
  amount     NUMERIC NOT NULL DEFAULT 0,  -- the community slice, in `currency`
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref)
);
-- be able to assert hard $OMR was bought (the price is caller-supplied; a fabricated price would
-- mint a colossal pool credit from a small real budget).
CREATE TABLE IF NOT EXISTS family_buybacks (
  id         TEXT PRIMARY KEY,
  currency   TEXT NOT NULL DEFAULT 'eth',
  spent      NUMERIC NOT NULL DEFAULT 0,  -- in `currency`; comps book 0
  price_omr  NUMERIC NOT NULL DEFAULT 0,  -- $OMR per unit of `currency` (mainnet: the DEX TWAP the bot realized)
  omr_bought NUMERIC NOT NULL DEFAULT 0,  -- comps book 0
  tx_hash    TEXT,
  real       BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The sell tax's fourth slice column. sell_tax_events is an EXISTING table, so the column MUST be an
-- ALTER — on a live DB the CREATE TABLE IF NOT EXISTS above it is a no-op and an inline column never
-- lands (the 2026-08-06 boot-crash lesson).
ALTER TABLE sell_tax_events ADD COLUMN IF NOT EXISTS community_eth NUMERIC NOT NULL DEFAULT 0;
-- Owners are opaque server-side ids. Phase 1 admits living-character, durable-account, and operation
-- custody; Crew and Family scopes require a later explicit schema/runtime expansion.
CREATE TABLE IF NOT EXISTS item_stacks (
  owner_scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  quality TEXT NOT NULL DEFAULT 'standard',
  quantity INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_scope, owner_id, template_id, quality),
  CONSTRAINT item_stack_owner_scope CHECK (owner_scope IN ('character','account','operation')),
  CONSTRAINT item_stack_owner_id CHECK (char_length(owner_id) BETWEEN 1 AND 200),
  CONSTRAINT item_stack_template_id CHECK (char_length(template_id) BETWEEN 1 AND 200),
  CONSTRAINT item_stack_quality CHECK (char_length(quality) BETWEEN 1 AND 80),
  CONSTRAINT item_stack_quantity CHECK (quantity >= 0)
);

CREATE INDEX IF NOT EXISTS ix_item_stacks_owner
  ON item_stacks (owner_scope, owner_id, template_id);

-- Unique/stateful items are never deleted and never change id. `state` plus this single owner tuple
-- is the sole spendability/custody authority. A consumed row retains its final custodian for history
-- but is excluded from every inventory board and every future transition.
CREATE TABLE IF NOT EXISTS item_instances (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  definition_hash TEXT,
  owner_scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ,
  CONSTRAINT item_instance_id CHECK (char_length(id) BETWEEN 1 AND 200),
  CONSTRAINT item_instance_template_id CHECK (char_length(template_id) BETWEEN 1 AND 200),
  CONSTRAINT item_instance_owner_scope CHECK (owner_scope IN ('character','account','operation')),
  CONSTRAINT item_instance_owner_id CHECK (char_length(owner_id) BETWEEN 1 AND 200),
  CONSTRAINT item_instance_state CHECK (state IN ('active','escrowed','consumed','stored')),
  CONSTRAINT item_instance_storage_legacy CHECK (state<>'stored' OR definition_hash IS NULL),
  CONSTRAINT item_instance_state_time CHECK (
    (state = 'consumed' AND consumed_at IS NOT NULL)
    OR (state <> 'consumed' AND consumed_at IS NULL)
  ),
  CONSTRAINT item_instance_escrow_owner CHECK (
    (state = 'active' AND owner_scope IN ('character','account'))
    OR (state = 'escrowed' AND owner_scope = 'operation')
    OR (state = 'stored' AND owner_scope = 'account')
    OR state = 'consumed'
  ),
  UNIQUE (id, owner_scope, owner_id, state)
);

CREATE INDEX IF NOT EXISTS ix_item_instances_owner
  ON item_instances (owner_scope, owner_id, state, template_id);
-- two operation escrows. Release/consumption removes this live custody claim; item_events preserves
-- the full append-only history.
CREATE TABLE IF NOT EXISTS operation_escrow (
  item_id TEXT PRIMARY KEY,
  owner_scope TEXT NOT NULL DEFAULT 'operation',
  operation_id TEXT NOT NULL,
  item_state TEXT NOT NULL DEFAULT 'escrowed',
  depositor_scope TEXT NOT NULL,
  depositor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (item_id, owner_scope, operation_id, item_state)
    REFERENCES item_instances(id, owner_scope, owner_id, state) ON DELETE RESTRICT,
  CONSTRAINT operation_escrow_owner_scope CHECK (owner_scope = 'operation'),
  CONSTRAINT operation_escrow_item_state CHECK (item_state = 'escrowed'),
  CONSTRAINT operation_escrow_operation_id CHECK (char_length(operation_id) BETWEEN 1 AND 200),
  CONSTRAINT operation_escrow_depositor_scope CHECK (depositor_scope IN ('character','account')),
  CONSTRAINT operation_escrow_depositor_id CHECK (char_length(depositor_id) BETWEEN 1 AND 200)
);

CREATE INDEX IF NOT EXISTS ix_operation_escrow_operation
  ON operation_escrow (operation_id, created_at, item_id);
-- mutation. PostgreSQL rollback, or the item module's explicit pg-mem compensation, removes the
-- reservation together with every item write.
CREATE TABLE IF NOT EXISTS item_mutation_guards (
  idempotency_key TEXT PRIMARY KEY,
  mutation_kind TEXT NOT NULL,
  owner_scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  result_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT item_guard_key CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  CONSTRAINT item_guard_kind CHECK (mutation_kind IN (
    'grant_stack','consume_stack','create_item','transfer_item','consume_item','escrow_item','release_escrow',
    'assign_current_character','craft','salvage_car','mystery_action','operation_action','reward_claim','world_action',
    'store_item','retrieve_stored_item'
  )),
  CONSTRAINT item_guard_owner_scope CHECK (owner_scope IN ('character','account','operation')),
  CONSTRAINT item_guard_owner_id CHECK (char_length(owner_id) BETWEEN 1 AND 200),
  CONSTRAINT item_guard_request_hash CHECK (char_length(request_hash) = 64),
  CONSTRAINT item_guard_reservation_id CHECK (char_length(reservation_id) BETWEEN 1 AND 200),
  CONSTRAINT item_guard_completion CHECK (
    (result_json IS NULL AND completed_at IS NULL)
    OR (result_json IS NOT NULL AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ix_item_mutation_guards_created
  ON item_mutation_guards (created_at);

-- Dormant Phase 2 domain receipts. Existing raw-key rows remain v1, with no invented UUID lineage.
ALTER TABLE item_mutation_guards ADD COLUMN IF NOT EXISTS envelope_version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE item_mutation_guards ADD COLUMN IF NOT EXISTS mutation_id UUID;

ALTER TABLE item_mutation_guards ADD COLUMN IF NOT EXISTS actor_account_id TEXT;

ALTER TABLE item_mutation_guards ADD COLUMN IF NOT EXISTS external_key TEXT;

ALTER TABLE item_mutation_guards ADD COLUMN IF NOT EXISTS request_json TEXT;

ALTER TABLE item_mutation_guards DROP CONSTRAINT IF EXISTS item_guard_envelope;

ALTER TABLE item_mutation_guards ADD CONSTRAINT item_guard_envelope CHECK (
  (envelope_version=1 AND actor_account_id IS NULL AND external_key IS NULL AND request_json IS NULL)
  OR (envelope_version=2 AND mutation_id IS NOT NULL AND actor_account_id IS NOT NULL
    AND char_length(actor_account_id) BETWEEN 1 AND 200 AND external_key IS NOT NULL
    AND char_length(external_key) BETWEEN 1 AND 200 AND request_json IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS ix_item_mutation_uuid ON item_mutation_guards(mutation_id);

CREATE UNIQUE INDEX IF NOT EXISTS ix_item_mutation_v2_scope
  ON item_mutation_guards(actor_account_id,mutation_kind,external_key);

-- Existing Phase 1 databases predate the compound assignment bridge. Rebuild the closed mutation
-- vocabulary idempotently so deployment cannot accept the code while retaining the old constraint.
ALTER TABLE item_mutation_guards DROP CONSTRAINT IF EXISTS item_guard_kind;

ALTER TABLE item_mutation_guards ADD CONSTRAINT item_guard_kind CHECK (mutation_kind IN (
  'grant_stack','consume_stack','create_item','transfer_item','consume_item','escrow_item','release_escrow',
  'assign_current_character','craft','salvage_car','mystery_action','operation_action','reward_claim','world_action',
  'store_item','retrieve_stored_item'
));

-- All stack movements are recorded too, but unique-item provenance is the hard contract: every
-- successful instance mutation writes exactly one row in the same transaction. `sequence` gives a
-- stable history order without allowing callers to choose item or event identity.
CREATE TABLE IF NOT EXISTS item_events (
  sequence BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  event_key TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  provenance_kind TEXT,
  item_id TEXT REFERENCES item_instances(id) ON DELETE RESTRICT,
  template_id TEXT NOT NULL,
  quality TEXT NOT NULL DEFAULT 'standard',
  quantity_delta INT,
  quantity_before INT,
  quantity_after INT,
  from_owner_scope TEXT,
  from_owner_id TEXT,
  to_owner_scope TEXT,
  to_owner_id TEXT,
  reason TEXT NOT NULL,
  idempotency_key TEXT NOT NULL REFERENCES item_mutation_guards(idempotency_key) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key, event_key),
  CONSTRAINT item_event_key CHECK (char_length(event_key) BETWEEN 1 AND 200),
  CONSTRAINT item_event_kind CHECK (event_kind IN (
    'stack_granted','stack_consumed','created','transferred','consumed','escrowed','released','stored','retrieved','escrow_relayed'
  )),
  CONSTRAINT item_event_provenance_kind CHECK (
    provenance_kind IS NULL OR provenance_kind IN (
      'crafted','salvaged','transferred','consumed','modified',
      'used_in_mystery','used_in_operation','awarded','exported','imported'
    )
  ),
  CONSTRAINT item_event_template_id CHECK (char_length(template_id) BETWEEN 1 AND 200),
  CONSTRAINT item_event_quality CHECK (char_length(quality) BETWEEN 1 AND 80),
  CONSTRAINT item_event_quality_kind CHECK (item_id IS NULL OR quality = 'standard'),
  CONSTRAINT item_event_reason CHECK (char_length(reason) BETWEEN 1 AND 500),
  CONSTRAINT item_event_from_scope CHECK (
    from_owner_scope IS NULL OR from_owner_scope IN ('character','account','operation')
  ),
  CONSTRAINT item_event_to_scope CHECK (
    to_owner_scope IS NULL OR to_owner_scope IN ('character','account','operation')
  ),
  CONSTRAINT item_event_owner_pairs CHECK (
    (from_owner_scope IS NULL) = (from_owner_id IS NULL)
    AND (to_owner_scope IS NULL) = (to_owner_id IS NULL)
  ),
  CONSTRAINT item_event_quantities CHECK (
    (
      event_kind IN ('stack_granted','stack_consumed')
      AND item_id IS NULL AND provenance_kind IS NULL
      AND quantity_delta IS NOT NULL AND quantity_delta <> 0
      AND quantity_before IS NOT NULL AND quantity_before >= 0
      AND quantity_after IS NOT NULL AND quantity_after >= 0
      AND quantity_after = quantity_before + quantity_delta
    ) OR (
      event_kind NOT IN ('stack_granted','stack_consumed')
      AND item_id IS NOT NULL AND provenance_kind IS NOT NULL
      AND quantity_delta IS NULL AND quantity_before IS NULL AND quantity_after IS NULL
    )
  )
);

-- The generic column migration also derives this ADD from the CREATE block. Keep it here too:
-- schema.sql runs before that derived pass, so an already-created item_events table must gain the
-- column before the two constraints below are re-applied during the same boot.
ALTER TABLE item_events ADD COLUMN IF NOT EXISTS quality TEXT NOT NULL DEFAULT 'standard';

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_quality;

ALTER TABLE item_events
  ADD CONSTRAINT item_event_quality CHECK (char_length(quality) BETWEEN 1 AND 80);

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_quality_kind;

ALTER TABLE item_events
  ADD CONSTRAINT item_event_quality_kind CHECK (item_id IS NULL OR quality = 'standard');

CREATE INDEX IF NOT EXISTS ix_item_events_item
  ON item_events (item_id, sequence);

CREATE INDEX IF NOT EXISTS ix_item_events_owner
  ON item_events (to_owner_scope, to_owner_id, sequence);
-- or rewrite these generic owner tuples. Any item placed in mystery custody is separately governed
-- by item_instances + operation_escrow and never duplicated in these tables.
CREATE TABLE IF NOT EXISTS mystery_instances (
  id TEXT PRIMARY KEY,
  owner_scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  authority_account_id TEXT NOT NULL,
  graph_id TEXT NOT NULL,
  graph_version INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  canceled_at TIMESTAMPTZ,
  CONSTRAINT mystery_instance_id CHECK (char_length(id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_instance_owner_scope CHECK (owner_scope IN ('character','account')),
  CONSTRAINT mystery_instance_owner_id CHECK (char_length(owner_id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_instance_authority CHECK (char_length(authority_account_id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_instance_graph_id CHECK (char_length(graph_id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_instance_graph_version CHECK (graph_version > 0),
  CONSTRAINT mystery_instance_status CHECK (status IN ('active','completed','failed','canceled')),
  CONSTRAINT mystery_instance_status_time CHECK (
    (status = 'active' AND completed_at IS NULL AND failed_at IS NULL AND canceled_at IS NULL)
    OR (status = 'completed' AND completed_at IS NOT NULL AND failed_at IS NULL AND canceled_at IS NULL)
    OR (status = 'failed' AND completed_at IS NULL AND failed_at IS NOT NULL AND canceled_at IS NULL)
    OR (status = 'canceled' AND completed_at IS NULL AND failed_at IS NULL AND canceled_at IS NOT NULL)
  )
);

ALTER TABLE mystery_instances ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ;

-- New instances pin executable package/dependency definitions. Legacy hashes cannot be inferred.
ALTER TABLE mystery_instances ADD COLUMN IF NOT EXISTS definition_hash TEXT;

ALTER TABLE mystery_instances DROP CONSTRAINT IF EXISTS mystery_instance_definition_hash;

ALTER TABLE mystery_instances ADD CONSTRAINT mystery_instance_definition_hash
  CHECK (definition_hash IS NULL OR (char_length(definition_hash)=64 AND definition_hash=lower(definition_hash)));

-- Pre-Phase1 candidates keyed only owner+graph and permanently stranded later package versions.
-- Preserve every historical row, replace only the uniqueness authority, and let each immutable
-- graph version own one independently replay-safe lifecycle.
ALTER TABLE mystery_instances
  DROP CONSTRAINT IF EXISTS mystery_instances_owner_scope_owner_id_graph_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS ux_mystery_instance_owner_graph_version
  ON mystery_instances (owner_scope, owner_id, graph_id, graph_version);

ALTER TABLE mystery_instances DROP CONSTRAINT IF EXISTS mystery_instance_status;

ALTER TABLE mystery_instances
  ADD CONSTRAINT mystery_instance_status
  CHECK (status IN ('active','completed','failed','canceled'));

ALTER TABLE mystery_instances DROP CONSTRAINT IF EXISTS mystery_instance_status_time;

ALTER TABLE mystery_instances
  ADD CONSTRAINT mystery_instance_status_time CHECK (
    (status = 'active' AND completed_at IS NULL AND failed_at IS NULL AND canceled_at IS NULL)
    OR (status = 'completed' AND completed_at IS NOT NULL AND failed_at IS NULL AND canceled_at IS NULL)
    OR (status = 'failed' AND completed_at IS NULL AND failed_at IS NOT NULL AND canceled_at IS NULL)
    OR (status = 'canceled' AND completed_at IS NULL AND failed_at IS NULL AND canceled_at IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS ix_mystery_instances_authority
  ON mystery_instances (authority_account_id, status, created_at);

-- One row is the complete state of one graph node for one instance. `result_json` is the safe,
-- server-produced replay result only; raw conditions/effects never enter storage. Excluded nodes use
-- failed_at as their closure timestamp so irreversible and transitively closed branches are durable.
CREATE TABLE IF NOT EXISTS mystery_node_state (
  instance_id TEXT NOT NULL REFERENCES mystery_instances(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL,
  result_json TEXT,
  discovered_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, node_id),
  CONSTRAINT mystery_node_id CHECK (char_length(node_id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_node_status CHECK (state IN ('discovered','completed','failed','excluded')),
  CONSTRAINT mystery_node_status_time CHECK (
    (state = 'discovered' AND discovered_at IS NOT NULL AND completed_at IS NULL AND failed_at IS NULL)
    OR (state = 'completed' AND discovered_at IS NOT NULL AND completed_at IS NOT NULL AND failed_at IS NULL)
    OR (state IN ('failed','excluded') AND completed_at IS NULL AND failed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ix_mystery_node_state_status
  ON mystery_node_state (instance_id, state, node_id);

CREATE TABLE IF NOT EXISTS mystery_choices (
  instance_id TEXT NOT NULL REFERENCES mystery_instances(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  choice_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, node_id),
  CONSTRAINT mystery_choice_node_id CHECK (char_length(node_id) BETWEEN 1 AND 200),
  CONSTRAINT mystery_choice_id CHECK (char_length(choice_id) BETWEEN 1 AND 200)
);
CREATE INDEX IF NOT EXISTS ix_mystery_choices_instance
  ON mystery_choices (instance_id, committed_at, node_id);

CREATE TABLE IF NOT EXISTS world_operations (
  id TEXT PRIMARY KEY,
  graph_id TEXT NOT NULL,
  graph_version INT NOT NULL,
  operation_node_id TEXT NOT NULL,
  crew_id TEXT NOT NULL,
  opened_by_account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'forming',
  close_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  canceled_at TIMESTAMPTZ,
  abandoned_at TIMESTAMPTZ,
  CONSTRAINT world_operation_identity UNIQUE (crew_id, graph_id, graph_version, operation_node_id),
  CONSTRAINT world_operation_id CHECK (char_length(id) BETWEEN 1 AND 200),
  CONSTRAINT world_operation_graph CHECK (
    char_length(graph_id) BETWEEN 1 AND 200 AND graph_version > 0
    AND char_length(operation_node_id) BETWEEN 1 AND 200
  ),
  CONSTRAINT world_operation_authority CHECK (
    char_length(crew_id) BETWEEN 1 AND 200
    AND char_length(opened_by_account_id) BETWEEN 1 AND 200
  ),
  CONSTRAINT world_operation_status CHECK (
    status IN ('forming','active','completed','canceled','abandoned')
  ),
  CONSTRAINT world_operation_close_reason CHECK (
    close_reason IS NULL OR char_length(close_reason) BETWEEN 1 AND 80
  ),
  CONSTRAINT world_operation_status_time CHECK (
    (status = 'forming' AND activated_at IS NULL AND completed_at IS NULL
      AND canceled_at IS NULL AND abandoned_at IS NULL AND close_reason IS NULL)
    OR (status = 'active' AND activated_at IS NOT NULL AND completed_at IS NULL
      AND canceled_at IS NULL AND abandoned_at IS NULL AND close_reason IS NULL)
    OR (status = 'completed' AND activated_at IS NOT NULL AND completed_at IS NOT NULL
      AND canceled_at IS NULL AND abandoned_at IS NULL AND close_reason = 'completed')
    OR (status = 'canceled' AND completed_at IS NULL AND canceled_at IS NOT NULL
      AND abandoned_at IS NULL AND close_reason = 'canceled')
    OR (status = 'abandoned' AND completed_at IS NULL AND canceled_at IS NULL
      AND abandoned_at IS NOT NULL AND close_reason IN ('participant_dead','crew_changed'))
  )
);
CREATE INDEX IF NOT EXISTS ix_world_operations_crew
  ON world_operations (crew_id, status, created_at);

CREATE TABLE IF NOT EXISTS world_operation_roles (
  operation_id TEXT NOT NULL REFERENCES world_operations(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, role_id),
  UNIQUE (operation_id, account_id),
  CONSTRAINT world_operation_role_id CHECK (char_length(role_id) BETWEEN 1 AND 80),
  CONSTRAINT world_operation_role_account CHECK (char_length(account_id) BETWEEN 1 AND 200),
  CONSTRAINT world_operation_role_character CHECK (char_length(character_id) BETWEEN 1 AND 200)
);
CREATE INDEX IF NOT EXISTS ix_world_operation_roles_account
  ON world_operation_roles (account_id, operation_id);

CREATE TABLE IF NOT EXISTS world_operation_node_state (
  operation_id TEXT NOT NULL REFERENCES world_operations(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL,
  completed_at TIMESTAMPTZ,
  excluded_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, node_id),
  CONSTRAINT world_operation_state_node CHECK (char_length(node_id) BETWEEN 1 AND 200),
  CONSTRAINT world_operation_state CHECK (state IN ('completed','excluded')),
  CONSTRAINT world_operation_state_time CHECK (
    (state = 'completed' AND completed_at IS NOT NULL AND excluded_at IS NULL)
    OR (state = 'excluded' AND completed_at IS NULL AND excluded_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS ix_world_operation_node_state
  ON world_operation_node_state (operation_id, state, node_id);

CREATE TABLE IF NOT EXISTS world_operation_contributions (
  operation_id TEXT NOT NULL REFERENCES world_operations(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  contributed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, node_id),
  CONSTRAINT world_operation_contribution_node CHECK (char_length(node_id) BETWEEN 1 AND 200),
  CONSTRAINT world_operation_contribution_role CHECK (char_length(role_id) BETWEEN 1 AND 80),
  CONSTRAINT world_operation_contribution_account CHECK (char_length(account_id) BETWEEN 1 AND 200),
  CONSTRAINT world_operation_contribution_character CHECK (char_length(character_id) BETWEEN 1 AND 200),
  FOREIGN KEY (operation_id, role_id)
    REFERENCES world_operation_roles(operation_id, role_id)
);
CREATE INDEX IF NOT EXISTS ix_world_operation_contributions_role
  ON world_operation_contributions (operation_id, role_id, contributed_at);
-- the Safe, so there is nothing to sweep). Wallet addresses are stored LOWERCASE (the loader
-- normalizes; SIWE stores what the signer sent, so the claim compares lower() on both sides).
CREATE TABLE IF NOT EXISTS drop_allocations (
  wallet_address TEXT PRIMARY KEY,             -- lowercase 0x…
  omr            NUMERIC NOT NULL DEFAULT 0,   -- the envelope (in-game $OMR credit at claim)
  free_mint      BOOLEAN NOT NULL DEFAULT false, -- the whitelist: one free identity mint, ever
  communities    TEXT NOT NULL DEFAULT '[]',   -- JSON int array of community ids (numeric — never names)
  claimed        BOOLEAN NOT NULL DEFAULT false,
  claimed_by     TEXT,                          -- account_id
  claimed_at     TIMESTAMPTZ,
  -- THE PROVENANCE STAMP (dynasty §9.3): a snapshot wallet stamps its colors onto exactly ONE
  -- identity, EVER — the first claim consumes it (per WALLET-EVENT, never per community). Recorded
  -- beside the claim state, exactly where the design says it lives. (Inline, not an ALTER — this
  -- table is born on the same branch, so no live DB predates the column.)
  stamped        BOOLEAN NOT NULL DEFAULT false
);

-- The window singleton: NULL/NULL = nothing announced; both set = the claim window (opens..closes).
-- The clawback (founder-directed 90–180 day band) is `closes_at` passing — server-side, no function.
CREATE TABLE IF NOT EXISTS drop_state (
  id        INT PRIMARY KEY,
  opens_at  TIMESTAMPTZ,
  closes_at TIMESTAMPTZ
);

INSERT INTO drop_state (id) VALUES (1) ON CONFLICT DO NOTHING;

-- The mint-source distinction the tranche schedule needs (launch doc G-3 rule 2): a whitelist free
-- mint must NOT advance the published PAID price — ops.js's tranche counter excludes these accounts.
-- account_persistent is an EXISTING table, so the column MUST be an ALTER (the boot-crash lesson).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS drop_free_mint BOOLEAN NOT NULL DEFAULT false;
-- (the bloodline keeps its colors); OPT-IN only (§9.2 — default is a clean portrait); DISPLAY-ONLY
-- FOREVER (§9.4). Both are ALTERs — account_persistent is an existing table (the boot-crash lesson).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS provenance TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS provenance_pick INT;
-- LOWERCASED wallet (the SIWE storage case), account-keyed for the record → no character_id, so it
-- sits outside the death-disposition guard by construction (a forge outlives the street).
CREATE TABLE IF NOT EXISTS wallet_rolls (
  wallet     TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  archetype  TEXT NOT NULL,               -- WALLET_FORGE.ARCHETYPES key, or 'unknown' (random roll)
  age_tier   INT NOT NULL,
  vel_tier   INT NOT NULL,
  bonus      INT NOT NULL,
  -- the budget perk (founder-directed 2026-08-21): extra whole-budget points the history forged.
  -- Inline is safe: wallet_rolls was born on this same unmerged branch, so no live DB predates
  -- the column (the drop_allocations.stamped precedent — inline only when the table is new too).
  budget     INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The forged archetype on the living street (display + the view's `forged` field). Direct-SQL
-- (off persistCharacter's positional list → clobber-safe); dies with the street — the heir rolls
-- or forges their own. characters is an EXISTING table, so an ALTER (the boot-crash lesson).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS forged TEXT;
-- word). Both are ALTERs — account_persistent is an existing table (the boot-crash lesson) — and
-- both are OFF persistAccount's positional list (written by direct SQL under the held account lock).
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS stake_lock_until TIMESTAMPTZ;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS stake_lock_mult NUMERIC NOT NULL DEFAULT 1;
-- outside the death-disposition guard by construction and holds no value (§10.4-zero). A NEW table,
-- so CREATE TABLE IF NOT EXISTS is live-DB-safe (only new COLUMNS on existing tables need ALTERs).
CREATE TABLE IF NOT EXISTS fair_commitments (
  day INT PRIMARY KEY,
  commitment TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- additive-only discipline makes it safe; the stamp makes it visible). Written by src/db.js:stampSchema
-- after every boot-time schema apply. A NEW table, so CREATE TABLE IF NOT EXISTS is live-DB-safe.
CREATE TABLE IF NOT EXISTS schema_meta (
  id INT PRIMARY KEY,
  app_version TEXT NOT NULL,
  schema_sha TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS item_definition_versions (
  definition_hash TEXT NOT NULL,
  logical_item_id TEXT NOT NULL,
  definition_version BIGINT NOT NULL,
  package_id TEXT NOT NULL,
  definition_kind TEXT NOT NULL,
  family TEXT,
  tags_json TEXT,
  rarity TEXT,
  stackable BOOLEAN,
  trade_mode TEXT,
  transferable BOOLEAN,
  trade_policy_hash TEXT,
  owner_scopes_json TEXT,
  quality_mode TEXT,
  maximum_lot_quantity INTEGER,
  conservation_class TEXT,
  metadata_json TEXT,
  canonical_definition_bytes BYTEA NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT p2_definition_pk PRIMARY KEY (definition_hash),
  CONSTRAINT p2_definition_id_version_uq UNIQUE (logical_item_id,definition_version),
  CONSTRAINT p2_definition_id_hash_uq UNIQUE (logical_item_id,definition_hash),
  CONSTRAINT p2_definition_definition_hash_ck CHECK (char_length(definition_hash)=64 AND definition_hash=lower(definition_hash) AND translate(definition_hash,'0123456789abcdef','')=''),
  CONSTRAINT p2_definition_version_ck CHECK (definition_version BETWEEN 1 AND 9007199254740991),
  CONSTRAINT p2_definition_logical_item_id_ck CHECK (char_length(logical_item_id) BETWEEN 1 AND 258),
  CONSTRAINT p2_definition_package_id_ck CHECK (char_length(package_id) BETWEEN 1 AND 128),
  CONSTRAINT p2_definition_trade_policy_hash_ck CHECK (trade_policy_hash IS NULL OR (char_length(trade_policy_hash)=64 AND trade_policy_hash=lower(trade_policy_hash) AND translate(trade_policy_hash,'0123456789abcdef','')='')),
  CONSTRAINT p2_definition_kind_ck CHECK (definition_kind IN ('concept','material','item')),
  CONSTRAINT p2_definition_rarity_ck CHECK (rarity IS NULL OR rarity IN ('common','uncommon','rare','specialty')),
  CONSTRAINT p2_definition_quality_ck CHECK (quality_mode IS NULL OR quality_mode IN ('none','fixed','inherited','bounded')),
  CONSTRAINT p2_definition_conservation_ck CHECK (conservation_class IS NULL OR conservation_class IN ('renewable','finite','durable','consumable')),
  CONSTRAINT p2_definition_trade_ck CHECK ((trade_mode IS NULL AND transferable IS NULL AND trade_policy_hash IS NULL) OR (trade_mode IS NOT NULL AND transferable IS NOT NULL AND trade_policy_hash IS NOT NULL AND trade_mode IN ('closed','ordinary','restricted') AND trade_policy_hash=definition_hash)),
  CONSTRAINT p2_definition_scopes_ck CHECK (owner_scopes_json IS NULL OR owner_scopes_json IN ('[]','["account"]','["character"]','["organization"]','["project"]','["account","character"]','["account","organization"]','["account","project"]','["character","organization"]','["character","project"]','["organization","project"]','["account","character","organization"]','["account","character","project"]','["account","organization","project"]','["character","organization","project"]','["account","character","organization","project"]')),
  CONSTRAINT p2_definition_quantity_ck CHECK (maximum_lot_quantity IS NULL OR maximum_lot_quantity BETWEEN 1 AND 1000000),
  CONSTRAINT p2_definition_required_ck CHECK (definition_kind='concept' OR (family IS NOT NULL AND tags_json IS NOT NULL AND rarity IS NOT NULL AND stackable IS NOT NULL AND trade_mode IS NOT NULL AND transferable IS NOT NULL AND trade_policy_hash IS NOT NULL AND owner_scopes_json IS NOT NULL AND quality_mode IS NOT NULL AND maximum_lot_quantity IS NOT NULL AND conservation_class IS NOT NULL)),
  CONSTRAINT p2_definition_canonical_definition_bytes_ck CHECK (octet_length(canonical_definition_bytes) BETWEEN 1 AND 67108864)
);

-- Shared liquidity keeper transport: one durable signed request per deployment/action, prepared
-- before any RPC broadcast. Signed bytes are operational secrets; status APIs omit raw_tx.
CREATE TABLE IF NOT EXISTS keeper_transactions (
  id TEXT PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  wallet TEXT NOT NULL,
  target TEXT NOT NULL,
  target_code_hash TEXT NOT NULL,
  job_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  nonce BIGINT NOT NULL,
  raw_tx TEXT NOT NULL,
  tx_hash TEXT NOT NULL UNIQUE,
  request_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  gas_limit TEXT NOT NULL,
  max_fee_per_gas TEXT NOT NULL,
  priority_fee_per_gas TEXT NOT NULL,
  confirmations INTEGER NOT NULL,
  accounting_required BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL,
  broadcast_attempts INTEGER NOT NULL DEFAULT 0,
  last_broadcast_at TIMESTAMPTZ,
  last_error TEXT,
  block_number BIGINT,
  block_hash TEXT,
  receipt_json TEXT,
  accounted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chain_id, wallet, nonce),
  CHECK (status IN ('prepared','submitted','ambiguous','mined','confirmed','settled','reverted','nonce_conflict','reorged')),
  CHECK (chain_id > 0 AND nonce >= 0 AND confirmations > 0 AND broadcast_attempts >= 0)
);

CREATE INDEX IF NOT EXISTS keeper_transactions_wallet_idx ON keeper_transactions(chain_id,wallet,status,nonce);

-- Confirmed buyback receipts settle once in the same transaction as the existing economy books.
CREATE TABLE IF NOT EXISTS liquidity_settlements (
  id TEXT PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  executor TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  sequence NUMERIC NOT NULL,
  stream INTEGER NOT NULL,
  eth_wei NUMERIC NOT NULL,
  omr_wei NUMERIC NOT NULL,
  primary_wei NUMERIC NOT NULL,
  secondary_wei NUMERIC NOT NULL,
  receipt_block BIGINT NOT NULL,
  receipt_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chain_id, executor, sequence)
);

-- One permissionless outer transaction may call a typed executor more than once.
-- Sequence, rather than outer transaction, is the on-chain settlement identity.
ALTER TABLE liquidity_settlements DROP CONSTRAINT IF EXISTS liquidity_settlements_chain_id_tx_hash_executor_key;

ALTER TABLE liquidity_settlements ADD COLUMN IF NOT EXISTS primary_booked NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE liquidity_settlements ADD COLUMN IF NOT EXISTS secondary_booked NUMERIC NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS liquidity_flow_receipts (
  id TEXT PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  contract_address TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  currency TEXT NOT NULL,
  gross_wei NUMERIC NOT NULL,
  details_json TEXT NOT NULL,
  block_number BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(chain_id,contract_address,tx_hash,log_index)
);

CREATE TABLE IF NOT EXISTS liquidity_sync_cursors (
  domain TEXT PRIMARY KEY,
  next_block BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE liquidity_sync_cursors ADD COLUMN IF NOT EXISTS previous_block_hash TEXT;

CREATE TABLE IF NOT EXISTS liquidity_market_status (
  chain_id BIGINT NOT NULL,
  manifest_hash TEXT NOT NULL,
  phase TEXT NOT NULL,
  ready BOOLEAN NOT NULL DEFAULT false,
  bond_ready BOOLEAN NOT NULL DEFAULT false,
  bond_daily_cap_wei NUMERIC NOT NULL DEFAULT 0,
  block_number BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(chain_id,manifest_hash)
);

-- Dormant Phase 2 exact inventory. No Phase 1 caller writes this authority before fenced cutover.
CREATE TABLE IF NOT EXISTS item_lots (
  lot_id TEXT PRIMARY KEY,
  logical_item_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  owner_scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  custody_state TEXT,
  custody_scope TEXT,
  custody_id TEXT,
  depositor_scope TEXT,
  depositor_id TEXT,
  quality_band TEXT,
  quality_state_digest TEXT,
  trade_policy_hash TEXT NOT NULL,
  binding TEXT,
  transfer_restriction TEXT,
  season_id TEXT,
  run_id TEXT,
  source_cap_id TEXT,
  expires_at TIMESTAMPTZ,
  age_basis_at TIMESTAMPTZ,
  provenance_coalescing_class TEXT NOT NULL,
  provenance_class TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  original_quantity INTEGER NOT NULL,
  remaining_quantity INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  mutation_id UUID NOT NULL,
  output_ordinal INTEGER NOT NULL,
  source_input_ordinal INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT item_lot_definition_fk FOREIGN KEY (logical_item_id,definition_hash)
    REFERENCES item_definition_versions(logical_item_id,definition_hash),
  CONSTRAINT item_lot_mutation_fk FOREIGN KEY (mutation_id) REFERENCES item_mutation_guards(mutation_id),
  CONSTRAINT item_lot_attachment_uq UNIQUE (lot_id,definition_hash,mutation_id,output_ordinal,original_quantity),
  CONSTRAINT item_lot_identity_uq UNIQUE (lot_id,definition_hash),
  CONSTRAINT item_lot_owner_ck CHECK (owner_scope IN ('character','account','operation') AND char_length(owner_id) BETWEEN 1 AND 200),
  CONSTRAINT item_lot_custody_ck CHECK (
    (state='exhausted' AND custody_state IS NULL AND custody_scope IS NULL AND custody_id IS NULL
      AND depositor_scope IS NULL AND depositor_id IS NULL)
    OR (state='active' AND custody_state IS NOT NULL AND custody_state='direct' AND custody_scope IS NULL AND custody_id IS NULL
      AND depositor_scope IS NULL AND depositor_id IS NULL AND owner_scope IN ('character','account'))
    OR (state='escrowed' AND custody_state IS NOT NULL AND custody_state='escrowed' AND custody_scope IS NOT NULL
      AND custody_scope='operation' AND custody_id IS NOT NULL AND owner_scope='operation' AND custody_id=owner_id
      AND depositor_scope IS NOT NULL AND depositor_scope IN ('character','account') AND depositor_id IS NOT NULL
      AND char_length(depositor_id) BETWEEN 1 AND 200)),
  CONSTRAINT item_lot_quality_ck CHECK (quality_band IS NULL OR char_length(quality_band) BETWEEN 1 AND 80),
  CONSTRAINT item_lot_quality_digest_ck CHECK (quality_state_digest IS NULL OR
    (char_length(quality_state_digest)=64 AND quality_state_digest=lower(quality_state_digest)
      AND translate(quality_state_digest,'0123456789abcdef','')='')),
  CONSTRAINT item_lot_policy_ck CHECK (trade_policy_hash=definition_hash),
  CONSTRAINT item_lot_provenance_ck CHECK (provenance_class IN ('crafted','salvaged','awarded','imported','migration_origin')
    AND char_length(provenance_digest)=64 AND provenance_digest=lower(provenance_digest)
    AND translate(provenance_digest,'0123456789abcdef','')=''),
  CONSTRAINT item_lot_quantity_ck CHECK (original_quantity BETWEEN 1 AND 1000000
    AND remaining_quantity BETWEEN 0 AND original_quantity),
  CONSTRAINT item_lot_state_ck CHECK ((state='active' AND custody_state='direct' AND remaining_quantity>0)
    OR (state='escrowed' AND custody_state='escrowed' AND remaining_quantity>0)
    OR (state='exhausted' AND remaining_quantity=0)),
  CONSTRAINT item_lot_ordinal_ck CHECK (output_ordinal>=0 AND
    (source_input_ordinal IS NULL OR (source_input_ordinal>=0 AND source_input_ordinal<output_ordinal)))
);

CREATE INDEX IF NOT EXISTS item_lot_owner_idx ON item_lots(owner_scope,owner_id,created_at,lot_id);

-- Nullable only for untouched legacy instances. New exact uniques retain this creation attachment.
ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS logical_item_id TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS definition_hash TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS quality_band TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS quality_state_digest TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS trade_policy_hash TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS condition_summary TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS export_policy TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS provenance_class TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS provenance_digest TEXT;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS mutation_id UUID;

ALTER TABLE item_instances ADD COLUMN IF NOT EXISTS output_ordinal INTEGER;

-- The retained template column holds exact qualified IDs only on the exact branch.
-- Apply after its discriminator exists so populated pre-lot installations upgrade too.
ALTER TABLE item_instances DROP CONSTRAINT IF EXISTS item_instance_template_id;

ALTER TABLE item_instances ADD CONSTRAINT item_instance_template_id CHECK (
  (definition_hash IS NULL AND char_length(template_id) BETWEEN 1 AND 200)
  OR (definition_hash IS NOT NULL AND char_length(template_id) BETWEEN 1 AND 258));

ALTER TABLE item_instances DROP CONSTRAINT IF EXISTS item_unique_attachment_ck;

ALTER TABLE item_instances ADD CONSTRAINT item_unique_attachment_ck CHECK (
  (definition_hash IS NULL AND logical_item_id IS NULL AND quality_band IS NULL AND quality_state_digest IS NULL
    AND trade_policy_hash IS NULL AND condition_summary IS NULL AND export_policy IS NULL
    AND provenance_class IS NULL AND provenance_digest IS NULL AND mutation_id IS NULL AND output_ordinal IS NULL)
  OR (definition_hash IS NOT NULL AND logical_item_id IS NOT NULL AND trade_policy_hash IS NOT NULL
    AND trade_policy_hash=definition_hash AND condition_summary IS NULL AND export_policy IS NOT NULL AND export_policy='ineligible'
    AND provenance_class IS NOT NULL AND provenance_class IN ('crafted','salvaged','awarded','imported','migration_origin')
    AND provenance_digest IS NOT NULL AND char_length(provenance_digest)=64 AND provenance_digest=lower(provenance_digest)
    AND translate(provenance_digest,'0123456789abcdef','')='' AND mutation_id IS NOT NULL AND output_ordinal IS NOT NULL AND output_ordinal>=0
    AND (quality_band IS NULL OR char_length(quality_band) BETWEEN 1 AND 80)
    AND (quality_state_digest IS NULL OR (char_length(quality_state_digest)=64 AND quality_state_digest=lower(quality_state_digest)
      AND translate(quality_state_digest,'0123456789abcdef','')=''))));

ALTER TABLE item_instances DROP CONSTRAINT IF EXISTS item_unique_definition_fk;

ALTER TABLE item_instances ADD CONSTRAINT item_unique_definition_fk FOREIGN KEY (logical_item_id,definition_hash)
  REFERENCES item_definition_versions(logical_item_id,definition_hash);

ALTER TABLE item_instances DROP CONSTRAINT IF EXISTS item_unique_mutation_fk;

ALTER TABLE item_instances ADD CONSTRAINT item_unique_mutation_fk FOREIGN KEY (mutation_id) REFERENCES item_mutation_guards(mutation_id);

CREATE UNIQUE INDEX IF NOT EXISTS item_unique_attachment_idx ON item_instances(id,definition_hash,mutation_id,output_ordinal);

CREATE UNIQUE INDEX IF NOT EXISTS item_unique_identity_idx ON item_instances(id,definition_hash);

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS event_branch TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS mutation_id UUID;

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS event_ordinal INTEGER;

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS lot_id TEXT;

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS definition_hash TEXT;

ALTER TABLE item_events ADD COLUMN IF NOT EXISTS snapshot_json TEXT;

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_template_id;

ALTER TABLE item_events ADD CONSTRAINT item_event_template_id CHECK (
  (event_branch='legacy' AND char_length(template_id) BETWEEN 1 AND 200)
  OR (event_branch<>'legacy' AND char_length(template_id) BETWEEN 1 AND 258));

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_kind;

ALTER TABLE item_events ADD CONSTRAINT item_event_kind CHECK (
  (event_branch='legacy' AND event_kind IN ('stack_granted','stack_consumed','created','transferred','consumed','escrowed','released','stored','retrieved','escrow_relayed'))
  OR (event_branch='lot' AND event_kind IN ('lot_granted','lot_consumed','lot_split_debit','lot_split_output','lot_escrowed','lot_released','lot_escrow_consumed'))
  OR (event_branch='unique' AND event_kind IN ('unique_granted','unique_escrowed','unique_released','unique_transferred','unique_consumed'))
  OR (event_branch='observation' AND event_kind='migration_origin'));

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_quantities;

ALTER TABLE item_events ADD CONSTRAINT item_event_quantities CHECK (
  (event_branch='legacy' AND ((event_kind IN ('stack_granted','stack_consumed')
    AND item_id IS NULL AND provenance_kind IS NULL AND quantity_delta IS NOT NULL AND quantity_delta<>0
    AND quantity_before IS NOT NULL AND quantity_before>=0 AND quantity_after IS NOT NULL AND quantity_after>=0
    AND quantity_after=quantity_before+quantity_delta)
    OR (event_kind NOT IN ('stack_granted','stack_consumed') AND item_id IS NOT NULL
      AND provenance_kind IS NOT NULL AND quantity_delta IS NULL AND quantity_before IS NULL AND quantity_after IS NULL)))
  OR (event_branch IN ('lot','unique') AND provenance_kind IS NULL
    AND ((event_branch='lot' AND item_id IS NULL) OR (event_branch='unique' AND item_id IS NOT NULL))
    AND quantity_delta IS NOT NULL AND quantity_before IS NOT NULL AND quantity_before>=0
    AND quantity_after IS NOT NULL AND quantity_after>=0 AND quantity_after=quantity_before+quantity_delta
    AND ((event_kind IN ('lot_granted','lot_split_output','unique_granted') AND quantity_before=0 AND quantity_delta>0)
      OR (event_kind IN ('lot_consumed','lot_split_debit','lot_escrow_consumed','unique_consumed') AND quantity_before>0 AND quantity_delta<0)
      OR (event_kind IN ('lot_escrowed','lot_released','unique_escrowed','unique_released','unique_transferred') AND quantity_before>0 AND quantity_delta=0))
    AND (event_branch<>'unique' OR (quantity_before IN (0,1) AND quantity_after IN (0,1))))
  OR (event_branch='observation' AND item_id IS NOT NULL AND provenance_kind IS NULL
    AND quantity_delta IS NOT NULL AND quantity_delta=0 AND quantity_before IS NOT NULL
    AND quantity_before IN (0,1) AND quantity_after IS NOT NULL AND quantity_after=quantity_before));

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_branch_ck;

ALTER TABLE item_events ADD CONSTRAINT item_event_branch_ck CHECK (
  (event_branch='legacy' AND mutation_id IS NULL AND event_ordinal IS NULL AND lot_id IS NULL
    AND definition_hash IS NULL AND snapshot_json IS NULL)
  OR (event_branch='lot' AND mutation_id IS NOT NULL AND event_ordinal IS NOT NULL AND event_ordinal>=0
    AND lot_id IS NOT NULL AND definition_hash IS NOT NULL AND snapshot_json IS NOT NULL)
  OR (event_branch IN ('unique','observation') AND mutation_id IS NOT NULL AND event_ordinal IS NOT NULL AND event_ordinal>=0
    AND lot_id IS NULL AND item_id IS NOT NULL AND definition_hash IS NOT NULL AND snapshot_json IS NOT NULL));

CREATE UNIQUE INDEX IF NOT EXISTS item_event_normalized_idx ON item_events(mutation_id,event_ordinal);

CREATE UNIQUE INDEX IF NOT EXISTS item_event_attachment_idx ON item_events(id,mutation_id,event_ordinal,event_branch,definition_hash);

CREATE UNIQUE INDEX IF NOT EXISTS item_event_lot_subject_idx ON item_events(id,mutation_id,event_ordinal,event_branch,definition_hash,lot_id);

CREATE UNIQUE INDEX IF NOT EXISTS item_event_unique_subject_idx ON item_events(id,mutation_id,event_ordinal,event_branch,definition_hash,item_id);

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_lot_fk;

ALTER TABLE item_events ADD CONSTRAINT item_event_lot_fk FOREIGN KEY (lot_id,definition_hash) REFERENCES item_lots(lot_id,definition_hash);

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_unique_fk;

ALTER TABLE item_events ADD CONSTRAINT item_event_unique_fk FOREIGN KEY (item_id,definition_hash) REFERENCES item_instances(id,definition_hash);

ALTER TABLE item_events DROP CONSTRAINT IF EXISTS item_event_mutation_fk;

ALTER TABLE item_events ADD CONSTRAINT item_event_mutation_fk FOREIGN KEY (mutation_id) REFERENCES item_mutation_guards(mutation_id);

CREATE INDEX IF NOT EXISTS cars_character_command_idx ON cars(character_id,model_id,id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_deed_upgrade_name ON street_deeds(name);

CREATE TABLE IF NOT EXISTS deed_upgrades (
 deed_name TEXT NOT NULL REFERENCES street_deeds(name),
 level INT NOT NULL CHECK (level BETWEEN 1 AND 5),
 bonus_bps INT NOT NULL CHECK (bonus_bps BETWEEN 500 AND 2500),
 cost_omr NUMERIC NOT NULL CHECK (cost_omr > 0),
 account_id TEXT NOT NULL,
 effective_from_day INT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY (deed_name, level)
);

ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS ownership_since_day INT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS reward_wallet_since_day INT;

-- Provider-neutral Consigliere delegation. Credentials and requests never hold wallet keys.
CREATE TABLE IF NOT EXISTS agent_gateway_connections (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_version INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_agent_gateway_connections_account ON agent_gateway_connections(account_id,created_at);

CREATE TABLE IF NOT EXISTS agent_gateway_rate_buckets (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  window_id BIGINT NOT NULL,
  used INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS agent_gateway_requests (
  connection_id TEXT NOT NULL REFERENCES agent_gateway_connections(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  capability TEXT NOT NULL,
  action_class TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'started',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  result_code TEXT,
  preparation_id TEXT,
  PRIMARY KEY (connection_id,request_id)
);

CREATE TABLE IF NOT EXISTS agent_gateway_preparations (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_gateway_connections(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  request_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  preview_json TEXT NOT NULL,
  target_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  nonce TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  result_json TEXT,
  UNIQUE (connection_id,request_id)
);

CREATE INDEX IF NOT EXISTS ix_agent_gateway_preparations_account ON agent_gateway_preparations(account_id,created_at);

CREATE TABLE IF NOT EXISTS agent_gateway_subscriptions (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_gateway_connections(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  topics_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_agent_gateway_subscriptions_connection ON agent_gateway_subscriptions(connection_id,created_at,id);

CREATE INDEX IF NOT EXISTS ix_agent_gateway_notifications_cursor ON notifications(character_id,created_at,id);

-- Existing installations need this column before the new index is constructed.
ALTER TABLE market_listings ADD COLUMN IF NOT EXISTS depot_id TEXT;

CREATE INDEX IF NOT EXISTS ix_market_depot ON market_listings(depot_id);

-- Explicit member consent to display native logistics references; no execution authority.
CREATE TABLE IF NOT EXISTS crew_logistics_links (
  id TEXT PRIMARY KEY,
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  publisher_account_id TEXT NOT NULL REFERENCES accounts(id),
  publisher_character_id TEXT NOT NULL REFERENCES characters(id),
  generation INT NOT NULL CHECK (generation > 0),
  kind TEXT NOT NULL CHECK (kind IN ('tender','delivery_commitment','warehouse_claim')),
  target_id TEXT NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_crew_logistics_member ON crew_logistics_links (crew_id,publisher_account_id,revoked_at);

CREATE UNIQUE INDEX IF NOT EXISTS ux_crew_logistics_consent ON crew_logistics_links (crew_id,publisher_account_id,kind,target_id) WHERE revoked_at IS NULL;

-- Functional rooms use a canonical deed epoch. Archived rooms retain only their original
-- account's private contents; resale never transfers an item or revives a visitor grant.
CREATE TABLE IF NOT EXISTS city_home_rooms (
  home_key TEXT NOT NULL CHECK (char_length(home_key) BETWEEN 1 AND 128),
  authority_token TEXT NOT NULL CHECK (char_length(authority_token) BETWEEN 1 AND 200),
  owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  layout_json TEXT NOT NULL DEFAULT '[]',
  revision INT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(home_key,authority_token)
);

CREATE INDEX IF NOT EXISTS ix_city_home_rooms_owner ON city_home_rooms(owner_account_id,home_key);

-- Optional real-NPC bindings distinguish legacy solo cases from generation-bound favors.
-- A binding never accepts client-selected account authority or survives replacement of either actor.
ALTER TABLE mystery_instances ADD COLUMN IF NOT EXISTS owner_generation INT;

ALTER TABLE mystery_instances ADD COLUMN IF NOT EXISTS npc_character_id TEXT REFERENCES characters(id);

ALTER TABLE mystery_instances ADD COLUMN IF NOT EXISTS npc_generation INT;

ALTER TABLE mystery_instances DROP CONSTRAINT IF EXISTS mystery_instance_npc_binding;

ALTER TABLE mystery_instances ADD CONSTRAINT mystery_instance_npc_binding CHECK (
  (owner_generation IS NULL AND npc_character_id IS NULL AND npc_generation IS NULL)
  OR (owner_scope='character' AND owner_generation IS NOT NULL AND owner_generation>=1
    AND npc_character_id IS NOT NULL AND npc_character_id<>owner_id AND npc_generation IS NOT NULL AND npc_generation>=1)
);

CREATE TABLE IF NOT EXISTS city_npc_favors (
  owner_character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  owner_generation INT NOT NULL CHECK (owner_generation>=1),
  npc_character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  npc_generation INT NOT NULL CHECK (npc_generation>=1),
  favor INT NOT NULL DEFAULT 0 CHECK (favor BETWEEN 0 AND 3),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_character_id,owner_generation,npc_character_id,npc_generation),
  CHECK (owner_character_id<>npc_character_id)
);

CREATE TABLE IF NOT EXISTS city_district_favors (
  owner_character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  owner_generation INT NOT NULL CHECK (owner_generation>=1),
  district TEXT NOT NULL,
  favor INT NOT NULL DEFAULT 0 CHECK (favor BETWEEN 0 AND 3),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_character_id, owner_generation, district)
);

ALTER TABLE city_home_rooms ADD COLUMN IF NOT EXISTS layout_revision INT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS city_home_activities (
  id TEXT PRIMARY KEY,
  home_key TEXT NOT NULL,
  authority_token TEXT NOT NULL,
  host_account_id TEXT NOT NULL REFERENCES accounts(id),
  host_character_id TEXT NOT NULL REFERENCES characters(id),
  host_generation INT NOT NULL CHECK (host_generation>=1),
  puzzle_id TEXT NOT NULL CHECK (puzzle_id IN ('evening-notebook','lights-out','visitor-welcome')),
  layout_revision INT NOT NULL CHECK (layout_revision>=1),
  layout_json TEXT NOT NULL CHECK (char_length(layout_json) BETWEEN 1 AND 10000),
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  close_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  FOREIGN KEY(home_key,authority_token) REFERENCES city_home_rooms(home_key,authority_token) ON DELETE RESTRICT,
  CHECK ((status='open' AND closed_at IS NULL AND close_reason IS NULL) OR (status='closed' AND closed_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS ix_city_home_activity_open ON city_home_activities(home_key,authority_token) WHERE status='open';

CREATE TABLE IF NOT EXISTS city_home_activity_completions (
  activity_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (activity_id, character_id)
);

CREATE TABLE IF NOT EXISTS item_durability_states (
 item_id TEXT PRIMARY KEY REFERENCES item_instances(id), creation_event TEXT NOT NULL REFERENCES item_events(id),
 remaining INT NOT NULL CHECK(remaining BETWEEN 0 AND 150), revision INT NOT NULL CHECK(revision>=1));

-- Original-owner consignment title and exact-once sale receipts.
CREATE TABLE IF NOT EXISTS consignments (
 id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES item_instances(id),
 owner_account TEXT NOT NULL REFERENCES accounts(id), owner_character TEXT NOT NULL REFERENCES characters(id),
 host_account TEXT NOT NULL REFERENCES accounts(id), host_character TEXT NOT NULL REFERENCES characters(id),
 price INT NOT NULL CHECK(price BETWEEN 1 AND 1000000), host_fee_bps INT NOT NULL CHECK(host_fee_bps BETWEEN 0 AND 2000),
 expires_at TIMESTAMPTZ NOT NULL, source_hash TEXT NOT NULL CHECK(char_length(source_hash)=64),
 status TEXT NOT NULL CHECK(status IN ('offered','active','sold','cancelled','expired','party_dead')),
 buyer_character TEXT REFERENCES characters(id), settlement JSONB,
 CHECK(owner_account<>host_account AND owner_character<>host_character),
 CHECK((status='sold' AND buyer_character IS NOT NULL AND buyer_character<>owner_character AND buyer_character<>host_character AND settlement IS NOT NULL) OR (status<>'sold' AND buyer_character IS NULL AND settlement IS NULL)));

CREATE UNIQUE INDEX IF NOT EXISTS consignment_active_item ON consignments(item_id) WHERE status='active';

CREATE UNIQUE INDEX IF NOT EXISTS consignment_owner_offer ON consignments(owner_account,item_id) WHERE status IN ('offered','active');

-- Committed purchase receipts, independent of marketing opt-in. Delivery retries
-- use a stable receipt ID; no email is queued without a verified address.
CREATE TABLE IF NOT EXISTS payment_receipts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('made','wire','watch')),
  amount NUMERIC NOT NULL CHECK (amount >= 0),
  duration_seconds INT NOT NULL CHECK (duration_seconds > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INT NOT NULL DEFAULT 0,
  first_attempt_at TIMESTAMPTZ,
  abandoned_at TIMESTAMPTZ,
  claimed_until TIMESTAMPTZ,
  lease_id TEXT,
  sent_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS payment_receipts_due_idx ON payment_receipts(next_attempt_at) WHERE sent_at IS NULL;

-- Account-owned presentation and crew planning. These records grant no game authority.
CREATE TABLE IF NOT EXISTS ux_workspaces (
  account_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Durable gameplay task puzzles. Private payloads and consumed receipts are retained;
-- trusted adapters bind occurrences and consume under the job's character transaction.
-- Issuance history survives estate cleanup under its original character ID, never as heir authority.
CREATE TABLE IF NOT EXISTS task_puzzles (
  id TEXT PRIMARY KEY,
  issue_order BIGSERIAL NOT NULL,
  character_id TEXT NOT NULL REFERENCES characters(id),
  scope TEXT NOT NULL,
  target_id TEXT NOT NULL,
  context_key TEXT NOT NULL,
  version INT NOT NULL CHECK (version >= 1),
  kind TEXT NOT NULL,
  structural_signature TEXT NOT NULL,
  puzzle JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ,
  UNIQUE (character_id, scope, target_id, context_key)
);

CREATE INDEX IF NOT EXISTS ix_task_puzzles_recent ON task_puzzles(character_id, issue_order DESC);

-- Anti-speedrun pacing: rolling-24h stimulant cap and per-attacker jump cooldown
-- (direct-SQL columns outside persistCharacter's positional UPDATE).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS stim_used NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS stim_at TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS jump_at TIMESTAMPTZ;

-- Overhaul additions: syndicate bloodline codes, builder attribution, tribute & warrants,
-- intra-block goods liquidity timestamp, family join gating/invites, inbound OMR deposits,
-- and async heist readiness commitments.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS pass_owed NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS ref_code TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS builder_name TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS builder_url TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS agent_framework TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS agent_policy TEXT NOT NULL DEFAULT 'conservative_earner';

CREATE UNIQUE INDEX IF NOT EXISTS ux_account_persistent_ref_code ON account_persistent(ref_code);

ALTER TABLE goods_market_liquidity ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE goods_market_liquidity ADD COLUMN IF NOT EXISTS human_bought INT NOT NULL DEFAULT 0 CHECK (human_bought >= 0);
ALTER TABLE goods_market_liquidity ADD COLUMN IF NOT EXISTS human_sold INT NOT NULL DEFAULT 0 CHECK (human_sold >= 0);

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS open_join BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE crew_heist_members ADD COLUMN IF NOT EXISTS committed_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS gang_invites (
  gang_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  invited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (gang_id, character_id)
);

CREATE TABLE IF NOT EXISTS omr_deposits (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  account_id TEXT,
  sender_address TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE omr_deposits ALTER COLUMN account_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS syndicate_tribute (
  recruiter_account TEXT PRIMARY KEY,
  pending_cash BIGINT NOT NULL DEFAULT 0,
  lifetime_cash BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE syndicate_tribute ALTER COLUMN pending_cash TYPE BIGINT;
ALTER TABLE syndicate_tribute ALTER COLUMN lifetime_cash TYPE BIGINT;

CREATE TABLE IF NOT EXISTS syndicate_warrants (
  id TEXT PRIMARY KEY,
  creator_account TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  ref_code TEXT NOT NULL,
  kind TEXT NOT NULL,
  headline TEXT NOT NULL,
  target_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_syndicate_warrants_creator ON syndicate_warrants(creator_account);

-- Core Loops Wave 2: crime synergy chains (getaway cars + inside tips), front arson & wills,
-- manhunt counterplay, PvE drill combat edge, agent cash retainers, Commission ordinances, and RICO sweep.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS getaway_car_id TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS inside_tip_district TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS inside_tip_until TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS will_business_kind TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS drill_sharp_until TIMESTAMPTZ;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS rico_seals INT NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS rico_cleared_season INT NOT NULL DEFAULT -1;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS torched_until TIMESTAMPTZ;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS torch_shield_until TIMESTAMPTZ;

ALTER TABLE searches ADD COLUMN IF NOT EXISTS evaded BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE searches ADD COLUMN IF NOT EXISTS decoy_armed BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS agent_retainers (
  id TEXT PRIMARY KEY,
  employer_account TEXT NOT NULL,
  employer_name TEXT NOT NULL,
  gang_id TEXT,
  duty TEXT NOT NULL,
  district TEXT NOT NULL,
  reward INT NOT NULL,
  vig INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  agent_account TEXT,
  agent_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_agent_retainers_status ON agent_retainers(status, created_at);

-- Wave 5: Asynchronous drop-in District Flashpoint Co-op operations (1 row per role per 2h slot).
CREATE TABLE IF NOT EXISTS flashpoint_contributions (
  slot INT NOT NULL,
  role_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  district TEXT NOT NULL,
  power INT NOT NULL DEFAULT 10,
  contributed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled BOOLEAN NOT NULL DEFAULT false,
  payout_cash INT NOT NULL DEFAULT 0,
  payout_respect INT NOT NULL DEFAULT 0,
  PRIMARY KEY (slot, role_id),
  UNIQUE (slot, account_id)
);

CREATE INDEX IF NOT EXISTS ix_flashpoint_contrib_slot ON flashpoint_contributions (slot, settled);

CREATE TABLE IF NOT EXISTS commission_ordinance_votes (
  week INT NOT NULL,
  gang_id TEXT NOT NULL,
  ordinance TEXT NOT NULL,
  standing NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, gang_id)
);

-- Wave 3: guest recovery codes, public agent heist flag, cellblock micro-play, and district flashpoint surge.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS recovery_code_hash TEXT;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS recovery_code_issued_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_recovery_code_hash ON accounts(recovery_code_hash);

ALTER TABLE crew_heists ADD COLUMN IF NOT EXISTS open_to_agents BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS cellblock_until TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS flashpoint_claimed_slot BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS city_encounters (
  id TEXT PRIMARY KEY,
  owner_character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  owner_generation INT NOT NULL CHECK (owner_generation>=1),
  scenario_id TEXT NOT NULL CHECK (scenario_id IN ('docks-patrol','neon-patrol','foundry-patrol','brick-patrol','canal-patrol','cathedral-patrol')),
  district TEXT NOT NULL CHECK (district IN ('docks','neon','foundry','brick','canal','cathedral')),
  revision INT NOT NULL CHECK (revision>=1),
  status TEXT NOT NULL CHECK (status IN ('active','won','truce','lost','retreated','stalemate')),
  model_json TEXT NOT NULL CHECK (char_length(model_json) BETWEEN 1 AND 10000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CHECK ((status='active' AND completed_at IS NULL) OR (status<>'active' AND completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_city_encounter_active ON city_encounters(owner_character_id,owner_generation) WHERE status='active';
CREATE INDEX IF NOT EXISTS ix_city_encounter_history ON city_encounters(owner_character_id,owner_generation,created_at DESC,id DESC);

-- Wave 6: autonomous agent wakeup events, HMAC webhooks, and City 1.5 street-intel claims.
CREATE TABLE IF NOT EXISTS agent_webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  failure_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE agent_webhooks ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0;
ALTER TABLE agent_webhooks ADD COLUMN IF NOT EXISTS last_error TEXT;
CREATE INDEX IF NOT EXISTS ix_agent_webhooks_account ON agent_webhooks(account_id, active);

CREATE TABLE IF NOT EXISTS agent_wakeup_events (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_agent_wakeup_events_at ON agent_wakeup_events(created_at, id);

CREATE TABLE IF NOT EXISTS city_intel_claims (
  account_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, source_id)
);

-- Wave 7: City 1.5 B2B front supply, cash municipal concessions, PvP wounds/truces, campaign wars, dynasty heirlooms, cartel supply escrows, async heists, and collateralized loan requests.
CREATE TABLE IF NOT EXISTS business_b2b_orders (
  id TEXT PRIMARY KEY,
  buyer_account TEXT NOT NULL,
  buyer_character TEXT,
  buyer_name TEXT NOT NULL,
  district TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  seller_account TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE business_b2b_orders ADD COLUMN IF NOT EXISTS buyer_character TEXT;

CREATE TABLE IF NOT EXISTS cash_auction_bids (
  concession_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  amount BIGINT NOT NULL,
  bidder_name TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (concession_id, account_id)
);

CREATE TABLE IF NOT EXISTS character_tactical_state (
  actor_id TEXT PRIMARY KEY,
  crippled_until TIMESTAMPTZ,
  rattled_until TIMESTAMPTZ,
  cloak_until TIMESTAMPTZ,
  cloak_cd_until TIMESTAMPTZ,
  wire_rig_until TIMESTAMPTZ,
  ancestor_peak_stats INTEGER NOT NULL DEFAULT 0,
  crime_streak INTEGER NOT NULL DEFAULT 0,
  rookie_bail_used BOOLEAN NOT NULL DEFAULT false,
  buzz_until TIMESTAMPTZ,
  buzz_kind TEXT,
  buzz_cd_mult NUMERIC NOT NULL DEFAULT 1,
  buzz_rep_mult NUMERIC NOT NULL DEFAULT 1,
  buzz_cash_mult NUMERIC NOT NULL DEFAULT 1,
  buzz_success_bonus NUMERIC NOT NULL DEFAULT 0,
  buzz_jobs_left INTEGER,
  buzz_nerve_mult NUMERIC NOT NULL DEFAULT 1,
  push_luck_until TIMESTAMPTZ,
  push_luck_crime TEXT,
  push_luck_pot INTEGER NOT NULL DEFAULT 0,
  favor_jobs_left INT NOT NULL DEFAULT 0,
  favor_bonus NUMERIC NOT NULL DEFAULT 0,
  favor_max_lvl INT
);
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS crime_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS rookie_bail_used BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_until TIMESTAMPTZ;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_kind TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_cd_mult NUMERIC NOT NULL DEFAULT 1;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_rep_mult NUMERIC NOT NULL DEFAULT 1;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_cash_mult NUMERIC NOT NULL DEFAULT 1;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_success_bonus NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_jobs_left INTEGER;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS buzz_nerve_mult NUMERIC NOT NULL DEFAULT 1;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS push_luck_until TIMESTAMPTZ;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS push_luck_crime TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS push_luck_pot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS favor_jobs_left INT NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS favor_bonus NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS favor_max_lvl INT;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS season_revives_used INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS streak_freezes INT NOT NULL DEFAULT 0;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS rank_lap_until TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS rested_at TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS rested_respect NUMERIC NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS collateral_loan_requests (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL,
  borrower_account TEXT NOT NULL,
  borrower_name TEXT NOT NULL,
  district TEXT NOT NULL,
  principal BIGINT NOT NULL,
  max_vig_bps INTEGER NOT NULL,
  due_hours INTEGER NOT NULL DEFAULT 72,
  collateral_car_id TEXT,
  collateral_omr BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS convoy_contracts (
  convoy_id TEXT PRIMARY KEY,
  shipper_id TEXT NOT NULL,
  cargo_kind TEXT NOT NULL DEFAULT 'goods',
  drug_id TEXT,
  drug_qty INTEGER NOT NULL DEFAULT 0,
  drug_quality INTEGER NOT NULL DEFAULT 0,
  lead_car_id TEXT,
  escort_reward BIGINT NOT NULL DEFAULT 0,
  escort_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dynasty_heirlooms (
  account_id TEXT PRIMARY KEY,
  cash_vault_annex BOOLEAN NOT NULL DEFAULT false,
  heirloom_gun TEXT,
  heirloom_car_id TEXT
);

CREATE TABLE IF NOT EXISTS family_policies (
  gang_id TEXT PRIMARY KEY,
  probation_join BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS family_war_ops (
  war_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'skirmish',
  pts_a INTEGER NOT NULL DEFAULT 0,
  pts_b INTEGER NOT NULL DEFAULT 0,
  truce_by TEXT,
  truce_bps INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feud_tribute_escrow (
  from_account TEXT NOT NULL,
  target_account TEXT NOT NULL,
  tribute_cash BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_account, target_account)
);

CREATE TABLE IF NOT EXISTS heist_automation (
  heist_id TEXT PRIMARY KEY,
  auto_go BOOLEAN NOT NULL DEFAULT false,
  ready_since TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS municipal_concessions (
  id TEXT PRIMARY KEY,
  week INTEGER NOT NULL,
  district TEXT NOT NULL,
  kind TEXT NOT NULL,
  holder_account TEXT,
  holder_name TEXT,
  winning_bid BIGINT NOT NULL DEFAULT 0,
  closes_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS port_rendezvous_offers (
  boat_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  fee BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public_favors (
  favor_id TEXT PRIMARY KEY,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS soldier_guard_duties (
  actor_id TEXT PRIMARY KEY,
  soldier_id TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Wave 8: directed agent retainers, gear loadouts, dual heist clocks, cracked crime patterns, physical front districts & protection pads, living district pulse & customs blockades, bodyguard hazard escrows, sabotage contracts, seasonal delta snapshots, monument eras, commission lobby pots, street deed bid books, velvet rope VIP passes, parimutuel syndicate war/turf books, bounty immunities, and capo standing directives.
ALTER TABLE agent_retainers ADD COLUMN IF NOT EXISTS target_agent_account TEXT;

ALTER TABLE agent_retainers ADD COLUMN IF NOT EXISTS target_agent_name TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS gear_loadout TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS crew_heist_at TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS solo_heist_at TIMESTAMPTZ;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS tier2_active_at TIMESTAMPTZ;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS district TEXT NOT NULL DEFAULT 'docks';

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS refuse_protection BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE districts ADD COLUMN IF NOT EXISTS protection_bps INTEGER NOT NULL DEFAULT 0;

ALTER TABLE districts ADD COLUMN IF NOT EXISTS customs_blockade_until TIMESTAMPTZ;

ALTER TABLE districts ADD COLUMN IF NOT EXISTS customs_toll_bps INTEGER NOT NULL DEFAULT 500;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS season_crowns INTEGER NOT NULL DEFAULT 0;

ALTER TABLE megaprojects ADD COLUMN IF NOT EXISTS lead_gang TEXT;

ALTER TABLE megaprojects ADD COLUMN IF NOT EXISTS era_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS crime_cracked_patterns (
  account_id TEXT NOT NULL,
  crime_id TEXT NOT NULL,
  clean_wins INTEGER NOT NULL DEFAULT 0,
  cracked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, crime_id)
);

CREATE TABLE IF NOT EXISTS district_pulse (
  district TEXT NOT NULL,
  price_block BIGINT NOT NULL,
  freight_landed INTEGER NOT NULL DEFAULT 0,
  contraband_landed INTEGER NOT NULL DEFAULT 0,
  drug_dealt INTEGER NOT NULL DEFAULT 0,
  b2b_filled INTEGER NOT NULL DEFAULT 0,
  war_heat INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (district, price_block)
);

CREATE TABLE IF NOT EXISTS bodyguard_escrow (
  principal_id TEXT PRIMARY KEY,
  guard_id TEXT NOT NULL,
  bonus BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sabotage_contracts (
  id TEXT PRIMARY KEY,
  poster_character TEXT,
  poster_gang TEXT,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  district TEXT NOT NULL,
  reward BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  claimed_by TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account_season_snapshots (
  season INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  pillars_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, account_id)
);

CREATE TABLE IF NOT EXISTS commission_lobby_pots (
  id TEXT PRIMARY KEY,
  week INTEGER NOT NULL,
  motion_kind TEXT NOT NULL,
  motion_id TEXT NOT NULL,
  funder_character TEXT,
  funder_gang TEXT,
  amount BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS street_deed_offers (
  id TEXT PRIMARY KEY,
  buyer_character TEXT NOT NULL,
  buyer_account TEXT NOT NULL,
  buyer_name TEXT NOT NULL,
  street_name_lc TEXT NOT NULL,
  district TEXT NOT NULL,
  amount BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS casino_velvet_passes (
  account_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS war_book_pools (
  id TEXT PRIMARY KEY,
  event_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  side_a TEXT NOT NULL,
  side_a_name TEXT NOT NULL,
  side_b TEXT NOT NULL,
  side_b_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  closes_at TIMESTAMPTZ NOT NULL,
  winner_side TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS war_book_bets (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  side TEXT NOT NULL,
  amount BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS capo_directives (
  account_id TEXT PRIMARY KEY,
  auto_safe_rounds BOOLEAN NOT NULL DEFAULT false,
  min_rounds_take BIGINT NOT NULL DEFAULT 5000,
  auto_pad_upkeep BOOLEAN NOT NULL DEFAULT false,
  auto_repay_marker BOOLEAN NOT NULL DEFAULT false,
  auto_territory_upkeep BOOLEAN NOT NULL DEFAULT false,
  auto_repay_p2p_loan BOOLEAN NOT NULL DEFAULT false,
  preferred_district TEXT,
  priority_loop TEXT,
  daily_spend_cap BIGINT NOT NULL DEFAULT 100000,
  spent_today BIGINT NOT NULL DEFAULT 0,
  spent_day INTEGER NOT NULL DEFAULT 0,
  last_run_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE capo_directives ADD COLUMN IF NOT EXISTS auto_territory_upkeep BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE capo_directives ADD COLUMN IF NOT EXISTS auto_repay_p2p_loan BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS bounty_immunities (
  target_character TEXT NOT NULL,
  poster_key TEXT NOT NULL,
  until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (target_character, poster_key)
);

-- Wave 9: P2P Credit Integrity, War Bonds, Consignment, Anti-Monopoly Turf, Venues, Dynasty & City 1.5 Home Prep
ALTER TABLE characters ADD COLUMN IF NOT EXISTS welsher_debt BIGINT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS welsher_lender TEXT;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS diner_day INTEGER NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS diner_used INTEGER NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS second_wind_day INTEGER NOT NULL DEFAULT 0;

ALTER TABLE boats ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE account_gear ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE market_listings ADD COLUMN IF NOT EXISTS boat_id TEXT;

ALTER TABLE market_listings ADD COLUMN IF NOT EXISTS gun_id TEXT;

ALTER TABLE auction_consignments ADD COLUMN IF NOT EXISTS gear_id TEXT;

ALTER TABLE racers ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 0;

ALTER TABLE racers ADD COLUMN IF NOT EXISTS stud_fee BIGINT;

ALTER TABLE racers ADD COLUMN IF NOT EXISTS stud_at TIMESTAMPTZ;

ALTER TABLE speakeasies ADD COLUMN IF NOT EXISTS cellar_units INTEGER NOT NULL DEFAULT 0;

ALTER TABLE dynasty_heirlooms ADD COLUMN IF NOT EXISTS inscription TEXT;

ALTER TABLE dynasty_heirlooms ADD COLUMN IF NOT EXISTS generations_held INTEGER NOT NULL DEFAULT 1;

ALTER TABLE dynasty_heirlooms ADD COLUMN IF NOT EXISTS kills_logged INTEGER NOT NULL DEFAULT 0;

ALTER TABLE dynasty_heirlooms ADD COLUMN IF NOT EXISTS wins_logged INTEGER NOT NULL DEFAULT 0;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS bloodline_doctrine TEXT;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS retired_elders INTEGER NOT NULL DEFAULT 0;

ALTER TABLE vendettas ADD COLUMN IF NOT EXISTS concealed BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE crews ADD COLUMN IF NOT EXISTS objectives_total INTEGER NOT NULL DEFAULT 0;

ALTER TABLE crews ADD COLUMN IF NOT EXISTS pivot_week INTEGER NOT NULL DEFAULT 0;

ALTER TABLE crews ADD COLUMN IF NOT EXISTS pivoted_kind TEXT;

CREATE TABLE IF NOT EXISTS gang_war_bonds (
  id TEXT PRIMARY KEY,
  gang_id TEXT NOT NULL,
  holder_character TEXT,
  holder_account TEXT,
  principal BIGINT NOT NULL,
  repay_cap BIGINT NOT NULL,
  repaid BIGINT NOT NULL DEFAULT 0,
  rev_share_bps INTEGER NOT NULL DEFAULT 1500,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  funded_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS turf_contest_contributions (
  district_id TEXT NOT NULL,
  lead_gang_id TEXT NOT NULL,
  contributor_gang_id TEXT NOT NULL,
  amount BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (district_id, lead_gang_id, contributor_gang_id)
);

CREATE TABLE IF NOT EXISTS account_collection_claims (
  account_id TEXT NOT NULL,
  category TEXT NOT NULL,
  tier INTEGER NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, category, tier)
);

CREATE TABLE IF NOT EXISTS city_home_prep_buffs (
  character_id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL,
  puzzle_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Wave 21: Gameplay, Combat, Social & Economy Integrity additive columns (direct-SQL, outside CC/AC)
ALTER TABLE batches ADD COLUMN IF NOT EXISTS smuggled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS smuggled_precursors INT NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS crew_wage_debt NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS sap_at TIMESTAMPTZ;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS stocked_from_at TIMESTAMPTZ;

ALTER TABLE port_rendezvous_offers ADD COLUMN IF NOT EXISTS min_hold INT NOT NULL DEFAULT 0;

ALTER TABLE port_rendezvous_offers ADD COLUMN IF NOT EXISTS route TEXT;

ALTER TABLE port_rendezvous_offers ADD COLUMN IF NOT EXISTS target_character TEXT;

CREATE TABLE IF NOT EXISTS welsher_debts (
  borrower_id TEXT NOT NULL,
  lender_id TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (borrower_id, lender_id)
);

-- Wave 23: Deed home invitations, UX planning/community/mentors, and community mystery workshop (zero §10.4 currency mutations)
CREATE TABLE IF NOT EXISTS city_home_invitations (
  id TEXT PRIMARY KEY,
  home_key TEXT NOT NULL,
  authority_token TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  guest_account_id TEXT NOT NULL,
  guest_character_id TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_city_home_inv_owner ON city_home_invitations (owner_account_id, status);

CREATE INDEX IF NOT EXISTS ix_city_home_inv_guest ON city_home_invitations (guest_account_id, status);

CREATE TABLE IF NOT EXISTS ux_crew_planning (
  id TEXT PRIMARY KEY,
  crew_id TEXT NOT NULL,
  operation_id TEXT,
  kind TEXT NOT NULL,
  subject_id TEXT NOT NULL DEFAULT 'crew',
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  data_json TEXT NOT NULL DEFAULT '{}',
  votes_json TEXT NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_ux_crew_planning_crew ON ux_crew_planning (crew_id, kind);

CREATE TABLE IF NOT EXISTS ux_crew_community (
  id TEXT PRIMARY KEY,
  crew_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  anchor_kind TEXT,
  anchor_id TEXT,
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  revision INT NOT NULL DEFAULT 1,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_ux_crew_community_crew ON ux_crew_community (crew_id, kind);

CREATE TABLE IF NOT EXISTS ux_mentor_subjects (
  account_id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  name TEXT NOT NULL,
  specialties_json TEXT NOT NULL DEFAULT '[]',
  help_subject TEXT NOT NULL DEFAULT '',
  published_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ux_community_mysteries (
  id TEXT PRIMARY KEY,
  author_account_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL,
  template_id TEXT NOT NULL,
  scene_id TEXT NOT NULL,
  culprit_id TEXT NOT NULL,
  clue_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_ux_comm_mysteries_status ON ux_community_mysteries (status, published_at DESC);

CREATE TABLE IF NOT EXISTS ux_community_mystery_solves (
  mystery_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  solved BOOLEAN NOT NULL DEFAULT false,
  rating INT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mystery_id, account_id)
);

CREATE TABLE IF NOT EXISTS ux_questing_practice (
  account_id TEXT NOT NULL,
  exercise_id TEXT NOT NULL,
  solved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, exercise_id)
);

-- Wave 26: character-scoped escrow ownership & Ring Poker side-pot contribution tracking.
ALTER TABLE agent_retainers ADD COLUMN IF NOT EXISTS employer_character TEXT;
ALTER TABLE cash_auction_bids ADD COLUMN IF NOT EXISTS bidder_character TEXT;
ALTER TABLE poker_ring_seats ADD COLUMN IF NOT EXISTS contributed NUMERIC NOT NULL DEFAULT 0;

-- Wave 27: OAuth token_version binding, bodyguard hit-counter persistence, secret dig currency & account dig cooldown.
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS token_version INT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS guard_hits_left INT;
ALTER TABLE secrets ADD COLUMN IF NOT EXISTS dig_currency TEXT NOT NULL DEFAULT 'omr';
ALTER TABLE digs ADD COLUMN IF NOT EXISTS digger_account TEXT;

-- Track D: Async social & cold start (D1 starter crew opt-out, D2 async heist window, D3 family favors, D5 mentor welcome envelope).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS crew_autoinvite_opt_out BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE crew_heists ADD COLUMN IF NOT EXISTS async_window BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS family_favors (
  favor_id TEXT PRIMARY KEY,
  gang_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_family_favors_gang ON family_favors (gang_id);
ALTER TABLE mentorships ADD COLUMN IF NOT EXISTS welcome_at TIMESTAMPTZ;

-- Track A (Combat Safety & Rescue): free bleeding-out rescue window for allied targets.
CREATE TABLE IF NOT EXISTS bleed_outs (
  victim_id TEXT PRIMARY KEY,
  victim_account TEXT NOT NULL,
  killer_id TEXT NOT NULL,
  killer_account TEXT NOT NULL,
  killer_name TEXT NOT NULL,
  ctx TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'bleeding',
  rescued_by TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_bleed_outs_status_exp ON bleed_outs (status, expires_at);

-- Track F (Fairness, Catch-Up & Endgame Cash Sink): free offline sleep window + dynasty crown sink.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS sleep_until TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS sleep_used_day INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS dynasty_crown INT NOT NULL DEFAULT 0;

-- Levels 1-30 Retention: Go Loud Hot Loot (expirable gear, timed/crew burners, Tip-Off pity, Road to 30 milestones).
CREATE TABLE IF NOT EXISTS character_hot_loot (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  kind TEXT NOT NULL,
  equipped BOOLEAN NOT NULL DEFAULT false,
  consumed BOOLEAN NOT NULL DEFAULT false,
  obtained_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'loud'
);
CREATE INDEX IF NOT EXISTS idx_character_hot_loot_char ON character_hot_loot (character_id, consumed, equipped);

CREATE TABLE IF NOT EXISTS character_road_milestones (
  character_id TEXT NOT NULL,
  level_req INT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (character_id, level_req)
);

CREATE TABLE IF NOT EXISTS account_codex_milestones (
  account_id TEXT NOT NULL,
  count_req INT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, count_req)
);

ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS hot_loot_pity INT NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS hot_burner_id TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS hot_burner_until TIMESTAMPTZ;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS hot_burner_jobs_left INT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS hot_burner_fx TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS crew_burner_until TIMESTAMPTZ;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS crew_burner_by TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS crew_burner_fx TEXT;

ALTER TABLE character_hot_loot ADD COLUMN IF NOT EXISTS upgrade_level INT NOT NULL DEFAULT 0;
ALTER TABLE character_hot_loot ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS hot_loot_listings (
  id TEXT PRIMARY KEY,
  loot_id TEXT NOT NULL,
  seller_character_id TEXT NOT NULL,
  seller_account_id TEXT NOT NULL,
  seller_name TEXT NOT NULL,
  item_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  kind TEXT NOT NULL,
  upgrade_level INT NOT NULL DEFAULT 0,
  price_cash BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  buyer_character_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sold_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hot_loot_listings_open_loot ON hot_loot_listings (loot_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_hot_loot_listings_open ON hot_loot_listings (status, tier, price_cash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hot_loot_listings_seller ON hot_loot_listings (seller_character_id, status);
ALTER TABLE hot_loot_listings ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- Wave 32: Duel stance cooldown, hourly L16+ hot-streak push-luck, and Turf Contest street momentum
ALTER TABLE characters ADD COLUMN IF NOT EXISTS duel_style_at TIMESTAMPTZ;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS push_luck_last_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS turf_contest_momentum (
  district_id TEXT NOT NULL,
  gang_id TEXT NOT NULL,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (district_id, gang_id)
);
CREATE INDEX IF NOT EXISTS idx_turf_contest_momentum_dist ON turf_contest_momentum (district_id, points DESC);

-- Wave 35 (#42, #43, #49): Forward-only SQL migrations table and attributed mod audit.
-- Wave 35 secondary indexes are built lock-free via CREATE INDEX CONCURRENTLY in migrations/0001_wave35_indexes.sql
-- (and sweep-100 secondary indexes in migrations/0002_sweep100_indexes.sql) so populated prod upgrades avoid SHARE locks.
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE mod_actions ADD COLUMN IF NOT EXISTS by_mod TEXT;

-- Wave 36: Primary on-chain TWAP oracle state (decouples Desk/Treasury/Bonds/PLEX from 48h vig_buyback lulls)
CREATE TABLE IF NOT EXISTS market_oracle_state (
  id           INT PRIMARY KEY DEFAULT 1,
  omr_per_eth  NUMERIC NOT NULL,
  twap_24h     NUMERIC,
  twap_7d      NUMERIC,
  source       TEXT NOT NULL DEFAULT 'twap',
  block_number BIGINT,
  observed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT market_oracle_state_one CHECK (id = 1)
);

-- Depth Wave 2: Arena Season Cup Reckoning settlement archive + Citadel Fortification timestamp
CREATE TABLE IF NOT EXISTS arena_season_cups (
  season INT NOT NULL,
  cup_id TEXT NOT NULL,
  cup_name TEXT NOT NULL,
  winner_account_id TEXT,
  winner_character_id TEXT,
  winner_name TEXT,
  framework TEXT,
  metric_label TEXT NOT NULL DEFAULT '',
  metric_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, cup_id)
);
ALTER TABLE sov_structures ADD COLUMN IF NOT EXISTS fortified_until TIMESTAMPTZ;

-- Depth Wave 3: Decoupled City 1.5 PvE drill buff + Black Market WorldGraph material trading
ALTER TABLE characters ADD COLUMN IF NOT EXISTS city_drill_sharp_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS wg_market_listings (
  id TEXT PRIMARY KEY,
  seller_account_id TEXT NOT NULL,
  seller_character_id TEXT NOT NULL,
  seller_name TEXT NOT NULL,
  template_id TEXT NOT NULL,
  qty INT NOT NULL,
  price BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  buyer_account_id TEXT,
  buyer_character_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sold_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT wg_market_qty_ck CHECK (qty >= 1),
  CONSTRAINT wg_market_price_ck CHECK (price >= 1),
  CONSTRAINT wg_market_status_ck CHECK (status IN ('open', 'sold', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_wg_market_open ON wg_market_listings (status, template_id, price, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wg_market_seller ON wg_market_listings (seller_account_id, status);

-- Forever Loops Wave 1: Daily Caper (seeded 5-stop roguelike run + ghost comparison),
-- Out-of-the-Joint Safe Comeback, L1 Clean-Hands Skill Spark, Syndicate Synergies,
-- Build Share Codes, Workshop Share Codes, Speakeasy Back Booth, and 70% Citywide Referendum.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS comeback_until TIMESTAMPTZ;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS comeback_claimed_at TIMESTAMPTZ;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS comeback_away_days INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS comeback_returned_at TIMESTAMPTZ;

-- R4-H9-008: Durable per-account 40-system exploration coverage preserved across 180-day telemetry pruning.
CREATE TABLE IF NOT EXISTS account_explored_systems (
  account_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, system_id)
);
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS clean_streak INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS clean_streak_best INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS caper_best_score INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS caper_runs_completed INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS caper_streak INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS caper_last_day INT NOT NULL DEFAULT 0;

ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS last_crime_loc TEXT;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS distinct_crime_locs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS ghost_ledger_used_at TIMESTAMPTZ;

ALTER TABLE ux_community_mysteries ADD COLUMN IF NOT EXISTS share_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ux_community_mysteries_share_code
  ON ux_community_mysteries (share_code) WHERE share_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS daily_caper_runs (
  id TEXT PRIMARY KEY,
  day INT NOT NULL,
  seed_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  is_agent BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'active',
  stop_index INT NOT NULL DEFAULT 0,
  score INT NOT NULL DEFAULT 0,
  heat INT NOT NULL DEFAULT 0,
  nerve_left INT NOT NULL DEFAULT 3,
  perks_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  draft_json TEXT NOT NULL DEFAULT '[]',
  ghost_target TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  CONSTRAINT daily_caper_status_ck CHECK (status IN ('active', 'completed', 'busted'))
);
CREATE INDEX IF NOT EXISTS idx_daily_caper_day_score ON daily_caper_runs (day, score DESC, finished_at ASC);
CREATE INDEX IF NOT EXISTS idx_daily_caper_acct_day ON daily_caper_runs (account_id, day, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_daily_caper_seed_score ON daily_caper_runs (seed_code, score DESC, finished_at ASC);

CREATE TABLE IF NOT EXISTS ux_build_codes (
  code TEXT PRIMARY KEY,
  author_account_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  uses INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ux_build_codes_author ON ux_build_codes (author_account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS speakeasy_booth_toasts (
  id TEXT PRIMARY KEY,
  district_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  drink TEXT NOT NULL DEFAULT 'rye',
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_speakeasy_booth_district ON speakeasy_booth_toasts (district_id, created_at DESC);

CREATE TABLE IF NOT EXISTS city_referendum_votes (
  cycle INT NOT NULL,
  proposal_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  choice TEXT NOT NULL,
  voted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cycle, proposal_id, account_id),
  CONSTRAINT city_referendum_choice_ck CHECK (choice IN ('yes', 'no'))
);
CREATE INDEX IF NOT EXISTS idx_city_referendum_tally ON city_referendum_votes (cycle, proposal_id, choice);

-- Studio Polish Wave 1 (Stage 5 Feedback Flywheel): authenticated in-game friction & bug notes
-- with automatic screen/skin/viewport/last-error diagnostics for agent-led weekly triage waves.
CREATE TABLE IF NOT EXISTS player_feedback (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  character_id TEXT,
  character_name TEXT,
  category TEXT NOT NULL DEFAULT 'friction',
  message TEXT NOT NULL,
  screen TEXT,
  skin TEXT,
  viewport TEXT,
  character_level INT,
  last_error TEXT,
  user_agent TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT player_feedback_category_ck CHECK (category IN ('bug', 'friction', 'balance', 'audio_visual', 'idea')),
  CONSTRAINT player_feedback_status_ck CHECK (status IN ('new', 'triaged', 'shipped', 'noise'))
);
CREATE INDEX IF NOT EXISTS idx_player_feedback_created ON player_feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_player_feedback_acct_recent ON player_feedback (account_id, created_at DESC);

-- Easy Agent Launcher: bounded 24h renewable server Cloud Shifts (~90s cadence) so agents
-- launched from /play keep playing safely while the player's browser/phone tab is closed.
CREATE TABLE IF NOT EXISTS agent_cloud_shifts (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  expires_at TIMESTAMPTZ NOT NULL,
  last_tick_at TIMESTAMPTZ,
  last_action_id TEXT,
  last_action_kind TEXT,
  last_summary TEXT,
  ticks_executed INT NOT NULL DEFAULT 0,
  started_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_cloud_shifts_active
  ON agent_cloud_shifts (last_tick_at ASC NULLS FIRST, account_id ASC)
  WHERE enabled;
CREATE INDEX IF NOT EXISTS idx_agent_cloud_shifts_ip_active
  ON agent_cloud_shifts (started_ip, expires_at)
  WHERE enabled;

-- Mid/Late Game Overhaul: family specialist backup seat distinct from solo hired hand cap.
ALTER TABLE crew_heist_members ADD COLUMN IF NOT EXISTS family_backup BOOLEAN NOT NULL DEFAULT false;

-- Late-Game Active War Actions: family war-room tactical timers.
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS war_tipoff_until TIMESTAMPTZ;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS war_action_cd_until TIMESTAMPTZ;

-- Season Milestone Settlement (Opening Sprint Day-7 + Halftime Cup Day-45)
ALTER TABLE season_records ADD COLUMN IF NOT EXISTS sprint_settled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE season_records ADD COLUMN IF NOT EXISTS halftime_settled BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS season_milestone_awards (
  season INT NOT NULL,
  milestone TEXT NOT NULL,
  rank INT NOT NULL,
  account_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  is_agent BOOLEAN NOT NULL DEFAULT false,
  score INT NOT NULL DEFAULT 0,
  prestige_awarded INT NOT NULL DEFAULT 0,
  steel_awarded INT NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, milestone, rank)
);

-- War Settlement History, MVP Contributions & 72h Post-War Truce
CREATE TABLE IF NOT EXISTS family_war_contributions (
  war_id TEXT NOT NULL,
  gang_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (war_id, gang_id, character_id)
);

CREATE TABLE IF NOT EXISTS family_war_history (
  id TEXT PRIMARY KEY,
  war_id TEXT NOT NULL,
  pair_id TEXT NOT NULL,
  winner_gang TEXT,
  loser_gang TEXT,
  winner_name TEXT,
  loser_name TEXT,
  winner_score INT NOT NULL DEFAULT 0,
  loser_score INT NOT NULL DEFAULT 0,
  winner_ops INT NOT NULL DEFAULT 0,
  loser_ops INT NOT NULL DEFAULT 0,
  spoils BIGINT NOT NULL DEFAULT 0,
  garrison_stripped INT NOT NULL DEFAULT 0,
  district_pressured TEXT,
  mvp_character_id TEXT,
  mvp_name TEXT,
  mvp_points INT NOT NULL DEFAULT 0,
  truce_until TIMESTAMPTZ,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_family_war_history_pair_truce
  ON family_war_history (pair_id, truce_until DESC);

-- Wave 3: Audited invariant checkpoints, async Family Heist standby roster, and Cartel Proxy Wars
CREATE TABLE IF NOT EXISTS invariant_checkpoints (
  name TEXT PRIMARY KEY,
  baseline_drift DOUBLE PRECISION NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE characters ADD COLUMN IF NOT EXISTS heist_standby BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_id TEXT;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_name TEXT;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_ops INT NOT NULL DEFAULT 0;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_target_ops INT NOT NULL DEFAULT 0;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_started_at TIMESTAMPTZ;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_ends_at TIMESTAMPTZ;
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS cartel_war_cooldown_until TIMESTAMPTZ;

ALTER TABLE family_war_history ADD COLUMN IF NOT EXISTS war_kind TEXT NOT NULL DEFAULT 'pvp';

-- Mid/Late Game Endgame Overhaul: War -> Citadel Siege Breach + Saved Loadout Presets
ALTER TABLE sov_structures ADD COLUMN IF NOT EXISTS breach_until TIMESTAMPTZ;
ALTER TABLE sov_structures ADD COLUMN IF NOT EXISTS breach_gang TEXT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS loadout_presets TEXT;

-- Interconnected Economy V3: Two-sided WG Material Buy Orders & Family Material Locker
CREATE TABLE IF NOT EXISTS wg_material_orders (
  id TEXT PRIMARY KEY,
  buyer_account_id TEXT NOT NULL,
  buyer_character_id TEXT NOT NULL,
  buyer_name TEXT NOT NULL,
  template_id TEXT NOT NULL,
  qty INT NOT NULL,
  filled_qty INT NOT NULL DEFAULT 0,
  unit_price BIGINT NOT NULL,
  escrow_remaining BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  filled_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT wg_order_qty_ck CHECK (qty >= 1),
  CONSTRAINT wg_order_filled_ck CHECK (filled_qty >= 0 AND filled_qty <= qty),
  CONSTRAINT wg_order_price_ck CHECK (unit_price >= 50),
  CONSTRAINT wg_order_escrow_ck CHECK (escrow_remaining >= 0),
  CONSTRAINT wg_order_status_ck CHECK (status IN ('open', 'filled', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_wg_material_orders_open
  ON wg_material_orders (status, template_id, unit_price DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS gang_material_locker (
  gang_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  qty INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (gang_id, template_id),
  CONSTRAINT gang_locker_qty_ck CHECK (qty >= 0)
);

CREATE TABLE IF NOT EXISTS gang_material_donations (
  gang_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  total_units INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (gang_id, account_id)
);

-- Unified 27-Skill Grid: Permanent Account Skill Diaries & Lv 50 Skill Seals
CREATE TABLE IF NOT EXISTS account_skill_diaries (
  account_id TEXT NOT NULL,
  district TEXT NOT NULL,
  tier TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, district, tier),
  CONSTRAINT account_skill_diary_tier_ck CHECK (tier IN ('easy', 'medium', 'hard', 'elite'))
);

CREATE TABLE IF NOT EXISTS account_skill_seals (
  account_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  used_day INT NOT NULL DEFAULT 0,
  equipped BOOLEAN NOT NULL DEFAULT false,
  unlocked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, track_id)
);

-- Wave 9: Conserved Black Market Trading for Durable Workshop Tools
CREATE TABLE IF NOT EXISTS wg_tool_listings (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  durability INT NOT NULL,
  max_durability INT NOT NULL DEFAULT 100,
  seller_account_id TEXT NOT NULL,
  seller_character_id TEXT NOT NULL,
  seller_name TEXT NOT NULL,
  price BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  buyer_account_id TEXT,
  buyer_character_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sold_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT wg_tool_price_ck CHECK (price >= 100),
  CONSTRAINT wg_tool_dur_ck CHECK (durability >= 0 AND max_durability >= 1),
  CONSTRAINT wg_tool_status_ck CHECK (status IN ('open', 'sold', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_wg_tool_listings_open
  ON wg_tool_listings (status, template_id, price ASC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wg_tool_listings_seller
  ON wg_tool_listings (seller_account_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wg_tool_listings_open_item
  ON wg_tool_listings (item_id) WHERE status = 'open';

-- Wave 10: Mid/Late-Game Retention Hooks & Sinks
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS turf_payroll_at TIMESTAMPTZ;
ALTER TABLE districts ADD COLUMN IF NOT EXISTS cartel_raid_day INT;
ALTER TABLE character_hot_loot ADD COLUMN IF NOT EXISTS temper_rolls INT NOT NULL DEFAULT 0;
ALTER TABLE character_tactical_state ADD COLUMN IF NOT EXISTS loadout_insured_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS commission_stipends (
  week INT NOT NULL,
  season INT NOT NULL,
  gang_id TEXT NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  weight_bonus INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, gang_id),
  CONSTRAINT commission_stipend_amt_ck CHECK (amount >= 0),
  CONSTRAINT commission_stipend_wt_ck CHECK (weight_bonus >= 0 AND weight_bonus <= 3)
);
CREATE INDEX IF NOT EXISTS idx_commission_stipends_season ON commission_stipends (season, gang_id);

CREATE TABLE IF NOT EXISTS cash_auctions (
  lot_id TEXT PRIMARY KEY,
  cycle_id INT NOT NULL,
  perk_id TEXT NOT NULL,
  title TEXT NOT NULL,
  blurb TEXT NOT NULL,
  min_bid BIGINT NOT NULL,
  current_bid BIGINT NOT NULL DEFAULT 0,
  bidder_account TEXT,
  bidder_character TEXT,
  bidder_name TEXT,
  status TEXT NOT NULL DEFAULT 'live',
  closes_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  CONSTRAINT cash_auction_status_ck CHECK (status IN ('live', 'settled')),
  CONSTRAINT cash_auction_bid_ck CHECK (current_bid >= 0)
);
CREATE INDEX IF NOT EXISTS idx_cash_auctions_status ON cash_auctions (status, closes_at);

CREATE TABLE IF NOT EXISTS cash_auction_perks (
  account_id TEXT NOT NULL,
  perk_id TEXT NOT NULL,
  label TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, perk_id)
);

CREATE TABLE IF NOT EXISTS weekly_operations_cups (
  week INT NOT NULL,
  track_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  rank INT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  score BIGINT NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, bucket, rank)
);

-- Wave 11: Non-lethal Turf Skirmishes cooldown
ALTER TABLE characters ADD COLUMN IF NOT EXISTS skirmish_at TIMESTAMPTZ;






