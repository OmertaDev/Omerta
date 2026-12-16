# OMERTÀ Market V2 Architectural Upgrades & 33%/24h Anti-Dump Security Review

- **Review date:** 2026-12-16 (America/New_York)
- **Policy:** [OMERTÀ Security Review Policy](../../SECURITY-REVIEW-POLICY.md) (owner decision 2026-09-08)
- **Release phase:** Pre-deployment repository release candidate. All on-chain rails remain **dormant**; no mainnet contracts are deployed, funded, configured, or activated by this review.
- **Base commit & branch:** Branched from `main` `c60792b7c518613956de26f2b53888a1806070cb` onto `feat/prelaunch-arch-upgrades` (superseding the 24-contract candidate in [2026-12-14-market-v2-prelaunch](../2026-12-14-market-v2-prelaunch/REVIEW.md) with 26 production contracts).
- **Companion artifacts:**
  - [manifest.json](manifest.json) — SHA-256 `548e8170b120f1a548dfc399436c9a84d60e4da9afa203b0b1266e636ebe67f7` (43 reviewed source/config/UI files, 26 production contract artifacts + EIP-170 runtime sizes & template bytecode hashes).
  - [STATIC-TRIAGE.json](STATIC-TRIAGE.json) — 111 in-scope High/Medium/Optimization Slither `0.11.6` diagnostics with per-entry dispositions (**0 unresolved High/Critical**); raw Slither JSON SHA-256 `e7428f0bce853881cacbb358d7701d4bb3ea69d26e7ac01b19db774f80aa91b9`.

---

## 1. Source, scope & upgrades covered

### Compiler and toolchain pins
- **Foundry:** `forge 1.7.1` (`4072e48705af9d93e3c0f6e29e93b5e9a40caed8`, `dist`)
- **Solidity:** `0.8.38+commit.1835d247`, `evm_version = "cancun"`, `optimizer = true`, `optimizer_runs = 800`, `extra_output = ["storageLayout", "irOptimized"]`.
- **IR policy:** `viaIR = true` for `src/market-v2/Omerta*.sol` & `test/market-v2/*.sol`; `viaIR = false` for `src/market-v2/core/OmertaPoolManagerV2.sol`.

### 8 architectural & economic upgrades reviewed
1. **ETH-only trade fee collection (`OmertaPoolManagerV2.sol`, 22,491 B):** Collects all mandatory protocol trade fees strictly in native ETH (`currency0`) across all 4 swap modes (buy exact-in/out, sell exact-in/out), accruing `0` OMR-side trade revenue and delivering native ETH directly to every bucket including `OmertaEthRewardsV2` (eliminating routine OMR sell-pressure). Exact-in buy pre-deducts planned ETH fee before `pool.swap()` and scales proportionally on partial fills so unused ETH refunds cleanly.
2. **Bounded 7-day timelocked trade fee tuning (`OmertaRestrictedOMRV2.sol`, 13,445 B + `OmertaPoolManagerV2.sol`):** Retains `TRADE_FEE_BPS = 400` as launch default & immutable on-chain ceiling; adds Safe-only 7-day timelocked `proposeTradeFee` / `cancelTradeFeeProposal` / `executeTradeFeeProposal` strictly within `[50, 400] bps` preserving exact `127:51:76:96:50` proportional splits and immutable recipients. `OmertaPoolManagerV2` reads live `currentTradeFeeBps()` via clamped `staticcall(0x5cd94875)`.
3. **33% / 24h anti-dump retail sell quota (`OmertaSwapRouterV2.sol`, 8,805 B):** Enforces `DEFAULT_SELL_LIMIT_BPS = 3300` (33%) per rolling `24 hours` against `totalHoldings(account) = omr.balanceOf(account) + stakingVault.stakedBalance(account)` on retail OMR→ETH sells, with full 100% exit preserved for balances `≤ 100 OMR` (`FULL_EXIT_DUST_THRESHOLD`), protocol/Safe/ContractHolder exemptions, live `sellQuota(account)` UI view, and Safe-only 7-day timelocked relaxation strictly within `[3300, 10000]` (can never tighten below 33%).
4. **Guardian peripheral operator circuit-breaker (`OmertaRestrictedOMRV2.sol`):** Adds `guardian`, `operatorFrozen`, `setGuardian`, `freezeOperator` (Guardian or Safe post-seal; explicitly cannot freeze `settlementManager`), and Safe-only `unfreezeOperator`.
5. **Reviewed smart-wallet proxy `codehash` admission (`OmertaRestrictedOMRV2.sol` + `OmertaSwapRouterV2.sol`):** Adds pre-seal `setSmartWalletCodehash` and post-seal 7-day timelocked `proposeSmartWalletCodehash` / `executeSmartWalletCodehashProposal` plus `registerSmartWallet(address)` (auto-invoked by `OmertaSwapRouterV2` on buys) so reviewed ERC-4337 / Safe smart wallets work without `tx.origin`.
6. **Nonce-isolated counterfactual deploy anchor (`OmertaCreate1AnchorV2.sol`, 691 B + `DeployMarketV2.s.sol`):** Single-use nonce-1 CREATE anchor owned by deployer isolates `predictedEthRewards` from EOA nonce drift during live broadcast; `encodeFullSafeSetupBatch` expanded to 14 atomic Safe calls (`omr.setGuardian` + `swapRouter.bindStakingVault` prior to `sealPolicy()`).
7. **Operational health lease & single-tx upkeep (`OmertaEthRewardsV2.sol`, 13,044 B):** Raises `maxHealthLease` hard ceiling to `30 days` (default `14 days` in `DeployMarketV2.s.sol` / `market-v2-params.json`) and adds permissionless `collectAndFund(uint256 maxAmount)`.
8. **Consolidated multi-slab Turf LP controller & per-family treasury isolation (`OmertaTurfLiquidityControllerV2.sol`, 8,974 B + `OmertaTurfV2.sol`, 15,645 B + `OmertaGameSettlementV2.sol`, 9,991 B):** Consolidates up to 64 seasonal Turf LP slabs across unlimited seasons inside one audited `ProtocolCustody` contract, and narrows `OmertaGameSettlementV2.setFamilyTreasury()` to checkpoint ONLY active lanes where that family currently holds ownership or active siege participation.

