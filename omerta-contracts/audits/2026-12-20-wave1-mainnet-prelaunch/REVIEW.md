# OMERTÀ Ethereum Mainnet (`chainId = 1`) Wave 1 + Route B Pre-Launch Security Review

- **Review date:** 2026-12-20 (America/New_York)
- **Policy:** [OMERTÀ Security Review Policy](../../SECURITY-REVIEW-POLICY.md) (owner decision 2026-09-08)
- **Canonical ADRs:** [ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md](../../../docs/ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md) · [ADR-MARKET-V2-CANONICAL.md](../../../docs/ADR-MARKET-V2-CANONICAL.md)
- **Supersedes / Extends:** [2026-12-16-market-v2-arch-upgrades](../2026-12-16-market-v2-arch-upgrades/REVIEW.md) (adds PR `#444` `StreetDeed` ERC-6551 TBA + atomic settlement, PR `#445` `chainId = 1` topology ADR, chain-neutral `OmertaPositionDescriptorV2`, unified Wave 1 + Route B Ethereum Mainnet deploy script `DeployWave1Mainnet.s.sol`, and `chainId = 1` backend/planner/UI alignment).
- **Release phase:** Pre-deployment repository release candidate (`Tested` locally & on live Ethereum Mainnet fork). **No mainnet contracts have been deployed, funded, or activated by this review.**
- **Base commit & branch:** Branched from `main` `8791c03877f62f47daa48b15e77dbf4d9317bc55` onto `feat/mainnet-wave1-route-b-deploy`.

---

## 1. Source, Toolchain & Wave 1 Scope

### Compiler & toolchain pins
- **Foundry:** `forge 1.7.1`, `solc 0.8.38+commit.1835d247`, `evm_version = "cancun"`, `optimizer = true`, `optimizer_runs = 800`, `extra_output = ["storageLayout", "irOptimized"]`.
- **IR policy:** `viaIR = true` for `src/market-v2/Omerta*.sol` & `test/market-v2/*.sol`; `viaIR = false` for `src/market-v2/core/OmertaPoolManagerV2.sol`, `src/genesis-auction/**`, and `src/{OmertaFees,FeeRevenueRouter,DynastyNFT,StreetDeed}.sol`.
- **Static analysis:** Slither `0.11.6` (raw JSON SHA-256 `f1341bc44d458c1292be42cca53aea44f7603af6c9875fa03a9d30e56aca99ca`).

