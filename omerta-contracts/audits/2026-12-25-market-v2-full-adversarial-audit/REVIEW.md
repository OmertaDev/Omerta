# OMERTÀ Market V2 — Full Adversarial Security Review & Remediation Package

- **Review Date:** 2026-12-25
- **Policy:** `omerta-contracts/SECURITY-REVIEW-POLICY.md` (owner policy, 2026-09-08)
- **Reviewed Baseline Commit:** `599e11f640b751bc13a47fcc5bff886066a86d23` (`origin/main`, clean `omerta-contracts/`)
- **Remediation Branch:** `feat/market-v2-security-audit`
- **Methods Executed:**
  - `Builder / Hunter → Adversarial Reviewer (fp-check) → Deterministic Eval / PoC Gate`
  - 4 independent read-only adversarial audit passes covering all 29 Solidity files in `omerta-contracts/src/market-v2/` (Subsystem 1 Core AMM/Hook/Router/Stability/Arbitrage, Subsystem 2 Genesis/Auction/Settlement/Custody/Escrow/Bonds/Commitment, Subsystem 3 Staking/Rewards/Reserve/FamilyDistributor/StreetDeeds/Turf/PositionManager, Subsystem 4 Cross-Contract Seams & Protocol-Wide Invariants)
  - Primary-source `fp-check` verification across all candidate findings
  - Static analysis via Slither `0.11.6` (102 detectors across 392 contracts, baseline + post-remediation)
  - Real compiled-bytecode Foundry verification (`forge 1.7.1`, Solc `0.8.38`, EVM `cancun`, optimizer `800` runs; `via_ir = false` for `OmertaPoolManagerV2`, `via_ir = true` for `src/market-v2/Omerta*.sol`)

---

## 1. Source and Scope

### Compiler, EVM, and Dependency Pins (`omerta-contracts/foundry.toml` & `.github/workflows/forge.yml`)
- **Foundry:** `forge Version: 1.7.1` (`Commit SHA: 4072e48705af9d93e3c0f6e29e93b5e9a40caed8`)
- **Solc:** `0.8.38`, `optimizer = true`, `optimizer_runs = 800`, `evm_version = "cancun"`, `extra_output = ["storageLayout", "irOptimized"]`
- **IR Split:** `src/market-v2/core/OmertaPoolManagerV2.sol` uses `via_ir = false`; `src/market-v2/Omerta*.sol` and `test/market-v2/*.sol` use `via_ir = true`.
- **Dependencies:** OpenZeppelin Contracts `v5.6.1`, `forge-std v1.9.6`, `@uniswap/v4-core@1.0.2`, `v4-periphery@ad04c9f24a170accf5ea1b2836bbafd514537ca6`, `permit2@cc56ad0f3439c502c246fc5cfcc3db92bb8b7219`.

