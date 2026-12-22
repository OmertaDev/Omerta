# ADR: Canonical Chain Topology & Door 3 Audit Scope (`Robinhood Chain 4663`)

- **Status:** Accepted
- **Date:** 2026-12-21
- **Supersedes / Clarifies:** Prior 2026-12-20 draft targeting Ethereum Mainnet (`chainId = 1`); resolves the historical chain-ID split between `OmertaWorkEscrowV2` (`chainId = 1`) and the canonical **Robinhood Chain (`chainId = 4663`)** deployment stack while keeping retired V1 contracts frozen.
- **Companion ADR:** [ADR-MARKET-V2-CANONICAL.md](ADR-MARKET-V2-CANONICAL.md)

## Context

Over the 2026 development arc, `omerta-contracts/src/` accumulated two distinct eras of smart contracts:

1. **Market V2 + Canonical NFT/Fee/Actor Stack** (`src/market-v2/**` + `StreetDeed.sol`, `DynastyNFT.sol`, `GearVault.sol`, `OmertaFees.sol`, `StockVault.sol`), culminating in the Market V2 tokenomics architecture (`ADR-MARKET-V2-CANONICAL.md`) and the Phase 2 `StreetDeed` ERC-6551 scoped-operator TBA + atomic settlement rail (`omerta-street-deed-actor-design.md`, PR #444).
2. **Legacy V1 / Historical Research Lineage** (`OMR.sol`, `OmertaHook.sol`, `OmertaBond.sol`, `OMRStaking.sol`, `ProtocolLiquidityVault.sol`, `Denari*` / `Bank*`, `StockTokenRegistry*`, `AcquisitionConstellation*`, `RwaHealthOverlay.sol`), deployed dormant as V1 on Robinhood Chain (`chainId = 4663`) and superseded before launch.

Leaving both tiers undocumented as a single flat contract surface created two concrete Door 3 risks:
- **Chain topology ambiguity:** `OmertaWorkEscrowV2` originally hardcoded Ethereum Mainnet (`chainId = 1` + Ethereum USDC), whereas Market V2, governance Safes, `StreetDeed`, `DynastyNFT`, `OmertaFees`, and `StockVault` target **Robinhood Chain (`chainId = 4663`)**. For a `StreetDeed` ERC-6551 TBA (`OmertaStreetDeedAccountV2`) to own, authorize, and settle work directly against `OmertaWorkEscrowV2` (`fundWorkEscrow` / `allocateWorkEscrow` / `settleWorkEscrow`), all canonical contracts MUST live on Robinhood Chain (`chainId = 4663`).
- **Audit scope & CI bloat:** External auditors and CI shards treated legacy V1 contracts identically to the canonical launch surface, inflating audit surface area and causing legacy invariant suites (`StockTokenRegistryV2Invariant`) to dominate Foundry CI wall-clock time.

## Decision

### 1. Single Canonical Chain Topology — Robinhood Chain (`chainId = 4663`)

All canonical launch contracts target **Robinhood Chain (`chainId = 4663`)** (Arbitrum Orbit L2, RPC `https://rpc.mainnet.chain.robinhood.com/`, explorer `https://robinhoodchain.blockscout.com`) as one unified execution and settlement domain:

- **Market V2 Core Tokenomics & Swaps:**
  - `OmertaRestrictedOMRV2`, `OmertaPoolManagerV2`, `OmertaHookV2`, `OmertaSwapRouterV2`, `OmertaEthRewardsV2`, `OmertaEthStakingV2`, `OmertaMarketStateV2`, `OmertaStabilityControllerV2`, `OmertaGenesisCoordinatorV2`, `OmertaAuctionCoordinatorV2`, `OmertaReserveFundingV2`, `OmertaGuardedAuction`, `OmertaCharacterGuardedAuction`, `OmertaTurfV2`, `OmertaInventoryBondV2`, `OmertaCommitmentVaultV2`, `OmertaArbitrageV2`, `OmertaFamilyDistributorV2`, `OmertaGameCustodyV2`.
- **Canonical Agent & Deed Economic Rails (same `chainId = 4663` domain):**
  - `OmertaWorkEscrowV2` (ETH + canonical Robinhood Chain `USDG` `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, Paxos Global Dollar 6-decimal stablecoin, for verified agent gameplay/retainers; retains Ethereum Mainnet `chainId = 1` + Circle USDC compatibility for multi-chain proofs)
  - `StreetDeed` (ERC-721 turf ownership)
  - `OmertaStreetDeedAccountV2` + `OmertaStreetDeedSettlementV2` (Phase 2 ERC-6551 scoped-operator TBA + atomic escrow/sale settlement; binds `ERC6551Account` salt/chainId to `chainId = 4663` via live `ERC6551Registry` `0x000000006551c19487814612e58FE06813775758` so `StreetDeed` TBAs interact directly with `OmertaWorkEscrowV2`)
  - `DynastyNFT`, `GearVault`, `OmertaFees`, `FeeRevenueRouter`
  - `StockVault` (Phase 3 gated; only activated on `chainId = 4663` if RWA custody rails are explicitly approved)

Retired V1 contracts recorded in `omerta-contracts/deployments/4663/manifest.json` (`OMR`, V1 `OmertaHook`, `OmertaBond`, `OMRStaking`, `ProtocolLiquidityVault`, `VoucherClaim`, etc.) remain formally **retired and read-only** — fresh Market V2 + Wave 1 contracts are deployed cleanly on Robinhood Chain (`chainId = 4663`), reusing only the live verified 2-of-3 Governance Safe (`0xBe225658718DCb3865902437887a11830E4a9b10`), Community Safe (`0x785be68e426a382C52004e04340897F834F2FCaF`), and public operator/recipient addresses where Market V2 role separation holds.

### 2. Explicit Two-Tier Contract & Audit Partition

| Tier | Scope | Policy | Verification Command |
|---|---|---|---|
| **Tier 1 — Canonical Launch & Door 3 Audit Scope** | `omerta-contracts/src/market-v2/**`, `StreetDeed.sol`, `DynastyNFT.sol`, `GearVault.sol`, `OmertaFees.sol`, `FeeRevenueRouter.sol`, `StockVault.sol` | Sole deployable production & external audit scope. All new contract work, security reviews, and Anvil provers (`deed-actor-e2e`, `test:market-v2`, `test:eth-rewards`) target Tier 1. | `npm run test:forge:canonical` |
| **Tier 2 — Frozen Read-Only Legacy Lineage** | `OMR.sol`, `OmertaHook.sol`, `OmertaBond.sol`, `OMRStaking.sol`, `ProtocolLiquidityVault.sol`, `Bank*.sol`, `StockTokenRegistry*.sol`, `Acquisition*.sol`, `RwaHealthOverlay.sol`, `SettlementGasPool.sol`, `GenesisPlayerSale*.sol` | Retained read-only strictly for historical audit traceability and existing CI regression harnesses (`dexbot-e2e`, `stock-e2e`, `liquidity-e2e`). **MUST NOT** be deployed, mixed with Market V2, or receive new features. | Full `forge test` CI shards |

### 3. CI Verification & Launch Gate Discipline

- Full Foundry CI continues running both Tier 1 and Tier 2 suites across 4 balanced shards (with stateful `*Invariant*` suites distributed round-robin across shards) so historical regression tests remain verifiable without stalling PR feedback.
- Fast canonical-scope verification is exposed via `npm run test:forge:canonical` for rapid Door 3 iteration and auditor reproduction.
- On-chain activation remains **dormant (`configured: false`)** in production until Market V2 deployment on Robinhood Chain (`chainId = 4663`), Blockscout source verification, sealed policy checks, and explicit launch sign-off per `omerta-contracts/SECURITY-REVIEW-POLICY.md`.
