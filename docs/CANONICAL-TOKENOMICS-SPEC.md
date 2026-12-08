# OMERTÀ — Canonical Tokenomics & Release Policy Specification

> **Authority:** This document reconciles the fixed on-chain parameters in `omerta-contracts/src/market-v2/` with the live server economy levers in `src/rules.tail.ts`, `src/bank.ts`, `src/brokers.ts`, `src/business.ts`, and `BALANCE.md`. Whenever historical design notes disagree with compiled code, the compiled contract and server source win.

---

## 1. Production Activation Status (Dormant-by-Default Rail)

OMERTÀ runs as a live, playable noir mafia RPG on `https://www.omerta.fun`. **All on-chain financial rails remain inactive/dormant in production** until every launch gate clears:

- **Dormant today:** `$OMR` token launch, canonical Uniswap v4 market contracts, EIP-712 withdrawal voucher signing (`POST /v1/withdraw`), on-chain character minting (`POST /v1/character/mint`), and on-chain Deed/Gear extraction.
- **Required before activation:** verified chain configuration, funded reserve balances, isolated signing infrastructure, completed scoped security review (`omerta-contracts/SECURITY-REVIEW-POLICY.md`), and explicit founder launch approval.
- **No implied live availability:** Source code or contract parameters in this repository never imply that mainnet extraction or trading is live.

---

## 2. Fixed Supply & Asset Caps

| Asset | Fixed Supply / Cap | Allocation / Policy | Source |
|---|---|---|---|
| **`$OMR` Token** | **100,000,000 `$OMR`** (fixed) | Zero post-genesis minting; staking & activity pools distribute only earned/acquired `$OMR`, never inflationary emission. | `docs/WIKI.md`, `omerta-contracts` |
| **Street Deeds** | **2,500 Deeds** total | 1,000 earned through gameplay, 1,000 paid, 500 partnership allocation. | `docs/WIKI.md`, `src/deeds.ts` |
| **Seasonal Revives (`MAX_REVIVES_PER_SEASON`)** | **3 revives / account / 90-day season** | Enforced across street kills (`fire`), NPC hits (`npcHit`), bounty hunters (`huntWanted`), and Pen shanks (`shank`). Unspent respawn tokens remain safely on the account for the next season; counter resets at rollover. | `src/rules.tail.ts`, `src/social/combat.ts`, `src/pen.ts`, `src/worker.ts` |

---

## 3. Canonical On-Chain Market Fee Policy (Source Spec — Inactive)

Compiled constants in `OmertaPoolManagerV2.sol` and `OmertaHookV2.sol` fix the protocol fee policy with **no mutable Committee or Safe fee-change queue**:

| Component | Constant | Rate | Destination / Notes |
|---|---|---|---|
| **Base protocol fee** (buys & sells) | `BASE_FEE_BPS` | **3.50%** (`350 bps`) | Split proportionally below |
| — Developer allocation | `developer` | **1.27%** (`127 bps`) | Operations & development |
| — RWA allocation | `rwa` | **0.51%** (`51 bps`) | Real-world asset / stock vault funding |
| — Community allocation | `community` | **0.76%** (`76 bps`) | Community & player programs |
| — Protocol-Owned Liquidity (POL) | `pol` | **0.96%** (`96 bps`) | Deepens pool liquidity (receives integer rounding remainder) |
| **Holder ETH rewards allocation** | `REWARDS_BPS` | **0.50%** (`50 bps`) | Separate from base; funds native ETH staking rewards |
| **Ordinary protocol charge** | `TRADE_FEE_BPS` | **4.00%** (`400 bps`) | `BASE_FEE_BPS + REWARDS_BPS` |
| **Sell-pressure surge cap** | `MAX_SURGE_BPS` | **0.50%** (`50 bps`) | Bounded dynamic surcharge during sell spikes |
| **Maximum protocol charge** | `MAX_HOOK_BPS` | **4.50%** (`450 bps`) | `TRADE_FEE_BPS + MAX_SURGE_BPS` |
| **Genesis pool LP fee & gas** | Planned pool | **0.30%** + gas | Outside protocol charge; opening buy charges and caps are disabled |

- **Native ETH staking terms:** Per-deposit **30-day minimum withdrawal lock**. Matured principal continues earning until withdrawn, without renewal.

---

## 4. Live Game Economy & 3-Month Season Cadence

| Lever | Canonical Value | Purpose | Source |
|---|---|---|---|
| **Season Length (`SEASON_LEN`)** | **90 days (3 months)** | Supports multi-month family campaigns, turf wars, and dynasty arcs without abrupt monthly resets. | `src/rules.tail.ts` |
| **Season Phases (`SEASON_PHASES`)** | Opening (days 1–14), Long Game (days 15–76), Reckoning (days 77–90) | Final 14 days accelerate turf contests (`contestMsMult: 0.5`, `floorMult: 0.75`, `watchWindowMult: 0.5`); RICO window opens on day 83 (`SEASON_RICO_WINDOW_START = 83`). | `src/rules.tail.ts` |
| **Post-Rollover Front Efficiency (`seasonalStandingEfficiency`)** | **25% floor at Level 1 → 100% at `cat.lvl`** | Preserved fronts carried into a new season run on a skeleton crew until the heir rebuilds seasonal rank, eliminating Day-1 billionaire rollover inflation. | `src/business.ts` |
| **Bank & Broker AI Share Cap (`AGENT_MAX_SHARE`)** | **50% combined cap** | Verified autonomous agent accounts (`agent_flag = true`; house agents and NPCs excluded) cannot exceed 50% of any daily City Pool (`src/bank.ts`) or 7-day Broker Stock Pool (`src/brokers.ts`) epoch whenever human players also qualify. | `src/bank.ts`, `src/brokers.ts` |
| **The Window (One-Way)** | `$OMR` → game cash only | Players may redeem `$OMR` for in-game cash from a funded till; game cash can never be converted back into `$OMR` (`swap` / `launder` to `$OMR` remain retired). | `src/exchange.ts`, `AGENTS.md` |
| **Bank Interest Taper** | 2% / 12h up to `$10M`, **0% marginal above `$10M`** | Prevents compounding idle cash whales (`BANK_TAPER_ABOVE = 10_000_000`, `BANK_TAPER_KEEP = 0`). | `src/rules.tail.ts`, `BALANCE.md` |
| **Pre-Chain Referral Qualification (`REFERRAL_PRECHAIN_MODE`)** | Enabled in production (`render.yaml`) | Verified non-guest / wallet-linked human recruits qualify at Level 8 + 40 jobs + 3 daily check-ins + `$25,000` net worth + trusted distinct IP while on-chain character minting remains dormant. Agent recruits, clicks, and raw signups never qualify. | `src/game.ts`, `src/growth.ts` |

---

## 5. Verification & Invariant Policy

Every economy lever above is mechanically enforced by automated tests:

- `test/levers.js` pins signed economy constants (`SEASON_LEN`, `SEASON_PHASES`, `MAX_REVIVES_PER_SEASON`, bank taper, combat loot, and extraction caps) against `BALANCE.md`.
- `test/current-copy.js` checks public copy against live Solidity constants in `OmertaPoolManagerV2.sol` and `OmertaHookV2.sol`.
- `src/invariants.ts` (§10.4) enforces zero-drift cash and `$OMR` accounting across every ledgered action and nightly worker audit.