### In-Scope File Inventory (All 29 Files under `omerta-contracts/src/market-v2/`)
1. `core/OmertaPoolManagerV2.sol` (patched, LF SHA-256 `7b94c727c19ed90a8f9e9bf756ed49bcf9be117aaa0cbf5808c87b55f247c2a2`, 22,423 B)
2. `OmertaPositionManagerV2.sol` (patched, LF SHA-256 `7fe550dd153f161d0a153c0218cee6543c7ab29618303267cefbad995a091ae4`, 22,426 B)
3. `OmertaGenesisCoordinatorV2.sol` (patched, LF SHA-256 `7e862455aea9bf5429820a8c1c4d1b89d6f2fb103c194626e27eaa1074309efa`, 19,994 B)
4. `OmertaStabilityControllerV2.sol` (patched, LF SHA-256 `d09fee1afc43494f1483fe1f2fd793c15797935c3b18a7e3223da7426e384c5c`, 19,878 B)
5. `OmertaStreetDeedAccountV2.sol` (reviewed, 18,392 B)
6. `OmertaAuctionCoordinatorV2.sol` (patched, LF SHA-256 `f733976f494abef166b72bde49d70391225193402ea3641e930fc1afa00396de`, 17,385 B)
7. `OmertaFamilyDistributorV2.sol` (patched, LF SHA-256 `b2ef807a304859beba6c41c2c255b9e58f8faa12d77cd6304917a5c07b1c9845`, 16,500 B)
8. `OmertaCommitmentVaultV2.sol` (patched, LF SHA-256 `bd7b8bfa997c1beaa8de9a1d2bc293b757fc41b16548bc47e797114c6866af4f`, 16,477 B)
9. `OmertaTurfV2.sol` (patched, LF SHA-256 `5826a49ea332f957e1a1474da31d816fb6f3d01ad4001a88836617d7c242b55f`, 15,578 B)
10. `OmertaRestrictedOMRV2.sol` (patched, LF SHA-256 `33a9838fb63dbd7c16af7d4d5b3ecd573c753ce00e247243c79545b5d89e8805`, 14,848 B)
11. `OmertaEthRewardsV2.sol` (reviewed, 13,276 B)
12. `OmertaHookV2.sol` (patched, LF SHA-256 `fc64eefe4aa0577b94868583ae6c45c742ae72554f49808fe04062cd0c2d5c2f`, 13,157 B)
13. `OmertaGameSettlementV2.sol` (patched, LF SHA-256 `2e2cc37030e69ccccdf03c530843e4679c41e7ff6f0e4277cd6764063e849aef`, 11,179 B)
14. `OmertaTurfLiquidityControllerV2.sol` (patched, LF SHA-256 `0c568c4c51cafa6111ee6f0078224b091b91c2c10844bfe96d4720db54f47b55`, 10,458 B)
15. `OmertaEthStakingV2.sol` (reviewed, 10,204 B)
16. `OmertaSwapRouterV2.sol` (patched, LF SHA-256 `c8b587ce835134c3edf758a83b1e2c23922bbc28d182011c0df8fec023c91d7e`, 9,191 B)
17. `OmertaInventoryBondV2.sol` (patched, LF SHA-256 `33f2818f145abbadb2f4da07b6f1e97565b77ba66cf97dd2e1862ebebafd7db8`, 9,136 B)
18. `OmertaGameCustodyV2.sol` (reviewed, 7,740 B)
19. `OmertaStreetDeedSettlementV2.sol` (reviewed, 6,943 B)
20. `OmertaTurfFeeBridgeV2.sol` (reviewed, 6,515 B)
21. `OmertaReserveFundingV2.sol` (reviewed, 5,928 B)
22. `OmertaArbitrageV2.sol` (patched, LF SHA-256 `cb680aac5939ff5729f7d78b6733b53c7c4633a0c3d0397d2a04be38f09917b5`, 5,793 B)
23. `OmertaMarketStateV2.sol` (reviewed, 4,894 B)
24. `OmertaWorkEscrowV2.sol` (reviewed, 4,517 B)
25. `OmertaPositionDescriptorV2.sol` (reviewed, 3,039 B)
26. `OmertaCreate1AnchorV2.sol` (reviewed, 691 B)
27. `IOmertaMarketStateV2.sol`, `IOmertaRestrictedOMRV2.sol`, `IOmertaStreetDeedAccountV2.sol` (interfaces reviewed)

### Excluded Surfaces
- Legacy superseded Market V1 / `src/OMR.sol` contracts outside Market V2.
- Live Robinhood Chain (4663) RPC fork execution (`AuctionGenesisRobinhoodFork.t.sol`, `PlayerGenesisRobinhoodFork.t.sol` — skipped cleanly in offline CI without RPC URL; live token bytecode checks for chain-4663 `USDG` and curated RWA stock tokens remain a pre-activation operational gate).
- Production Safe signer key custody, off-chain keeper server infrastructure, and mainnet/chain-4663 broadcast execution.

---

## 2. System Model