---

## 2. Executed verification evidence

| Suite / Check | Tool & Version | Scope | Outcome |
| --- | --- | --- | --- |
| Updated core & integration Foundry suites | `forge 1.7.1`, `solc 0.8.38` | `Eip7702AndDeployV2`, `EthRewardsIntegrationV2`, `RewardsFeeV2`, `RestrictedMarketIntegrationV2`, `RestrictedPoolManagerV2`, `RestrictedRevenueBoundariesV2` (incl. 512-run fuzz & 2×256,000-call stateful invariants) | **PASS:** **92 passed, 0 failed** (512,000 randomized invariant calls, 0 reverts) |
| New architectural upgrades & anti-dump Foundry suite | `forge 1.7.1`, `solc 0.8.38` | `test/market-v2/ArchUpgradesAndAntiDumpV2.t.sol` (all 8 upgrades + full 33%/24h anti-dump lifecycle) | **PASS:** **7 passed, 0 failed** |
| EIP-170 contract size gate | `node tools/check-contract-sizes.mjs` | All 26 production contracts | **PASS:** **26/26** within limits (`OmertaPoolManagerV2`: `22,491 B`, margin `2,085 B`, gate `<= 22,500 B`) |
| Bundled ABI packs | `tools/market-v2-core-abi-pack.js --check` & `tools/eth-rewards-abi-pack.js --check` | Parity against `out/` | **PASS** (core digest `d5fbb5f889eab959c7611763a0919d883f000dae33cb71fee4479a7b94934d4a`; eth digest `20a0feedecc92fb50e6c856ed61789bf8ad3125cef12fa7c925beedeedd2d39e`) |
| Backend swap, `/v1/defi`, keepers & preflight | `node test/prelaunch-defi-keepers.js` + `npm run lint` | ETH-only buy/sell math, 33%/24h quota quote & `sell_limit_exceeded`, live `/v1/defi`, oxlint/tsc/eslint/knip/ratchet | **PASS:** 8/8 test groups + 0 lint/type errors |
| Public & console browser UI suites | Playwright (`site-basics`, `retro-public-defi`, `retro-public-fees`, `retro-public-codex`, `retro-capital`, `wallet-connect`) | All updated public copy, `/defi` Swap Desk 33% quota UI, 57 Codex chapters, 390px & 1440px | **PASS:** 6/6 suites green |
| Static analysis (Slither) | `slither 0.11.6` | Full `omerta-contracts` workspace (375 contracts, 102 detectors) | **Completed:** 111 in-scope High/Medium/Optimization diagnostics triaged in [STATIC-TRIAGE.json](STATIC-TRIAGE.json), **0 unresolved High/Critical** |

---

## 3. Defects caught & fixed during implementation verification

1. **ContractHolder sell-limit exemption (`OmertaSwapRouterV2.sol`):** Initial `EthRewardsV2Test` caught that `OmertaEthRewardsV2` is registered as a pinned `ContractHolder` (`contractHolderRuntimeHash != 0`) rather than an `Operator`, so its defensive `convertOmr` fallback hit `SellLimitExceeded`. Added `_isSellLimitExempt()` exempting pinned `ContractHolder`s alongside `Operator`s and `governanceSafe` without opening any retail bypass.
2. **Exact atomic base rounding (`OmertaPoolManagerV2.sol`):** Initial `testMandatoryRewardKeepsOriginalAtomicBaseRounding` caught a 1-wei discrepancy at `100 wei` when computing `base = fee - (fee >> 3)`. Replaced with `u = gross * feeBps; base = u * 7 / 80_000; rewards = u / 80_000; fee = base + rewards`, matching exact `floor(g*350/10000)` & `floor(g*50/10000)` at `400 bps` and scaling proportionally across `[50, 400] bps`.

---

## 4. Scope-specific conclusion

- **Ready within scope:** All 26 production contracts pass `solc 0.8.38` compilation within EIP-170 gates, pass updated and newly added Foundry unit/fuzz/invariant suites, carry zero unresolved High/Critical Slither findings, and align end-to-end with backend quoting, `/v1/defi`, ABI packs, and public/in-game copy. Full 4-shard GitHub CI Forge verification and Anvil/Postgres E2E runs execute on the PR before merge to `main`.
- **Dormant rail notice:** No mainnet deployment, funding, or activation has occurred. Separate owner fork rehearsal and multisig broadcast remain required before live launch.
