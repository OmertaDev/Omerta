# ADR: Canonical Chain Topology & Door 3 Audit Scope (`chainId = 1`)

- **Status:** Accepted
- **Date:** 2026-12-20
- **Supersedes / Clarifies:** Legacy V1 `Robinhood Chain (4663)` deployment references in pre-Market-V2 docs and manifests; resolves historical chain-ID split between `OmertaWorkEscrowV2` (`chainId = 1`) and `StreetDeed` / `StockVault` (`4663`).
- **Companion ADR:** [ADR-MARKET-V2-CANONICAL.md](ADR-MARKET-V2-CANONICAL.md)

## Context

Over the 2026 development arc, `omerta-contracts/src/` accumulated two distinct eras of smart contracts:

1. **Market V2 + Canonical NFT/Fee/Actor Stack** (`src/market-v2/**` + `StreetDeed.sol`, `DynastyNFT.sol`, `GearVault.sol`, `OmertaFees.sol`, `StockVault.sol`), culminating in the Market V2 tokenomics architecture (`ADR-MARKET-V2-CANONICAL.md`) and the Phase 2 `StreetDeed` ERC-6551 scoped-operator TBA + atomic settlement rail (`omerta-street-deed-actor-design.md`, PR #444).
2. **Legacy V1 / Historical Research Lineage** (`OMR.sol`, `OmertaHook.sol`, `OmertaBond.sol`, `OMRStaking.sol`, `ProtocolLiquidityVault.sol`, `Denari*` / `Bank*`, `StockTokenRegistry*`, `AcquisitionConstellation*`, `RwaHealthOverlay.sol`), originally explored against Robinhood Chain (`chainId = 4663`) and superseded before launch.

Leaving both tiers undocumented as a single flat contract surface created two concrete Door 3 risks:
- **Chain topology ambiguity:** `OmertaWorkEscrowV2` targets Ethereum Mainnet (`chainId = 1`), whereas legacy deployment docs still referenced `4663` for `StreetDeed`/`StockVault`. For a `StreetDeed` ERC-6551 TBA (`OmertaStreetDeedAccountV2`) to own, authorize, and settle work directly against `OmertaWorkEscrowV2` (`allocateWorkEscrow` / `claimWorkEscrow`), both contracts MUST live on the same canonical chain.
- **Audit scope & CI bloat:** External auditors and CI shards treated legacy V1 contracts identically to the canonical launch surface, inflating audit surface area and causing legacy invariant suites (`StockTokenRegistryV2Invariant`) to dominate Foundry CI wall-clock time.

## Decision

### 1. Single Canonical Chain Topology — Ethereum Mainnet (`chainId = 1`)

All canonical launch contracts target **Ethereum Mainnet (`chainId = 1`)** as one unified execution and settlement domain:

- **Market V2 Core Tokenomics & Swaps:**
  - `OmertaRestrictedOMRV2`, `OmertaPoolManagerV2`, `OmertaHookV2`, `OmertaSwapRouterV2`, `OmertaEthRewardsV2`, `OmertaEthStakingV2`, `OmertaMarketStateV2`, `OmertaStabilityControllerV2`, `OmertaGenesisCoordinatorV2`, `OmertaAuctionCoordinatorV2`, `OmertaReserveFundingV2`, `OmertaGuardedAuction`, `OmertaCharacterGuardedAuction`, `OmertaTurfV2`, `OmertaInventoryBondV2`, `OmertaCommitmentVaultV2`, `OmertaArbitrageV2`, `OmertaFamilyDistributorV2`, `OmertaGameCustodyV2`.
- **Canonical Agent & Deed Economic Rails (same `chainId = 1` domain):**
  - `OmertaWorkEscrowV2` (USDC work escrow for verified agent gameplay/retainers)
  - `StreetDeed` (ERC-721 turf ownership)
  - `OmertaStreetDeedAccountV2` + `OmertaStreetDeedSettlementV2` (Phase 2 ERC-6551 scoped-operator TBA + atomic escrow/sale settlement; binds `ERC6551Account` salt/chainId to `chainId = 1` so `StreetDeed` TBAs interact directly with `OmertaWorkEscrowV2`)
  - `DynastyNFT`, `GearVault`, `OmertaFees`
  - `StockVault` (Phase 3 gated; only activated on `chainId = 1` if RWA custody rails are explicitly approved)

Dormant `chainId = 4663` manifests (`omerta-contracts/deployments/4663/manifest.json`) are formally **retired and read-only**. No new production contracts, TBAs, or escrows will be deployed to `4663`.

### 2. Explicit Two-Tier Contract & Audit Partition

| Tier | Scope | Policy | Verification Command |
|---|---|---|---|
| **Tier 1 — Canonical Launch & Door 3 Audit Scope** | `omerta-contracts/src/market-v2/**`, `StreetDeed.sol`, `DynastyNFT.sol`, `GearVault.sol`, `OmertaFees.sol`, `StockVault.sol` | Sole deployable production & external audit scope. All new contract work, security reviews, and Anvil provers (`deed-actor-e2e`, `test:market-v2`, `test:eth-rewards`) target Tier 1. | `npm run test:forge:canonical` |
| **Tier 2 — Frozen Read-Only Legacy Lineage** | `OMR.sol`, `OmertaHook.sol`, `OmertaBond.sol`, `OMRStaking.sol`, `ProtocolLiquidityVault.sol`, `Bank*.sol`, `StockTokenRegistry*.sol`, `Acquisition*.sol`, `RwaHealthOverlay.sol`, `SettlementGasPool.sol`, `GenesisPlayerSale*.sol` | Retained read-only strictly for historical audit traceability and existing CI regression harnesses (`dexbot-e2e`, `stock-e2e`, `liquidity-e2e`). **MUST NOT** be deployed, mixed with Market V2, or receive new features. | Full `forge test` CI shards |

### 3. CI Verification & Launch Gate Discipline

- Full Foundry CI continues running both Tier 1 and Tier 2 suites across 4 balanced shards (with stateful `*Invariant*` suites distributed round-robin across shards) so historical regression tests remain verifiable without stalling PR feedback.
- Fast canonical-scope verification is exposed via `npm run test:forge:canonical` for rapid Door 3 iteration and auditor reproduction.
- On-chain activation remains **dormant (`configured: false`)** in production until Market V2 deployment on `chainId = 1`, explorer source verification, sealed policy checks, and explicit launch sign-off per `omerta-contracts/SECURITY-REVIEW-POLICY.md`.