### Core Value Perimeter & Trust Boundaries
- **Closed Restricted Token Perimeter (`OmertaRestrictedOMRV2`):** Fixed `SUPPLY` held 100% by `genesisTreasury` prior to irreversible `sealPolicy()`. Every post-seal transfer checks `policySealed`, `isRecipient(to)`, runtime-codehash-pinned `isOperator(_msgSender())`, and role constraints (`SettlementInput => to == settlementManager`, `ProtocolCustody => from == caller || to == caller`, `SettlementManager => from == settlementManager`). Direct EOA-to-EOA transfers, ERC-20 `permit` bypasses, and ERC-6909 claim transfers revert.
- **Native-ETH Settlement Core (`OmertaPoolManagerV2`, `OmertaHookV2`, `OmertaSwapRouterV2`):** Storage-compatible Uniswap v4 `PoolManager` (`StateLibrary.POOLS_SLOT == 6`), forbidding `BEFORE_SWAP_RETURNS_DELTA` (NoOp attack surface), `donate()`, and `updateDynamicLPFee()`. Collects bounded ETH trade revenue (`50–400 bps`, default `400 bps`: `350 bps` split `127:51:76:96` across Dev/RWA/Community/POL + `50 bps` ETH staker rewards) on both buy and sell directions, plus bounded `<= 50 bps` surge/opening surcharge in `OmertaHookV2`.
- **Staking, Rewards & Reserves (`OmertaEthStakingV2`, `OmertaEthRewardsV2`, `OmertaReserveFundingV2`, `OmertaStabilityControllerV2`):** Prospective epoch stake-seconds ETH distribution (`currentEpoch() + 1`, empty-epoch roll-forward, pause-independent exits), health-gated `convertOmr` floored by `min(TWAP, spot)`, immutable tranche pass-through funding, and bounded downside/upside LP tranche deployment with recovery voting.
- **Territory, Sieges & Family Distribution (`OmertaTurfV2`, `OmertaTurfFeeBridgeV2`, `OmertaTurfLiquidityControllerV2`, `OmertaGameSettlementV2`, `OmertaFamilyDistributorV2`):** Earned LP fee attribution strictly separated from LP principal custody; sieges freeze defender/attacker recipient wallets and victory splits; `OmertaGameSettlementV2` enforces atomic fee checkpointing and siege expiry before rights mutations; `OmertaFamilyDistributorV2` binds split/reserve mutations to EIP-712 leader signatures.
- **Genesis, Custody, Bonds, Commitment & Deeds (`OmertaGenesisCoordinatorV2`, `OmertaAuctionCoordinatorV2`, `OmertaGameCustodyV2`, `OmertaInventoryBondV2`, `OmertaCommitmentVaultV2`, `OmertaWorkEscrowV2`, `OmertaStreetDeedAccountV2`, `OmertaStreetDeedSettlementV2`, `OmertaCreate1AnchorV2`):** Pin chainId and runtime codehashes across auction/LP migration, enforce strict EIP-712 replay domains and daily caps on game custody withdrawals, enforce two-sided LP depth scoring and unconditional maturity exits, and verify atomic TBA balance/approval invariants across StreetDeed sales.

---

## 3. Adversarial Review Passes

Four independent adversarial passes were conducted before `fp-check` triage:
1. **Core AMM, Hook, Router, Stability, Arbitrage & Restricted Token Pass:** Audited Uniswap v4 hook permissions, delta accounting across exact-in/exact-out buys/sells and partial fills, ERC-6909 `mint`/`burn` transient-storage accounting, surge-tick integral math, opening-window gross-up, `regenerate()` dust griefing, EIP-7702 detection, and Safe/Guardian separation.
2. **Genesis, Auction, Settlement, Custody, Work Escrow, Bonds & Commitment Pass:** Audited paired-sale vs public-only LP reserve math, `PositionManager` ETH dust handling, `playerClaimsOpen()` gating, `OmertaCommitmentVaultV2` ERC-721 custody/exit semantics and invalid-epoch anchor handling, `OmertaGameSettlementV2` lane capacity and season transitions, and EIP-712 voucher domains.
3. **Staking, Rewards, Reserve, Family Distributor, Street Deeds, Turf & Position Manager Pass:** Audited `OmertaEthStakingV2` stake-seconds integrals, `OmertaEthRewardsV2` oracle/overflow bounds, `OmertaTurfV2` / `FeeBridgeV2` / `LiquidityControllerV2` fee/siege transitions, `OmertaFamilyDistributorV2` signature verification & batch gas isolation, `OmertaStreetDeedAccountV2` selector coverage & `SettlementV2` post-payment invariants, and `OmertaPositionManagerV2` compiled `irOptimized` address masking.
4. **Cross-Contract Seam & Protocol-Wide Invariant Pass:** Audited smart-wallet codehash revocation across `OmertaRestrictedOMRV2` × `OmertaPositionManagerV2` × `OmertaInventoryBondV2`, zero-fee siege finalization seams across `OmertaGameSettlementV2` × `OmertaTurfV2` × `OmertaFamilyDistributorV2`, ownership rotation/renunciation parity across all `Ownable2Step`/`Owned` contracts, mid-unlock ETH payout callbacks in `OmertaSwapRouterV2`, and effectiveness of existing Foundry invariant suites.

