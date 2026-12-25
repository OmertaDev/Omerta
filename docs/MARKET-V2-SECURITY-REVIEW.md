# Omertà Market V2 Security Review (2026-12-25)

The full pinned-commit security review package for all 29 Solidity contracts under `omerta-contracts/src/market-v2/` — following `omerta-contracts/SECURITY-REVIEW-POLICY.md` — lives at:

- **Full Evidence Package:** [`omerta-contracts/audits/2026-12-25-market-v2-full-adversarial-audit/REVIEW.md`](../omerta-contracts/audits/2026-12-25-market-v2-full-adversarial-audit/REVIEW.md)
- **Executable Foundry Regression & PoC Suite:** [`omerta-contracts/test/market-v2/AuditRemediation2026V2.t.sol`](../omerta-contracts/test/market-v2/AuditRemediation2026V2.t.sol)

## Executive Summary

- **Baseline Commit Audited:** `599e11f640b751bc13a47fcc5bff886066a86d23` (`solc 0.8.38`, `optimizer_runs = 800`, `evm_version = "cancun"`, `forge 1.7.1`, `slither 0.11.6`).
- **Findings Remediated & Verified:**
  - **3 High:** `OmertaGenesisCoordinatorV2` paired-sale `minimumTokenReserve()` ETH-rounding unit mismatch (`MV2-01`), smart-wallet codehash revocation LP/bond trap in `OmertaPositionManagerV2` & `OmertaInventoryBondV2` (`MV2-02`), and `OmertaGameSettlementV2.archiveLane()` incomplete `CRIT-1` siege-expiry omission (`MV2-03`).
  - **6 Medium:** `OmertaGameSettlementV2.setFamilyTreasury()` post-expiry siege fee diversion (`MV2-04`), `OmertaStabilityControllerV2.regenerate()` 1-wei recovery-window dust griefing (`MV2-05`), `OmertaCommitmentVaultV2.withdraw()` `safeTransferFrom` lockup for non-`IERC721Receiver` contracts (`MV2-06`), `OmertaGameSettlementV2` `MAX_ACTIVE_LANES = 64` contiguous-season deadlock (`MV2-07`), `OmertaPoolManagerV2` ERC-6909 `mint()` recipient gate + `burn()` `OMR_NET_SLOT` enforcement (`MV2-08`), and missing `renounceOwnership()` guards on `OmertaTurfV2` & `OmertaCommitmentVaultV2` (`MV2-09`).
  - **7 Low / Defense-in-Depth + 2 Repaired Invariant Suites:** `OmertaSwapRouterV2` post-unlock ETH payout ordering (`MV2-10`), `OmertaAuctionCoordinatorV2.playerClaimsOpen()` graduation check (`MV2-11`), `OmertaHookV2._openingRate()` exact gross-up & `ArbSys` gas caps (`MV2-12`), `OmertaCommitmentVaultV2` fresh invalid-epoch anchor break (`MV2-13`), `OmertaFamilyDistributorV2` `SignatureChecker` ERC-1271 leader support (`MV2-14`), `OmertaRestrictedOMRV2` / `OmertaPoolManagerV2` / `OmertaTurfLiquidityControllerV2` hygiene (`S1-L2`, `S1-I1`, `S3-05`), plus repaired `vm.prank` handlers in `PolicyLifecycleInvariantV2.t.sol` and `RedBlueGlobalInvariantV2.t.sol`.
- **Verification:** `65` Market V2 Foundry suites (`574 passed, 0 failed, 2 opt-in RPC fork skipped`), all `28` production contracts within EIP-170 `<= 22,500 B` limits (`OmertaPositionManagerV2` 22,426 B, `OmertaPoolManagerV2` 22,423 B), updated ABI packs (`eth-rewards` & `market-v2-core`), updated genesis-deploy trust bundle (`public/genesis-deploy-artifact.js`), and `0` new High Slither alerts across 392 contracts.
- **On-Chain Activation Notice:** This review covers source and compiled-bytecode verification only; mainnet/chain-4663 deployment, Safe ceremonies, and production rail activation remain separate gated operations.
