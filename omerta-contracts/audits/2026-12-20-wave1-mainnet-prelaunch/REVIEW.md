# OMERTÀ Robinhood Chain (`chainId = 4663`) Wave 1 + Route B Pre-Launch Security Review

- **Review date:** 2026-12-21 (America/New_York; supersedes the 2026-12-20 Ethereum Mainnet `chainId = 1` draft in PR `#446`)
- **Policy:** [OMERTÀ Security Review Policy](../../SECURITY-REVIEW-POLICY.md) (owner decision 2026-09-08)
- **Canonical ADRs:** [ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md](../../../docs/ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md) · [ADR-MARKET-V2-CANONICAL.md](../../../docs/ADR-MARKET-V2-CANONICAL.md)
- **Supersedes / Extends:** [2026-12-16-market-v2-arch-upgrades](../2026-12-16-market-v2-arch-upgrades/REVIEW.md) and PR `#446` (`bc181e31b`) — retargets the entire canonical Wave 1 + Route B deployment stack to **Robinhood Chain (`chainId = 4663`)**, binds `OmertaWorkEscrowV2` to canonical Paxos `USDG` (`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals) on `4663` (retaining `USDC` on `chainId = 1`), closes Paxos `USDG.increaseApproval`/`decreaseApproval` tracking in `OmertaStreetDeedAccountV2`, wires `ArbSys` L2 auction clock handling in `DeployWave1Mainnet.s.sol`, and restores `4663` defaults across backend/UI/tools.
- **Release phase:** Pre-deployment repository release candidate (`Tested` locally & on live Robinhood Chain `4663` fork). **No production Market V2 contracts have been deployed, funded, or activated by this review.**
- **Base commit & branch:** Branched from `main` `bc181e31b9c78cae9de7c6e30310ae548d0b3545` onto `fix/robinhood-chain-4663-wave1`.

---

## 1. Source, Toolchain & Wave 1 Scope

### Compiler & toolchain pins
- **Foundry:** `forge 1.7.1`, `solc 0.8.38+commit.1835d247`, `evm_version = "cancun"` (verified against live Robinhood Chain `4663` `arbOSVersion = 116`), `optimizer = true`, `optimizer_runs = 800`, `extra_output = ["storageLayout", "irOptimized"]`.
- **IR policy:** `viaIR = true` for `src/market-v2/Omerta*.sol` & `test/market-v2/*.sol`; `viaIR = false` for `src/market-v2/core/OmertaPoolManagerV2.sol`, `src/genesis-auction/**`, and `src/{OmertaFees,FeeRevenueRouter,DynastyNFT,StreetDeed}.sol`.
- **Static analysis:** Slither `0.11.6` (post-remediation raw JSON SHA-256 `62b0f0eda0eda2aeef79331ded7f333f437944e600d58587d2cd8234928abf0e`, `282` raw diagnostics, **0 unresolved High/Critical**).

### Approved Wave 1 + Route B Robinhood Chain (`chainId = 4663`) Deployment Scope (22 Instances / 21 Artifacts)
1. **Market V2 Core (12 instances):** `OmertaRestrictedOMRV2`, 2× `OmertaReserveFundingV2` (tranches `0` POL & `5` Reserve), `OmertaEthStakingV2`, `OmertaCreate1AnchorV2` (isolates `OmertaEthRewardsV2` from EOA nonce drift), `OmertaPoolManagerV2`, `OmertaPositionDescriptorV2` (chain-neutral metadata embedding dynamic `block.chainid == 4663`), `OmertaPositionManagerV2` (`ArbSys.arbBlockNumber()` L2 clock), `OmertaSwapRouterV2`, `OmertaHookV2` (CREATE2 mined `0x35C4`, `ArbSys` L2 clock), `OmertaMarketStateV2`, `OmertaEthRewardsV2`.
2. **Route B Ungated Public Genesis (2 instances):** `OmertaGenesisCoordinatorV2` (`50%` ETH to full-range LP locked `90 days`, residual `40%` Treasury / `36%` Vig / `24%` Founder), `OmertaGuardedAuction` (`60,000,000 OMR` public sale, `20 ETH` minimum raise, `30,001,000 OMR` coordinator LP reserve, 5-day Robinhood Chain `3,900,000`-block default uniform 128-segment schedule calibrated to `ArbSys.arbBlockNumber()` at `~111 ms/block`, `claimBlock == endBlock`).
3. **Game OMR Custody (1 instance):** `OmertaGameCustodyV2` (bound to `OmertaGenesisCoordinatorV2`, `100,000 OMR/day` withdrawal cap, activated post-auction after reserve funding).
4. **Non-OMR Tier 1 Economic & Identity Rails (7 instances):** `OmertaFees` (`100%` DEV mint fee, `2500` vigBps), `FeeRevenueRouter` (`50/25/10/15` non-mint fee split), `DynastyNFT` (soulbound ERC-5192), `StreetDeed` (ERC-721), `OmertaWorkEscrowV2` (`block.chainid == 4663` + canonical Paxos `USDG` `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals), `OmertaStreetDeedAccountV2` (scoped-operator ERC-6551 TBA with Paxos `increaseApproval`/`decreaseApproval` tracking), `OmertaStreetDeedSettlementV2` (atomic state/balance-pinned settlement via canonical live `ERC6551Registry` `0x000000006551c19487814612e58FE06813775758`).
5. **Verified Live Robinhood Chain (`4663`) External Dependencies & Reused Public Accounts:**
   - **Governance Safe (LIVE 2-of-3 Safe v1.4.1, `171B`):** `0xBe225658718DCb3865902437887a11830E4a9b10`
   - **Community Safe (LIVE 2-of-3 Safe v1.4.1, `171B`):** `0x785be68e426a382C52004e04340897F834F2FCaF`
   - **Deployer EOA (clean undelegated `0B` EOA, `~0.17 ETH` funded on `4663`):** `0x5aE54B5555ae5dC9F899e03cB9aaC74dCcDc4E7E`
   - **External Infra (all verified live on `4663`):** `Permit2` (`0x000000000022D473030F116dDEE9F6B43aC78BA3`), `CREATE2` (`0x4e59b44847b379578588920cA78FbF26c0B4956C`), `WETH9` (`0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73`), `USDG` (`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`), `ERC6551Registry` (`0x000000006551c19487814612e58FE06813775758`).
   - **Retired V1 contracts in `omerta-contracts/deployments/4663/manifest.json`:** Remain frozen and unused.

### Explicitly Deferred / Excluded from Wave 1
- `GearVault` (deferred pending dedicated Market V2 `GearMinter`, since `OmertaGameCustodyV2` strictly rejects `kind != 0`), `StockVault` (Phase 3 RWA gate), `OmertaStabilityControllerV2`, `OmertaInventoryBondV2`, `OmertaTurfV2`, `OmertaTurfLiquidityControllerV2`, `OmertaTurfFeeBridgeV2`, `OmertaGameSettlementV2`, `OmertaFamilyDistributorV2`, `OmertaCommitmentVaultV2`, `OmertaArbitrageV2`, and all frozen Tier 2 legacy V1 contracts.

---

## 2. Independent Adversarial Reviews (`fp-check`) & Remediation Record

### Pass 2 (2026-12-21 — Robinhood Chain `4663` Retarget)
An independent adversarial reviewer audited the `4663` retarget diff against live Robinhood Chain `4663` state and bytecode, surfacing **4 confirmed TRUE POSITIVES** (1 High, 2 Medium, 1 Low) and clearing 8 surfaces:

| ID | Severity | Surface | Defect Summary | Remediation & Post-Fix Retest |
| --- | --- | --- | --- | --- |
| `4663-TP-1` | **High** | `OmertaStreetDeedAccountV2.sol`, live Paxos `USDG` (`0x5fc5360D...`) | Live Paxos `USDG` on Robinhood Chain `4663` implements `increaseApproval(address,uint256)` (`0xd73dd623`) and `decreaseApproval(address,uint256)` (`0x66188463`) instead of OZ `increaseAllowance`/`decreaseAllowance`. Calling `USDG.increaseApproval` via `tba.execute` bypassed `_recordApprovalSideEffects`, leaving `activeTrackedApprovals == 0` and permitting a post-settlement `USDG` drain through `OmertaStreetDeedSettlementV2.fillAsk(..., requireCleanApprovals: true)`. | Added `SEL_ERC20_INCREASE_APPROVAL` (`0xd73dd623`) and `SEL_ERC20_DECREASE_APPROVAL` (`0x66188463`) to `OmertaStreetDeedAccountV2._recordApprovalSideEffects` under the canonical `uint8(1)` ERC-20 tracked-approval key. Verified in unit test (`StreetDeedActorV2Test.test_paxosIncreaseApprovalTrackedAndBlocksCleanSettlement`) AND live against real Paxos `USDG` on Robinhood Chain `4663` fork (`Wave1MainnetDeployV2Test`). |
| `4663-TP-2` | Medium | `DeployWave1Mainnet.s.sol`, `.env.wave1-mainnet.example` | Arbitrum Nitro `ArbSys` (`0x64`) carries `0xfe` sentinel bytecode on `4663`, causing local `revm` simulation of vendored `BlockNumberish` to burn 63/64 gas and embed `_USE_ARB_SYS = false` instead of live `_USE_ARB_SYS = true` in `OmertaGuardedAuction.codehash` (`Setup 7`). | Capped `currentAuctionClock()` `staticcall` to `50_000` gas, added `encodeLiveGuardedAuctionOperatorCall(address)` to derive live `Setup 7` calldata post-broadcast, suppressed printing stale `Setup 7` hex when running under unemulated revm `0xfe`, and documented required `--broadcast --slow --skip-simulation` flags for Robinhood Chain `4663`. |
| `4663-TP-3` | Medium | `src/chain.ts:1838`, `src/server.ts:2592` | Stale `|| 1` default in `siweLinkParams()` and `walletConnect` config stamped dormant SIWE challenges with `Chain ID: 1` instead of `4663`. | Restored `|| 4663` default in both files; verified via `test/chain.js` and `npm run lint`. |
| `4663-TP-4` | Low | `src/identity-checkout.ts:45`, `tools/deed-actor-e2e.js`, `REVIEW.md` | Stale `chainId 1` error text in `identity-checkout.ts`, `USDC` label in `4663` `deed-actor-e2e.js`, and `chainId 1` review doc. | Updated error text to Robinhood Chain `4663` / Ethereum `1`, updated `deed-actor-e2e.js` to `4663` + `USDG` (8/8 Anvil steps PASS), and refreshed this `REVIEW.md`. |

### Pass 1 (2026-12-20 — Wave 1 Core / Route B Baseline, PR `#446`, retained)
- `TP-1` (High, fixed): Cross-chain cadence mismatch in `tools/player-genesis-deployment-plan.js` (`cadence.chainId === m.chainId` enforced).
- `TP-2` (High, fixed): EIP-7702 `ContractHolder` / recipient guards, mandatory `requireCommunitySafeContract`, infra/role collision checks, canonical stablecoin/WETH9 pre-checks, and `1e12` modulo checks in `DeployWave1Mainnet.s.sol`.
- `TP-3` (High, **accepted pre-auction follow-up**): In-console `playerGenesisAction` and `/v1/genesis-auction` remain safely dormant (`503 genesis_not_ready`) on legacy Route A (`OmertaCharacterGuardedAuction`); migrate to Route B (`OmertaGuardedAuction` on `4663`) before opening in-console public bidding.
- `TP-4`/`TP-5`/`TP-6` (Medium/Low, fixed): `vm.readCallers()` broadcaster resolution, clean undelegated deployer enforcement, 3-day Safe signing delay before auction open, `VoucherClaim` chain mismatch gating, `CHAIN_ID` in DeFi cache fingerprint, and exact Base64 `tokenURI` test.

---

## 3. Executed Post-Remediation Verification Evidence

| Check / Suite | Tool & Version | Scope | Outcome |
| --- | --- | --- | --- |
| Canonical Tier 1 Foundry suite | `forge 1.7.1`, `solc 0.8.38` | `npm run test:forge:canonical` (`test/market-v2/*.t.sol`, `StreetDeed`, `DynastyNFT`, `GearVault`, `StockVault` — unit + 512-run fuzz + stateful invariants) | **PASS:** 61 suites, **639 passed, 0 failed**, 2 opt-in legacy fork tests skipped |
| **Live Robinhood Chain `4663` Fork Rehearsal** | `forge 1.7.1` + `--fork-url https://rpc.mainnet.chain.robinhood.com/` | `Wave1MainnetDeployV2Test` against live `4663` `Permit2`, `WETH9`, Paxos `USDG`, `ERC6551Registry`, `CREATE2`, Governance Safe, Community Safe, and Deployer EOA | **PASS:** **3/3 passed** (full 22-contract deploy → 19-call Safe setup + `sealPolicy()` → Route B 60M/30.001M funding → 3.9M-block 5d auction → 25 ETH bid → graduation → `migrate()` → 90d LP lock → ETH-only swap → `collectAndFund()` → `GameCustody` → `OmertaFees`/`FeeRevenueRouter` → real Paxos `USDG` `OmertaWorkEscrowV2` settlement & `increaseApproval`/`decreaseApproval` TBA tracking → `ArbSys` L2 clock divergence proof) |
| Read-only live `4663` `forge script` dry-run | `forge 1.7.1` | `DeployWave1Mainnet.s.sol` against `https://rpc.mainnet.chain.robinhood.com/` (`--sender 0x5aE54B...`, no `--broadcast`) | **PASS:** all 23 transactions simulated cleanly (`0` broadcasts) |
| EIP-170 contract size gate | `node tools/check-contract-sizes.mjs` | All 28 production Market V2 & Genesis contracts | **PASS:** 28/28 within limits |
| Bundled ABI packs | `market-v2-core-abi-pack.js --check` & `eth-rewards-abi-pack.js --check` | Parity against `out/` | **PASS** |
| Static analysis (Slither) | `slither 0.11.6` | Full `omerta-contracts` workspace (`282` raw diagnostics, SHA-256 `62b0f0eda0eda2aeef79331ded7f333f437944e600d58587d2cd8234928abf0e`) | **PASS:** 0 diagnostics in `OmertaPositionDescriptorV2`, `DeployWave1Mainnet`, `DeployMarketV2`, `OmertaFees`, `DynastyNFT`, `StreetDeed`; 5 pre-existing triaged false positives in `OmertaWorkEscrowV2`, `OmertaStreetDeedAccountV2`, `OmertaStreetDeedSettlementV2`; **0 unresolved High/Critical** |
| Real-chain Anvil `4663` actor prover | `npm run deed-actor-e2e` | Compiled bytecode on Anvil `chainId = 4663` + `USDG` (`0x5fc5360D...`) | **PASS:** 8/8 asserted Anvil steps |
| Backend lint, types & regression suites | `npm run lint`, `prelaunch-defi-keepers`, `player-genesis-deployment`, `test:identity-checkout`, `test:eth-rewards`, `current-copy`, `chain` | Full `4663` primary + `1` compatibility coverage | **PASS:** 0 lint/type warnings, all suites green |

---

## 4. Scope-Specific Conclusion & Remaining Pre-Broadcast Owner Operations

- **Contract & deployment tooling readiness:** All 22 Wave 1 + Route B **Robinhood Chain (`chainId = 4663`)** contract instances, atomic Safe setup/funding/activation batch generators, and backend/keeper/checkout/staking rails pass canonical Foundry suites, live Robinhood Chain `4663` fork rehearsal, Slither static analysis, and two independent adversarial `fp-check` passes with **0 unresolved High/Critical defects**.
- **Required owner steps BEFORE / DURING live Robinhood Chain (`4663`) broadcast:**
  1. **No Phase 0 Safe deploy or deployer swap needed:** Both 2-of-3 Safes (`0xBe225658...`, `0x785be68e...`) are already live on `4663`, and deployer `0x5aE54B55...` is a clean undelegated EOA already funded with `~0.17 ETH` (actual broadcast gas at `0.02 gwei` is `~0.002 ETH`).
  2. **Confirm Guardian EOA:** Default in `.env.wave1-mainnet.example` is Safe Owner 2 (`0x4C2292aAD85Ba677996CDE8afae279daA7bDC9e6`, strictly distinct from Keeper `0x6744b7c6...` and Safe `0xBe225658...`). Override only if you want a different hardware EOA.
  3. **Sample fresh 5-day block cadence right before broadcast:** Run `node tools/genesis-cadence-sample.js --rpc-url https://rpc.mainnet.chain.robinhood.com/ --rpc-class public` and plug the measured 3-day start delay / 5-day duration into `WAVE1_AUCTION_START_DELAY_BLOCKS` and `WAVE1_AUCTION_DURATION_BLOCKS` (current live default: `2,340,000` / `3,900,000` L2 blocks @ `~111 ms/block`).
  4. **Broadcast with Nitro-safe flags & refresh Safe Setup Call #7:** Run `forge script script/DeployWave1Mainnet.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com/ --broadcast --slow --skip-simulation` (with hardware wallet / keystore signer), then generate Safe Setup Call #7 from live RPC via `forge script script/DeployWave1Mainnet.s.sol --sig "encodeLiveGuardedAuctionOperatorCall(address)" <GUARDED_AUCTION> --rpc-url https://rpc.mainnet.chain.robinhood.com/` so `OmertaRestrictedOMRV2.setOperator` pins the live `_USE_ARB_SYS = true` runtime codehash.
  5. **Pre-auction console UI follow-up (`TP-3`):** Migrate `/v1/genesis-auction` and `public/index.html` `playerGenesisAction` from legacy Route A to Route B (`OmertaGuardedAuction` on `4663`) before opening public auction bidding inside the web console (remains safely dormant at `503 genesis_not_ready` until enabled).