**Inapplicable Checklist Categories (Explicit Rationale):**
- *Upgradeable proxy storage collisions:* None of the 29 Market V2 contracts use UUPS/Transparent/Beacon upgradeable proxies; all core contracts are immutable and rotated only via timelocked successor admission.
- *Fee-on-transfer / rebasing external ERC-20 tokens in core pool:* `OmertaPoolManagerV2._checkCurrency` restricts pools strictly to native ETH (`address(0)`) and immutable `OmertaRestrictedOMRV2`.
- *Flash-loan governance voting:* Market V2 has no token-weighted on-chain governance voting; all privileged actions are Safe/Guardian/Adjudicator role-gated.

---

## 4. Executed Evidence

### Baseline Runs (Pre-Remediation, Commit `599e11f64`)
- `forge build && forge test --match-path "test/market-v2/*" --summary`: **51 test files / 0 failed** (2 opt-in Robinhood RPC fork tests skipped).
- `slither . --filter-paths "lib/|test/|script/|src/[^m]|src/market-v1" --exclude-dependencies --json ...`: 392 contracts analyzed with 102 detectors, **404 diagnostics** touching `src/market-v2/` (`24 High`, `95 Medium`, `181 Low`, `99 Informational`, `5 Optimization`).

### Post-Remediation Runs (`feat/market-v2-security-audit`)
1. **EIP-170 Bytecode Size Gate (`node tools/check-contract-sizes.mjs`):**
   - **PASS — all 28 production contracts within limits** (`OmertaPositionManagerV2` 22,426 B `<= 22,500 B`, `OmertaPoolManagerV2` 22,423 B `<= 22,500 B`, all remaining 26 contracts `< 20,000 B`).
2. **Targeted Remediation & Repaired Invariant Suites:**
   - `forge test --match-path "test/market-v2/AuditRemediation2026V2.t.sol" -vv`: **17 passed, 0 failed**.
   - `PolicyLifecycleInvariantV2Test` (after adding missing `vm.prank(safe)` in `execute()`): **1 passed, 0 failed** (`512 runs, 256,000 calls, 63,907 execute() calls, 0 reverts`).
   - `RedBlueGlobalInvariantV2Test` (after adding missing `vm.prank(escrowPayee[eid])` in `cycleDeedAndEscrow()`): **1 passed, 0 failed**.
3. **Full Market V2 Foundry Suite (`forge test --match-path "test/market-v2/*" --summary`):**
   - **65 test suites · 574 passed · 0 failed · 2 skipped** (only opt-in `AuctionGenesisRobinhoodForkTest` and `PlayerGenesisRobinhoodForkTest` skipped without RPC URL), exit code `0`.
4. **ABI Packs, Genesis Deployment Trust & TypeScript Checks:**
   - `node tools/eth-rewards-abi-pack.js --check` — **PASS**
   - `node tools/market-v2-core-abi-pack.js --check` — **PASS**
   - `npm run test:market-v2` — **PASS**
   - `npm run test:eth-rewards` — **PASS**
   - `node test/tokenomics-pilot.js` — **PASS** (`16/16` groups)
   - `node test/player-genesis-deployment.js` — **PASS** (`13/13` checks)
   - `npm run test:genesis-auction:deployment` — **PASS** (`build-genesis-deploy-trust.js --check` verified with updated reviewed LF pins)
   - `node test/genesis-deploy-client.js` — **PASS**
   - `npm run lint` (`oxlint`, `tsc --noEmit`, `eslint`, `knip`, type-strictness ratchet) — **PASS** (0 warnings, 0 errors)
5. **Post-Remediation Slither Scan (`slither 0.11.6`):**
   - 392 contracts, 102 detectors, **410 diagnostics** touching `src/market-v2/` (`24 High`, `96 Medium`, `183 Low`, `102 Informational`, `5 Optimization`) — **0 new High alerts**; +1 Medium (`reentrancy-no-eth` on `archiveLane` calling `registry.expireSiege`, `nonReentrant`-guarded).

---

## 5. Static-Analysis Triage (Slither 0.11.6)