### Approved Wave 1 + Route B Ethereum Mainnet (`chainId = 1`) Deployment Scope (22 Instances / 21 Artifacts)
1. **Market V2 Core (12 instances):** `OmertaRestrictedOMRV2`, 2× `OmertaReserveFundingV2` (tranches `0` POL & `5` Reserve), `OmertaEthStakingV2`, `OmertaCreate1AnchorV2` (isolates `OmertaEthRewardsV2` from EOA nonce drift), `OmertaPoolManagerV2`, `OmertaPositionDescriptorV2` (updated to chain-neutral `"OMERTA liquidity position"` metadata, `3,039 B`), `OmertaPositionManagerV2`, `OmertaSwapRouterV2`, `OmertaHookV2` (CREATE2 mined `0x35C4`), `OmertaMarketStateV2`, `OmertaEthRewardsV2`.
2. **Route B Ungated Public Genesis (2 instances):** `OmertaGenesisCoordinatorV2` (`50%` ETH to full-range LP locked `90 days`, residual `40%` Treasury / `36%` Vig / `24%` Founder), `OmertaGuardedAuction` (`60,000,000 OMR` public sale, `20 ETH` minimum raise, `30,001,000 OMR` coordinator LP reserve, 5-day Ethereum L1 `36,000`-block uniform 128-segment schedule, `claimBlock == endBlock`).
3. **Game OMR Custody (1 instance):** `OmertaGameCustodyV2` (bound to `OmertaGenesisCoordinatorV2`, `100,000 OMR/day` withdrawal cap, activated post-auction after reserve funding).
4. **Non-OMR Tier 1 Economic & Identity Rails (7 instances):** `OmertaFees` (`100%` DEV mint fee, `2500` vigBps), `FeeRevenueRouter` (`50/25/10/15` non-mint fee split), `DynastyNFT` (soulbound ERC-5192), `StreetDeed` (ERC-721), `OmertaWorkEscrowV2` (`block.chainid == 1` + Mainnet USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`), `OmertaStreetDeedAccountV2` (scoped-operator ERC-6551 TBA), `OmertaStreetDeedSettlementV2` (atomic state/balance-pinned settlement via canonical ERC-6551 Registry `0x000000006551c19487814612e58FE06813775758`).
5. **Canonical Deployment & Backend/UI Alignment:** `DeployWave1Mainnet.s.sol`, `DeployMarketV2.s.sol`, `.env.wave1-mainnet.example`, `src/routes/defi.ts`, `src/swap.ts`, `src/ethstaking.ts`, `src/ethrewardsworker.ts`, `src/identity-checkout.ts`, `src/chain.ts`, `src/genesiscadence.ts`, `tools/player-genesis-deployment-plan.js`, `tools/genesis-cadence-sample.js`, `public/eth-staking.js`, `public/index.html` (`submitCharacterTransaction`).

### Explicitly Deferred / Excluded from Wave 1
- `GearVault` (deferred pending dedicated Market V2 `GearMinter`, since `OmertaGameCustodyV2` strictly rejects `kind != 0`), `StockVault` (Phase 3 RWA gate), `OmertaStabilityControllerV2`, `OmertaInventoryBondV2`, `OmertaTurfV2`, `OmertaTurfLiquidityControllerV2`, `OmertaTurfFeeBridgeV2`, `OmertaGameSettlementV2`, `OmertaFamilyDistributorV2`, `OmertaCommitmentVaultV2`, `OmertaArbitrageV2`, and all frozen Tier 2 legacy V1 contracts.

---

## 2. Independent Adversarial Review (`fp-check`) & Remediation Record

An independent adversarial review subagent audited the entire Wave 1 diff across Solidity, deployment scripts, planners, backend services, and browser wallet code, surfacing **6 confirmed TRUE POSITIVES** (3 High, 2 Medium, 1 Low) and clearing 11 checked surfaces:

| ID | Severity | Surface | Defect Summary | Remediation & Post-Fix Retest |
| --- | --- | --- | --- | --- |
| `TP-1` | High | `tools/player-genesis-deployment-plan.js` | `productionCadence()` accepted both `1` and `4663` cadence files without asserting `cadence.chainId === m.chainId`, permitting a 0.25s L2 cadence artifact to stretch an Ethereum L1 auction to ~240 days. | Enforced `cadence.chainId === m.chainId` immediately after canonical hash verification. Retested via new cross-chain rejection + Ethereum `chainId = 1` positive test in `test/player-genesis-deployment.js` (`13/13 PASS`). |
| `TP-2` | High | `script/DeployWave1Mainnet.s.sol` | `encodeWave1SafeSetupBatch` auto-enrolled any address with `code.length > 0` as `ContractHolder` (including EIP-7702 delegated EOAs, breaking `isRecipient` while bypassing the 33% sell limit), silently skipped an undeployed Community Safe, and omitted recipient collision checks with Permit2/infra/hot keys and `usdc == ETHEREUM_MAINNET_USDC` pre-checks. | Added `_isEip7702Delegation()` rejection on deployer and all 5 recipients, mandatory `requireCommunitySafeContract` check, infra/role collision checks, `cfg.usdc == ETHEREUM_MAINNET_USDC`, and `gameCustodyRequiredReserve % 1e12 == 0` guard. Retested in `Wave1MainnetDeployV2Test` (local + live Mainnet fork). |
| `TP-3` | High (Pre-Auction UI) | `public/index.html`, `src/genesisauction.ts`, `src/routes/genesisauction.ts` | In-console `playerGenesisAction` and `/v1/genesis-auction` remain hardcoded to `4663` and legacy Route A NFT-gated auction (`OmertaCharacterGuardedAuction`). Fails closed safely today (`503 genesis_not_ready` while `GENESIS_AUCTION_MANIFEST_PATH` is unset). | **Accepted as pre-auction follow-up** (does not block Wave 1 contract deployment; must be migrated to Route B `OmertaGuardedAuction` on `chainId = 1` before enabling public console bidding). |
| `TP-4` | Medium | `script/DeployWave1Mainnet.s.sol`, `script/DeployMarketV2.s.sol` | `run()` passed `msg.sender` instead of active broadcast signer into `deployWave1()` / `deployFull()`, breaking `--account` / hardware-wallet broadcasts when `--sender` is omitted. | Resolved active broadcaster via `(, address broadcaster,) = vm.readCallers();` inside `vm.startBroadcast()`. Retested across `Wave1MainnetDeployV2Test` & `Eip7702AndDeployV2Test`. |
| `TP-5` | Medium | `script/DeployWave1Mainnet.s.sol`, `.env.wave1-mainnet.example` | `OmertaGenesisCoordinatorV2` relies on contiguous EOA nonce #10 (unlike nonce-isolated `OmertaEthRewardsV2`), and default 24h auction start delay (`7,200` blocks) left tight 2-of-3 Safe signing headroom. | Enforced `_isEip7702Delegation(deployer) == false`, documented clean undelegated deployer EOA requirement and exact nonce boundary, raised default `WAVE1_AUCTION_START_DELAY_BLOCKS` to `21,600` (~3 days on L1), and corrected contract count docs (22 instances / 21 artifacts). |
| `TP-6` | Low | `src/routes/defi.ts`, `script/DeployMarketV2.s.sol`, `test/market-v2/PositionDescriptorV2.t.sol` | `readLiveMarketV2Rpc` skipped chain check when `merged.chainId == null`; `assembleDefiSnapshot` could display mismatched `CHAIN_ID` `VoucherClaim` alongside `chainId = 1`; `DeployMarketV2` defaulted `weth9` to L1 WETH9 on non-1 chains; descriptor test lacked exact Base64 assertion. | Failed closed on null/unsupported `merged.chainId`, gated `VoucherClaim` inclusion on matching `chainId`, added `env.CHAIN_ID` to `cacheFingerprint`, scoped `weth9` L1 default to `expectedChainId == 1` + code check, and added exact Base64 `tokenURI` assertion in `PositionDescriptorV2.t.sol`. |

---

## 3. Executed Post-Remediation Verification Evidence

| Check / Suite | Tool & Version | Scope | Outcome |
| --- | --- | --- | --- |
| Canonical Tier 1 Foundry suite | `forge 1.7.1`, `solc 0.8.38` | `test/market-v2/*.t.sol`, `StreetDeed`, `DynastyNFT`, `GearVault`, `StockVault` (unit + 512-run fuzz + stateful invariants) | **PASS:** 0 failed across all canonical suites (2 opt-in Robinhood fork tests skipped) |
| Wave 1 + Route B Deployment & Lifecycle (local) | `forge 1.7.1` | `Wave1MainnetDeployV2Test`, `PositionDescriptorV2Test`, `Eip7702AndDeployV2Test`, `StreetDeedActorV2Test` | **PASS:** 29 passed, 0 failed |
| **Live Ethereum Mainnet Fork Rehearsal** | `forge 1.7.1` + `--fork-url https://ethereum-rpc.publicnode.com` | `Wave1MainnetDeployV2Test` against live Mainnet `Permit2`, `WETH9`, `USDC`, `ERC6551Registry`, `CREATE2` factory (`chainId = 1`) | **PASS:** 2/2 passed (full 22-contract deploy → 19-call Safe setup + `sealPolicy()` → Route B funding → 25 ETH bid → graduation → `migrate()` → 90d LP lock → ETH-only swap → `collectAndFund()` → `GameCustody` → `OmertaFees`/`FeeRevenueRouter` → `StreetDeed` TBA/Escrow wiring) |
| EIP-170 contract size gate | `node tools/check-contract-sizes.mjs` | All 28 production Market V2 & Genesis contracts | **PASS:** 28/28 within limits (`OmertaPositionDescriptorV2`: `3,039 B`; largest `OmertaPoolManagerV2`: `22,491 B <= 22,500 B`) |
| Bundled ABI packs | `market-v2-core-abi-pack.js --check` & `eth-rewards-abi-pack.js --check` | Parity against `out/` | **PASS** (core digest `d5fbb5f889...`; eth digest `20a0feedecc...`) |
| Static analysis (Slither) | `slither 0.11.6` | Full `omerta-contracts` workspace (`282` raw diagnostics, SHA-256 `f1341bc44d458c1292be42cca53aea44f7603af6c9875fa03a9d30e56aca99ca`) | **PASS:** 0 diagnostics in `OmertaPositionDescriptorV2`, `DeployWave1Mainnet`, `DeployMarketV2`, `OmertaFees`, `DynastyNFT`, `StreetDeed`; 7 triaged false positives / reviewed intentional patterns in `OmertaWorkEscrowV2`, `OmertaStreetDeedAccountV2`, `OmertaStreetDeedSettlementV2`, `FeeRevenueRouter`; **0 unresolved High/Critical** |
| Backend lint, types & ratchet | `npm run lint` | `oxlint`, `tsc --noEmit`, `eslint`, `knip`, type ratchet | **PASS:** 0 warnings, 0 errors |
| Backend DeFi, checkout, ETH rewards, planner, copy, chain & Anvil E2E | `prelaunch-defi-keepers`, `player-genesis-deployment`, `test:identity-checkout`, `test:eth-rewards`, `current-copy`, `chain`, `deed-actor-e2e` | Full `chainId = 1` & regression coverage + Anvil `chainId = 1` bytecode prover | **PASS:** all suites green (`deed-actor-e2e`: 8/8 asserted Anvil steps) |

---

## 4. Scope-Specific Conclusion & Remaining Pre-Broadcast Owner Operations

- **Contract & deployment tooling readiness:** All 22 Wave 1 + Route B Ethereum Mainnet contract instances, atomic Safe setup/funding/activation batch generators, and `chainId = 1` backend/keeper/checkout/staking rails pass local tests, live Ethereum Mainnet fork rehearsal, Slither static analysis, and independent adversarial review with **0 unresolved High/Critical defects** in the deployable contract scope.
- **Required owner steps BEFORE running `forge script --broadcast` on Ethereum Mainnet:**
  1. **Deploy Phase 0 Safe v1.4.1 proxies on Ethereum Mainnet (`chainId = 1`):** Both Governance Safe (`0xBe225658718DCb3865902437887a11830E4a9b10`) and Community Safe (`0x785be68e426a382C52004e04340897F834F2FCaF`) currently have **0 bytecode on Ethereum Mainnet** (`SafeL2` singleton `0x29fcB43b...` and `SafeProxyFactory` `0x4e1DCf7A...` are already live at identical addresses on L1). Deploy both 2-of-3 Safes on L1 first and verify `getOwners()` + `getThreshold() == 2`.
  2. **Use a clean, undelegated deployer EOA funded with L1 ETH:** Legacy deployer `0x5aE54B5555ae5dC9F899e03cB9aaC74dCcDc4E7E` currently carries a **23-byte EIP-7702 delegation** and `0.00227 ETH` on Ethereum Mainnet. `DeployWave1Mainnet.s.sol` intentionally rejects EIP-7702 delegated deployers (`DelegatedEoaDisallowed`). Either revoke its 7702 delegation first or broadcast from a fresh, clean EOA funded for ~35–55M L1 gas.
  3. **Verify final Guardian address:** Confirm `MARKET_V2_GUARDIAN` (`0x4C2292aAD85Ba677996CDE8afae279daA7bDC9e6` Owner 2 default in `.env.wave1-mainnet.example`, strictly distinct from Keeper `0x6744b7c6...` and Safe `0xBe225658...`).
  4. **Pre-auction console UI follow-up (`TP-3`):** Before opening Route B bidding inside the web console, update `/v1/genesis-auction` and `public/index.html` `playerGenesisAction` for Route B (`OmertaGuardedAuction` on `chainId = 1`); until then `/v1/genesis-auction` remains safely dormant (`503 genesis_not_ready`).