| Impact | Count (Pre → Post) | Detectors | Disposition |
|---|---:|---|---|
| **High** | `24 → 24` | `arbitrary-send-erc20` (2), `arbitrary-send-eth` (5), `reentrancy-balance` (14), `reentrancy-eth` (3) | **All 24 verified False Positives:** (a) `arbitrary-send-erc20` in `OmertaAuctionCoordinatorV2.fundInventory` pulls strictly from `genesisTreasury` and `OmertaSwapRouterV2.unlockCallback` binds `request.payer == msg.sender` via `_activePayloadHash`; (b) `arbitrary-send-eth` targets are fixed/allowlisted credit holders or immutable controllers/vaults; (c) all 14 `reentrancy-balance` alerts are intentional exact balance-delta assertions (`after - before == expected`) under `nonReentrant`; (d) all 3 `reentrancy-eth` alerts (`OmertaTurfLiquidityControllerV2.closeSlab`, `OmertaTurfFeeBridgeV2.close`, `OmertaReserveFundingV2.executeControllerProposal`) are protected by OZ `ReentrancyGuard` (`nonReentrant`) and immutable/codehash-pinned targets. |
| **Medium** | `95 → 96` | `divide-before-multiply` (8), `incorrect-equality` (17), `reentrancy-no-eth` (15 → 16), `uninitialized-local` (14), `unused-return` (41) | **All triaged benign / intentional:** `divide-before-multiply` splits conserve zero-dust remainders (`pol = base - developer - rwa - community`) or align ticks/epochs (`(ts / dur) * dur`); `incorrect-equality` entries are explicit `== 0` guards or final-element remainder checks (`i + 1 == count`); `reentrancy-no-eth` functions hold `nonReentrant` and call immutable/codehash-pinned protocol registries; `uninitialized-local` vars are Solidity zero-initialized accumulators; `unused-return` flags intentional tuple destructuring (`(spot, tick, , ) = getSlot0(...)`). |
| **Low** | `181 → 183` | `missing-zero-check` (5), `calls-loop` (63), `reentrancy-benign` (21), `reentrancy-events` (4), `timestamp` (88) | **1 Actionable Remediated (`S1-I1#1`):** `OmertaProtocolFeesV2.transferOwnership` now rejects `address(0)` and `address(this)`. The remaining 4 `missing-zero-check` items are already guarded via `code.length != 0` / `_checkRuntimeHash` (`bindSettlementManager`, `setDistributor`), `owner()` (`genesisTreasury`), or intentional fallback (`setProtocolFeeController(0)` to disable controller; `SwapRouter` optional `genesisTreasury()` try/catch). `calls-loop` loops are strictly bounded (`MAX_ACTIVE_LANES = 128`, `MAX_MEMBERS`, `payoutBatch` 200k per-call gas cap). |
| **Informational / Opt** | `104 → 107` | `assembly`, `low-level-calls`, `naming-convention`, `cyclomatic-complexity`, `unused-state`, `cache-array-length` | Accepted / informational. (`OmertaPoolManagerV2.REWARDS_BPS` is an unused compile-time constant with 0 runtime bytecode cost.) |

---

## 6. Findings, Verification, and Remediation Record

All confirmed defects below passed primary-source `fp-check` and were verified with executable Foundry regression tests in `omerta-contracts/test/market-v2/AuditRemediation2026V2.t.sol` (plus repaired invariant suites).

### High Severity (3 Confirmed → 3 Remediated & Retested)

| ID | Contract(s) | Root Cause & Impact | Remediation & Retest Proof |
|---|---|---|---|
| **MV2-01** | `OmertaGenesisCoordinatorV2` | Paired-sale `minimumTokenReserve()` added flat `roundingPad = 10_000` in raw OMR-wei instead of scaling per-wallet ETH ceiling rounding in `GenesisPlayerSale.settle()` by `Q96 / floorPrice`, while `_initializeLiquidity()` reverted `SettlementMismatch()` whenever `liq1 < liq0` — deterministically bricking `migrate()` at canonical Route B pricing (`~3M OMR/ETH`) even with `N = 1` settled participant (`liq0 - liq1 = 531`). | Scaled `ethRoundPad` into OMR base units at `floor` (`_mulDivUp(ethRoundPad, 1 << 96, floor)`) in `minimumTokenReserve()` and capped `liquidity = min(liq0, liq1)` in `_initializeLiquidity()`. Verified in `test_MV2_01_PairedSaleFloorMinimumTokenReserveMigratesCleanly` (**PASS**). |
| **MV2-02** | `OmertaPositionManagerV2`, `OmertaInventoryBondV2` (× `OmertaRestrictedOMRV2`) | Both `OmertaPositionManagerV2` (`MINT_POSITION*` / `INCREASE_LIQUIDITY*`) and `OmertaInventoryBondV2.purchase()` admitted `registeredSmartWallet` contracts. Calling `revokeSmartWalletCodehash(H)` (or Guardian `freezeSmartWalletCodehash(H)`) immediately flips `isRecipient(sw)` to `false`, permanently trapping active LP positions (cannot `take` OMR or transfer LP NFT) and paid-for 30-day vesting bonds (`claim()` reverts `InvalidRecipient()`). | Added `_isRevocableSmartWallet(account)` check in `OmertaPositionManagerV2` and `OmertaInventoryBondV2` blocking revocable `registeredSmartWallet` contracts (`registeredSmartWallet == true && contractHolderRuntimeHash == 0`) while keeping undelegated EOAs and Safe-pinned `ContractHolder`s eligible and keeping `OmertaSwapRouterV2` buy/sell open for smart wallets. Verified in `test_MV2_02_RevocableSmartWalletBlockedFromPositionManagerAndBonds` (**PASS**). |
| **MV2-03** | `OmertaGameSettlementV2` (× `OmertaTurfFeeBridgeV2`, `OmertaFamilyDistributorV2`) | Incomplete `CRIT-1` remediation: `archiveLane()` popped an ended single-bridge lane from `_active` without expiring an expired siege when pending LP fees were `(0, 0)` (unlike `archiveMultiSlabLane()`). Subsequent `OmertaFamilyDistributorV2` `suspendMember`/`setShares`/`setLeader`/`dissolve` skipped the archived lane and committed before historical siege escrow settled, enabling later `expireSiege()` payouts to be misattributed under the new split (or diverted to `safe` if dissolved). | Updated `OmertaGameSettlementV2.archiveLane()` to atomically call `registry.expireSiege(sId, tId)` whenever `s.expiresAt != 0 && block.timestamp >= s.expiresAt` before popping `_active`. Verified in `test_MV2_03_ArchiveLaneFinalizesExpiredSiegeWithZeroPendingFees` (**PASS**). |

### Medium Severity (6 Confirmed → 6 Remediated & Retested)

| ID | Contract(s) | Root Cause & Impact | Remediation & Retest Proof |
|---|---|---|---|
| **MV2-04** | `OmertaGameSettlementV2` (× `OmertaTurfV2`) | `setFamilyTreasury()` checkpointed active lanes, which return early when pending LP fees are `(0, 0)`, leaving already-expired sieges open across treasury rotation. Subsequent *post-rotation, post-siege* LP fees deposited into `OmertaTurfV2.depositFees()` were credited 100% to the expired siege's frozen `oldTreasury` instead of `newTreasury`. | Updated `OmertaGameSettlementV2.setFamilyTreasury()` to expire any expired siege (`s.expiresAt != 0 && block.timestamp >= s.expiresAt`) on every involved single-bridge and multi-slab lane before calling `registry.setFamilyTreasury(...)`. Verified in `test_MV2_04_SetFamilyTreasuryExpiresSiegeBeforeRotating` (**PASS**). |
| **MV2-05** | `OmertaStabilityControllerV2` | Permissionless `regenerate()` wiped `recoveryVotes` and `recoverySamples` for any non-zero refill (`amount0 > 0 || amount1 > 0`). Anyone could front-run recovery with `fund{value: 1}(WarChest, 0)` + `regenerate()` (or natural trickled surge fees), burning an entire `recoveryY`-epoch recovery window for 1 wei of undeployable dust. | Enforced a 1% minimum refill floor (`l.nativeRegeneration / 100`, `l.omrRegeneration / 100`, capped by `capNeed`) before consuming the recovery window; sub-floor dust reverts `BudgetExhausted()` without resetting `recoveryVotes`/`recoverySamples`. Verified in `test_MV2_05_RegenerateRejectsOneWeiDustGriefAndPreservesRecoveryWindow` (**PASS**). |
| **MV2-06** | `OmertaCommitmentVaultV2` | `withdraw()` prohibited redirecting `recipient != p.depositor` while invoking Solmate `safeTransferFrom(address(this), recipient, tokenId)`, permanently bricking maturity exits (`"UNSAFE_RECIPIENT"`) for contract depositors lacking `onERC721Received` (and EIP-7702 EOAs without `onERC721Received`) even though `PositionManager._mint()` and `commit()` succeeded. | Added `transferFrom` to `ICommitmentPositionManagerV2` and switched `withdraw()` to `positionManager.transferFrom(address(this), recipient, tokenId)` (safe since `msg.sender == p.depositor == recipient`, also eliminating exit callback reentrancy). Verified in `test_MV2_06_NonReceiverContractCanWithdrawMaturedLpNft` (**PASS**). |
| **MV2-07** | `OmertaGameSettlementV2` | `MAX_ACTIVE_LANES = 64` combined with pre-start lane registration (`block.timestamp < startsAt`) and post-end archival (`block.timestamp >= endsAt`) mathematically deadlocked contiguous back-to-back 64-turf seasons (`OmertaTurfV2.MAX_TURFS = 64`). | Raised `MAX_ACTIVE_LANES` from `64` to `128` (`2 * MAX_TURFS`). Verified in `test_MV2_07_ContiguousBackToBack64TurfSeasonsDoNotDeadlock` (**PASS**). |
| **MV2-08** | `OmertaPoolManagerV2` (Latent Core Boundary) | ERC-6909 `mint()` omitted `isRecipient(to)` enforcement for OMR, and `burn()` omitted `_tadd(OMR_NET_SLOT, int256(amount))`. Not reachable with Wave 1–3 operators, but admitting any claim-capable router onto the immutable manager would allow minting OMR claims to unapproved contracts and zero-fee P2P relays via `burn() + take()`. | Enforced `isRecipient(to)` on OMR `mint()` and added `_tadd(OMR_NET_SLOT, int256(amount))` on OMR `burn()`, while keeping legitimate claim-backed sells working and remaining under the 22,500 B bytecode gate (22,423 B). Verified in `test_MV2_08_PoolManagerBlocksErc6909UnapprovedMintAndBurnTakeBypass` (**PASS**). |
| **MV2-09** | `OmertaTurfV2`, `OmertaCommitmentVaultV2` | Both inherited `Ownable2Step` without overriding `renounceOwnership()` to revert (unlike `OmertaRestrictedOMRV2`, `OmertaEthStakingV2`, `OmertaGameCustodyV2`), risking irreversible bricking of seasonal turf setup or permanent loss of unspent campaign ETH budgets. | Overrode `renounceOwnership()` to revert on both `OmertaTurfV2` and `OmertaCommitmentVaultV2`. Verified in `test_MV2_09_TurfRenounceOwnershipReverts` & `test_MV2_09_CommitmentVaultRenounceOwnershipReverts` (**PASS**). |

### Low / Defense-in-Depth & Broken Invariant Suites (7 Confirmed → 7 Remediated & Retested)

| ID | Contract / Test | Issue | Remediation & Proof |
|---|---|---|---|
| **MV2-10** | `OmertaSwapRouterV2` | Sell `unlockCallback()` sent native ETH directly to `request.payer` while `PoolManager` was unlocked and before `_enforceSellLimit()` updated `sellWindows`. | Take sell ETH into `address(this)` inside unlock and pay `msg.sender` in `swap()` after `manager.unlock()` and `_enforceSellLimit()`. Verified in `test_MV2_10_SwapRouterPaysSellEthAfterUnlockAndSellLimitUpdate` (**PASS**). |
| **MV2-11** | `OmertaAuctionCoordinatorV2` | `playerClaimsOpen()` checked `auction.claimsReady()` without `tokensReceived()` and `isGraduated()`, reporting `true` past `claimBlock` even on unfunded/failed auctions. | Added `tokensReceived() && isGraduated()` checks to `playerClaimsOpen()`. Verified in `test_MV2_11_AuctionCoordinatorPlayerClaimsOpenRequiresGraduation` (**PASS**). |
| **MV2-12** | `OmertaHookV2` | `_openingRate()` under-counted gross buyer ETH spend by ~4.17% on exact-in buys (and ~0.17% on exact-out) when `managerCollectsRevenue == true`, and `ArbSys` `staticcall` lacked a gas cap (also in `OmertaStabilityControllerV2`, `OmertaArbitrageV2`). | Applied exact ceiling gross-up `(actualQuote * 10_000 + denom - 1) / denom` when `managerCollectsRevenue == true`, plus `{gas: 50_000}` on all three `ArbSys` staticcalls. Verified in `test_MV2_12_HookOpeningMaxBuyQuoteAccountsForExactManagerGrossUp` (**PASS**). |
| **MV2-13** | `OmertaCommitmentVaultV2` | Third parties could not break anchors on fresh finalized invalid epochs, allowing depositors to bridge invalid epochs when `maxObservationGap >= 2 * epochDuration`. | Allowed permissionless `_breakAnchor` specifically on fresh finalized invalid epochs (`s.epoch > p.lastEpoch && s.observedAt > p.lastObservedAt && (!s.valid || s.minLiquidity < minimumMarketLiquidity)`) after `refresh()`. Verified in `test_MV2_13_ThirdPartyBreaksAnchorOnFreshFinalizedInvalidEpoch` (**PASS**). |
| **MV2-14** | `OmertaFamilyDistributorV2` | Used raw `ECDSA.recover` instead of `SignatureChecker`, locking out ERC-1271 smart-wallet family leaders. | Switched `setShares()` and `allocateReserve()` to OpenZeppelin `SignatureChecker.isValidSignatureNow`. Verified in `test_MV2_14_SmartWalletLeaderCanSignSharesAndReserveAllocations` (**PASS**). |
| **S1-L2 / S1-I1 / S3-05** | `OmertaRestrictedOMRV2`, `OmertaPoolManagerV2`, `OmertaTurfLiquidityControllerV2` | `setGuardian` only checked `next == genesisTreasury` (not `owner()`); pre-seal `setOperator(..., None, 0)` left `guardianProtected` residue; `OmertaProtocolFeesV2.transferOwnership` accepted `address(0)`; `OmertaTurfLiquidityControllerV2` lacked `recoverSurplus()`. | Fixed all four cleanly. Verified in `test_S1_L2_GuardianCannotEqualOwnerAndPreSealRemovalClearsProtection`, `test_MV2_08_*`, and `test_S3_05_TurfLiquidityControllerRecoversUnaccountedSurplus` (**PASS**). |
| **MV2-TEST-1 / MV2-TEST-2** | `PolicyLifecycleInvariantV2.t.sol`, `RedBlueGlobalInvariantV2.t.sol` | `PolicyLifecycleHandlerV2.execute()` omitted `vm.prank(safe)`, rendering the post-admission immutability invariant block 100% dead code; `RedBlueGlobalHandler.cycleDeedAndEscrow()` omitted `vm.prank(escrowPayee[eid])` before `escrow.settle(eid)`, causing every settlement call to revert and roll back. | Restored both pranks; `PolicyLifecycleInvariantV2Test` now executes 63,907 real post-seal admissions across 256,000 calls with 0 failures, and `RedBlueGlobalInvariantV2Test` settles escrows cleanly across full fuzz runs. |

### Operational Residual Risks & Open Pre-Activation Items (Explicitly Retained)
1. **Guardian Protection on Wave 2/3 Admission (`S2-05` / `Seam-3`):** When admitting `OmertaCommitmentVaultV2` and `OmertaGenesisCoordinatorV2` as `ProtocolCustody`, Governance Safe MUST call `protectOperatorFromGuardian(...)` in the same admission batch so a compromised Guardian cannot temporarily halt matured LP NFT withdrawals.
2. **Safe Rotation Discipline (`Seam-4` / `S1-L2`):** `OmertaRestrictedOMRV2._checkExtensionAuthority()` intentionally pins `owner() == genesisTreasury`, and `OmertaGameSettlementV2` pins immutable `safe`. Rotate Safe signers *inside* the canonical Safe multisig rather than transferring contract `owner()` off `genesisTreasury`.
3. **Live Chain-4663 Token Bytecode Verification (`L-02`):** Before enabling live RWA / stablecoin TBA sales on Robinhood Chain (4663), verify `USDG` and every curated `StockTokenRegistry` token exposes no custom direct-caller approval/batch selector outside `OmertaStreetDeedAccountV2`'s 16 tracked selectors.
4. **Configuration Hygiene (`S2-I1` / `Seam-7`):** Ensure deployment scripts set `maxObservationAge >= hook.epochDuration()` on `OmertaInventoryBondV2` and `OmertaCommitmentVaultV2`, and operate keepers with `refresh()` cadence `< epochDuration` so single-epoch stress spikes are never skipped across multi-epoch idle gaps (`LEAD-1`).

---

## 7. Scope-Specific Conclusion

- **Verdict:** All **3 High**, **6 Medium**, **7 Low/Defense-in-Depth**, and **2 Broken-Invariant-Harness** defects identified across the 29 contracts in `omerta-contracts/src/market-v2/` have been remediated, verified against real compiled Solc `0.8.38` bytecode under EIP-170 limits, and proven via **574 passing Foundry tests (0 failures)** plus updated ABI packs and genesis-deploy trust pins.
- **Status Ladder:** `Tested` (pending PR merge & full GitHub Actions `forge.yml` green run).
- **Non-Authorization Notice:** Per `SECURITY-REVIEW-POLICY.md`, completion of this review and remediation package does **not** broadcast, fund, configure, or activate any on-chain contract or production rail; chain-4663 fork verification, Safe ceremony, and owner launch sign-off remain separate operational gates.
