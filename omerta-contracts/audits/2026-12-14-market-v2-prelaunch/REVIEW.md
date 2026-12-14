# OMERTÀ Pre-Launch Market V2, Genesis Auction, Backend & Ops Security Review

- **Review date:** 2026-12-14 (America/New_York)
- **Policy:** [OMERTÀ Security Review Policy](../../SECURITY-REVIEW-POLICY.md) (owner decision 2026-09-08)
- **Release phase:** Pre-deployment repository release candidate. All on-chain rails remain **dormant**; no mainnet contracts are deployed, funded, configured, or activated by this review.
- **Pinned commits:**
  - Batch 1 (contracts, canonical deploy script, ABI packs, EIP-170 gate): PR `#422` merged to `main` at `63f60e6370cbc321aabbef8ec5a877f78b7ae7f7`.
  - Batch 2 (self-routed swap desk, live `/v1/defi` verification, custody decoupling, keepers, preflight): PR `#423` merged to `main` at `1074cc2a995d8e64cb1574f41c58856cbd1f465e`.
  - Batch 3 (production ops, auth/SIWE/SSRF hardening, Forge CI shard-matcher fix, this audit package): staged on `fix/prelaunch-ops-security-audit` for PR #3 against `main`.
  - Contract Solidity sources under `omerta-contracts/src/market-v2/**` and `omerta-contracts/src/genesis-auction/**` are byte-identical between `63f60e6370cbc321aabbef8ec5a877f78b7ae7f7` and `1074cc2a995d8e64cb1574f41c58856cbd1f465e`.
- **Companion artifacts:**
  - [manifest.json](manifest.json) — SHA-256 `99fe34c74d6dce798f8b657c6cc417193d54d8370724b5b2bdc502923981b55f` (85 reviewed files, 24 production artifacts + template runtime hashes).
  - [STATIC-TRIAGE.json](STATIC-TRIAGE.json) — 149 in-scope Slither `0.11.6` diagnostics with per-entry dispositions; raw Slither JSON SHA-256 `8441903d06ac200b7ddb1728c12f4af78ca612ba969b6ed119cca3361a200703`.

---

## 1. Source and scope

### Compiler and toolchain pins
- **Foundry:** `forge 1.7.1` (`4072e48705af9d93e3c0f6e29e93b5e9a40caed8`, `dist`)
- **Solidity:** `0.8.38+commit.1835d247`
- **EVM / Optimizer:** `cancun`, optimizer enabled (`800` runs), `extra_output = ["storageLayout", "irOptimized"]`
- **IR policy:** `viaIR = true` for `src/market-v2/Omerta*.sol` and `test/market-v2/*.sol`; `viaIR = false` for `src/market-v2/core/OmertaPoolManagerV2.sol` (avoids Yul stack error in `Pool.swap`).
- **Dependencies:** `@uniswap/v4-core@1.0.2`, `Uniswap/v4-periphery@ad04c9f24a170accf5ea1b2836bbafd514537ca6`, `Uniswap/permit2@cc56ad0f3439c502c246fc5cfcc3db92bb8b7219`, `OpenZeppelin/openzeppelin-contracts@v5.6.1`, `foundry-rs/forge-std@v1.9.6`.

### In-scope surfaces
1. **24 production Market V2 & Genesis Auction contracts** (`omerta-contracts/src/market-v2/**` and `omerta-contracts/src/genesis-auction/**`), including newly extracted `OmertaPositionManagerV2` (21,590 B runtime) and `DeployMarketV2.s.sol` (canonical deployment + 12-call atomic Safe setup plan).
2. **Backend chain, DeFi, swap, custody, keeper, and preflight perimeter:** `src/swap.ts`, `src/routes/defi.ts`, `src/ethstaking.ts`, `src/chain.ts`, `src/watcher.ts`, `src/worker.ts`, `src/keepertransactions.ts`, `src/ethrewardsworker.ts`, `src/marketv2worker.ts`, `src/oracle.ts`, `src/genesiscadence.ts`, `src/preflight.ts`, `src/chainparams.ts`, `public/defi.html`, `public/eth-staking.js`.
3. **Production infrastructure, auth, SSRF, and CI perimeter:** `render.yaml`, `src/db.ts`, `src/cardpng.ts`, `src/server.ts`, `src/auth.ts`, `src/push.ts`, `src/payment-receipts.ts`, `src/agentgateway.ts`, `omerta-mcp/index.js`, `public/index.html`, `.github/workflows/ci.yml`, `.github/workflows/forge.yml`.

### Excluded surfaces
- Mainnet contract deployment, Safe creation/funding, transaction broadcast, and post-deploy runtime activation.
- Retired / dormant legacy V1 contracts (`OMR.sol`, `OmertaHook.sol`, `OmertaVault.sol`, `OmertaBonding.sol`, `OmertaWithdraw.sol`, `OmertaGear.sol`, `OmertaRwaVault.sol`, etc.) except for `RETIRED_V1_ALLOW_LEGACY` deploy-script guards verified in Batch 1.
- Economic calibration, price discovery guarantees, or external operational credentials (`X_BEARER_TOKEN`, `X_TARGET_USER_ID`, DNS, legal policies).

---

## 2. System model

- **Custody and reserve boundaries:**
  - `OmertaRestrictedOMRV2` enforces sealed transfer policy: retail EOAs hold/trade via canonical `OmertaPoolManagerV2` + `OmertaSwapRouterV2` + `OmertaPositionManagerV2` (protected LP NFTs). Contracts require explicit `OperatorRole` admission (`ProtocolCustody` or `ReceivingOnly`) after `policySealed()`.
  - `OmertaGameCustodyV2` isolates game withdrawal reserve custody from `OmertaGameSettlementV2`. On the backend, `OMR_CUSTODY_ADDRESS` is decoupled from `OMR_WITHDRAW_CONTRACT`, and `src/chain.ts` verifies on-chain `isRecipient(wallet)` before debiting user cash/OMR for a withdrawal voucher.
  - `OmertaEthStakingV2` holds staked OMR under per-deposit 30-day withdrawal locks; `OmertaEthRewardsV2` receives 50 bps extra swap tax in native ETH/OMR, converts OMR through the canonical router only under bounded caps + Safe health lease, and forwards ETH exclusively to `OmertaEthStakingV2`.
  - `OmertaReserveFundingV2` flushes revenue strictly to its bound `OmertaStabilityControllerV2` (`tranche`), with a 7-day Safe timelock + `codehash` + `ProtocolCustody` check for controller rotation and a Safe-only `forceExecuteControllerProposal` escape hatch if a retired controller reverts on flush.
- **Replay and authentication domains:**
  - EIP-712 domain separation on `OmertaGameSettlementV2`, `OmertaInventoryBondV2`, `OmertaCharacter` mint vouchers, and backend withdrawal/bond vouchers binds `chainId`, `verifyingContract`, `nonce`, and `deadline`.
  - Wallet linking (`src/chain.ts`) emits EIP-4361 structured SIWE messages binding domain, URI, `Version: 1`, `Chain ID`, nonce, whole-second `Issued At`, and `omerta:account:<id>`.
  - EIP-7702 policy: new stakes in `OmertaEthStakingV2` and `src/ethstaking.ts` require clean EOAs (`code == 0x`); existing stakers with EIP-7702 delegation retain mature principal withdrawal and ETH reward claim paths so delegated wallets cannot be bricked.
- **Privilege and failure boundaries:**
  - Safe multisig owns protocol configuration, sealing, operator admission, and health leases. Keepers (`MARKET_V2_KEEPER_KEY`, `ETH_REWARDS_KEEPER_KEY`) hold bounded operational privileges only, serialized per address via `withKeeperAddressMutex` and bounded by dynamic gas caps (`maxGasPriceWei` ceiling) and 7-day SQL spend scans.
  - `/v1/defi` verifies SHA-256 manifest hashes and pinned-block runtime bytecode/ownership before enabling live actions; any drift fails closed while direct on-chain claims/exits remain available.

---

## 3. Adversarial review

Four independent agent-led research/review passes adapted the policy's three pinned method baselines (`pashov/skills@c577eb77`, `PlamenTSV/plamen@795962b9`, `trailofbits/skills@d3323cef`):

1. **Market V2 Smart Contract Pass:** Audited `OmertaPositionManagerV2` extraction (EIP-170 headroom, ERC-721 custody, `modifyLiquidities` unlock callback authority), `OmertaHookV2` fee/transient-storage accounting, `OmertaReserveFundingV2` controller rotation deadlock scenarios, `OmertaEthRewardsV2` / `OmertaEthStakingV2` EIP-7702 exit safety, and `OmertaGameCustodyV2` recipient checks.
2. **Genesis & Cross-Contract Integration Pass:** Audited `OmertaAuctionCoordinatorV2`, `OmertaCharacterGuardedAuction`, `OmertaGuardedAuction`, `OmertaGenesisCoordinatorV2`, 5-day auction / 0-claim-delay cadence alignment across Solidity + `src/genesiscadence.ts` + `tools/player-genesis-deployment-plan.js`, and the 12-call atomic Safe setup sequence in `DeployMarketV2.s.sol`.
3. **Backend Chain, Swap & Keeper Perimeter Pass:** Audited self-routed `OmertaSwapRouterV2` quote/prepare math (`src/swap.ts`), `/v1/defi` pinned-block verification, `OMR_CUSTODY_ADDRESS` decoupling and dual `Claimed` log watching, keeper nonce/receipt race conditions on transient `null` receipts, gas fee cap enforcement, and drift alerting.
4. **Production Ops, Auth & Browser Security Pass:** Audited Render memory/migration topology (`render.yaml`, `src/db.ts` schema fast-path), `src/cardpng.ts` DoS memory/concurrency limits, WebSocket global connection ceiling (`WS_MAX_CONNECTIONS`), `CSP_NONCE=on` script/style nonce injection, email auth rate limiting + pre-send invite checks, `MOD_KEYS` entropy validation, `src/push.ts` SSRF IPv4/IPv6 bypass vectors, and CI test execution integrity.

*Inapplicable categories:* Cross-chain bridges and upgradeable UUPS/transparent proxies do not exist in Market V2 (contracts are non-upgradeable; successor rotation uses explicit timelocked address swaps with `codehash` verification).

---

## 4. Executed evidence

All commands below were actually executed on the pinned source and retained; no results were fabricated or inferred.

| Suite / Check | Tool & Version | Scope / Budget | Outcome |
| --- | --- | --- | --- |
| Full Market V2 & Genesis Solidity suite (local native) | `forge 1.7.1`, `solc 0.8.38` | `forge build && forge test --match-path "{test/market-v2/*.t.sol,test/genesis-auction/*.t.sol}" --summary` (unit + 512-run fuzz + stateful invariants) | **PASS:** 54 suites, **515 passed, 0 failed**, 2 opt-in Robinhood fork tests skipped |
| EIP-170 contract size gate | `node tools/check-contract-sizes.mjs` | All 24 production contracts | **PASS:** 24/24 within limits (largest: `OmertaPoolManagerV2` 22,356 B; `OmertaPositionManagerV2` 21,590 B) |
| Core & ETH rewards ABI packs | `node tools/market-v2-core-abi-pack.js --check` & `tools/eth-rewards-abi-pack.js --check` | Bundled ABI digest parity against `out/` | **PASS** (core digest `cf66c78c06df830541a2c5708492399d03331ba015e7d6890ee10f74749ee612`) |
| GitHub CI `forge build + e2e provers` (PR #422 & `main` `63f60e637`) | GitHub Actions run `49402193132` | `forge build`, `test:market-v2`, `test:eth-rewards`, `dexbot-e2e`, `stock-e2e`, `liquidity-e2e` on Postgres 18 + Anvil | **PASS:** 20 E2E assertions, 11 real Anvil keeper transactions |
| GitHub CI `ci` + `Economy hardening` + `Live playtest` + `liquidity PostgreSQL recovery` (PR #423 & `main` `1074cc2a9`) | GitHub Actions run `49408474354` | Lint (`oxlint`, `tsc`, `eslint`, `knip`), 4 test shards, real Postgres 16 & 18.4, browser + mobile journeys, worker harness | **PASS:** 12/12 `ci` jobs + companion workflows green |
| Batch 2 targeted backend/keeper/swap suite | `node test/prelaunch-defi-keepers.js` | 8 test groups (swap quote/prepare, `/v1/defi`, custody decoupling, EIP-7702, keeper mutex/receipts/gas, cadence) | **PASS:** 8/8 groups |
| Batch 3 ops/security suite + regressions | `npm run lint`, `test/prelaunch-ops-security.js`, `test/preflight.js`, `test/routes.js`, `test/mcp.js`, `test/chain.js`, `test/site-basics.js`, `test/wallet-connect-browser.js`, `test/client-shell-browser.js`, `test/crime-minigame-browser.js` | Static types/lint, 8 ops/security groups, 1,099 routes, SIWE/voucher parity, 3 Playwright browser journeys | **PASS:** all suites exit 0 |
| Static analysis (Slither) | `slither 0.11.6` | Full `omerta-contracts` workspace (370 contracts compiled with `solc 0.8.38`) | **Completed:** 234 total diagnostics, 149 in-scope — all triaged in [STATIC-TRIAGE.json](STATIC-TRIAGE.json), **0 unresolved High/Critical** |
| Static analysis (Solhint) | `npx solhint` | Repository root | **Unconfigured (exit 255):** no `.solhint.json` exists in repository; recorded plainly without claiming coverage |

> [!IMPORTANT]
> **CI Forge shard-matcher defect caught during log audit (F-CI-01):** Inspecting GitHub Actions run `49402193132` logs revealed that `.github/workflows/forge.yml` lines 271-272 passed a regex `^(file1|file2)$` to `forge test --match-path`, which expects glob syntax `{file1,file2}` in Forge `1.7.1`. All four CI shards printed `No tests found in project!` and exited `0`. Batch 3 fixes `.github/workflows/forge.yml` to emit glob syntax `{...}` and enforces a fail-closed assertion (`! grep -Fq 'No tests found in project!'` and `grep -Eq 'Suite result: ok\.'`). On the first PR `#424` CI pass, real shard execution immediately proved its value: shards 2/4 (`11m30s`), 3/4 (`14m45s`), and 4/4 (`7m34s`) passed completely, while shard 1/4 caught 3 legacy `GenesisOracleBootstrap.t.sol` assertions calling retired `DeployV4TwapOracle.s.sol` without `RETIRED_V1_ALLOW_LEGACY=true` (349 other tests in shard 1/4 passed). Adding `vm.setEnv("RETIRED_V1_ALLOW_LEGACY", "true")` to `_setScriptEnvironment()` resolved all 3 tests locally (`5/5`, including 256,000 invariant calls) and re-triggered full green CI on PR `#424`.

---

## 5. Static-analysis triage

Slither `0.11.6` analyzed all 370 compiled contracts (`rawOutputSha256: 8441903d06ac200b7ddb1728c12f4af78ca612ba969b6ed119cca3361a200703`), emitting 234 diagnostics (149 in `src/market-v2/**` and `src/genesis-auction/**`; 85 excluded legacy/test contracts). Full per-entry dispositions are retained in [STATIC-TRIAGE.json](STATIC-TRIAGE.json):

| Impact | Rule | Count | Disposition | Summary rationale |
| --- | --- | ---: | --- | --- |
| High | `arbitrary-send-erc20` | 4 | False positive | Auction `fundInventory` pulls only from immutable `omr.genesisTreasury()` post-seal; `OmertaSwapRouterV2.unlockCallback` is PoolManager-only and debits `request.payer == msg.sender`. |
| High | `arbitrary-send-eth` | 5 | False positive | Transfers target fixed/verified recipients (`WorkEscrow` worker/employer, `ReserveFunding` bound controller, `EthRewards` immutable staking vault, `StabilityController` safe/fee recipient, `FamilyDistributor` claimant). |
| High | `reentrancy-balance` | 11 | False positive | Balance-delta checks cross immutable protocol contracts under `nonReentrant` or single-use initialization latches. |
| High | `reentrancy-eth` | 2 | False positive | `OmertaTurfFeeBridgeV2.close()` is `nonReentrant`, updates forwarded counters prior to `registry.depositFees()`, and sets `closed = true` after final settlement; `OmertaReserveFundingV2.executeControllerProposal()` is `onlySafe` + `nonReentrant` + 7-day timelocked and intentionally flushes to `previous` prior to committing `candidate` (with `forceExecuteControllerProposal` escape hatch). |
| High | `incorrect-exp` / `incorrect-shift` | 10 | False positive (vendor) | Vendored Solady `FixedPointMathLib` Yul Newton-Raphson `xor`/`mul` and `shl`/`shr` primitives. |
| Medium | `divide-before-multiply` | 34 | Reviewed intentional | Epoch/tick-grid snapping and protocol-favorable floor rounding verified by Foundry fuzz/invariant tests. |
| Medium | `unused-return` | 34 | Reviewed unused fields | Intentional tuple destructuring on `getSlot0`, `getPoolAndPositionInfo`, `seasons`. |
| Medium | `incorrect-equality` | 23 | Reviewed sentinel | Authoritative state/time/index/supply checks, never manipulable donated-balance gates. |
| Medium | `reentrancy-no-eth` | 11 | False positive | Guarded by `nonReentrant` and pending callback hash / PoolManager-only unlock checks. |
| Medium | `uninitialized-local` | 9 | False positive | Solidity zero-initialized accumulators; try/catch snapshot resets on failure. |
| Medium | `write-after-write` | 1 | False positive (vendor) | Vendored Solady `SafeTransferLib.permit2` fallback status overwrite. |
| Optimization | `cache-array-length` | 5 | Accepted | Bounded Safe-managed operator/member arrays in `OmertaFamilyDistributorV2` and `OmertaRestrictedOMRV2`. |

---

## 6. Findings and remediation

All High and Medium findings identified across our four pre-launch review passes were remediated and retested across PR `#422`, PR `#423`, and PR #3:

| ID | Severity | Surface | Defect summary | Remediation & retest evidence |
| --- | --- | --- | --- | --- |
| `F-CON-01` | High | `OmertaPositionManagerV2.sol`, `DeployMarketV2.s.sol` | Uniswap v4 `PositionManager` lacked Omertà-specific restricted-custody size/descriptor integration and canonical 12-call atomic Safe setup script. | Extracted `OmertaPositionManagerV2` (21,590 B) + `DeployMarketV2.s.sol` + 24-contract EIP-170 gate (`PR #422`). Retested via `PositionManagerV2Test` (5/5) + `check-contract-sizes.mjs` (24/24). |
| `F-CON-02` | High | `OmertaReserveFundingV2.sol` | Rotating off a broken/invalidated controller could revert inside `_flush()`, blocking `executeControllerProposal()`. | Added `forceExecuteControllerProposal()` Safe escape hatch + `bindController` sealed `ProtocolCustody` check (`PR #422`). Retested via `ReserveFundingV2Test` (10/10). |
| `F-CON-03` | Medium | `OmertaEthStakingV2.sol`, `src/ethstaking.ts` | EIP-7702 delegated accounts could be blocked from withdrawing mature principal or claiming earned ETH rewards. | Kept clean-EOA requirement on new stakes while keeping mature withdraw/claim open for delegated accounts (`PR #422`, `PR #423`). Retested via `Eip7702AndDeployV2Test` + `test/prelaunch-defi-keepers.js`. |
| `F-CON-04` | Medium | `src/genesiscadence.ts`, `tools/player-genesis-deployment-plan.js` | Genesis auction cadence/claim delay parameters drifted between Solidity deployment plans and TypeScript cadence helper. | Unified 5-day auction duration and 0 claim delay across Solidity & TS (`PR #422`, `PR #423`). Retested via `test/player-genesis-deployment.js` + `PublicGenesisProductionStackV2Test` (23/23). |
| `F-BE-01` | High | `src/chain.ts`, `src/watcher.ts`, `src/worker.ts` | Withdrawal custody contract was conflated with settlement contract and did not verify `isRecipient` before debiting account balances. | Decoupled `OMR_CUSTODY_ADDRESS`, added pre-debit `isRecipient` check, dual `Claimed` log watcher, and boot preflight warnings (`PR #423`). Retested via `test/prelaunch-defi-keepers.js` + `test/chain.js`. |
| `F-BE-02` | High | `src/keepertransactions.ts`, `src/ethrewardsworker.ts`, `src/marketv2worker.ts` | Concurrent keeper jobs sharing an address could collide on nonces; transient `null` receipts could trigger unsafe retries; unbounded SQL spend scans lacked dynamic gas ceilings and drift alerting. | Added `withKeeperAddressMutex`, canonical-block transient-receipt recheck, 7-day bounded SQL scan, dynamic gas ceiling, separate `ETH_REWARDS_KEEPER_KEY`, and `alertDrift` (`PR #423`). Retested via `test/prelaunch-defi-keepers.js` + `npm run test:eth-rewards` + `npm run test:market-v2`. |
| `F-BE-03` | Medium | `src/routes/defi.ts`, `src/swap.ts`, `public/defi.html`, `public/eth-staking.js` | `/v1/defi` lacked pinned-block bytecode/ownership verification, live on-chain swap routing, and Robinhood Chain `4663` `wallet_addEthereumChain` fallback. | Shipped `src/swap.ts`, SHA-256 verified manifests, pinned-block runtime/owner checks, `OmertaMarketStateV2.snapshot()`, and Swap desk (`PR #423`). Retested via `test/prelaunch-defi-keepers.js` + `test/wallet-connect-browser.js`. |
| `F-OPS-01` | High | `src/push.ts` | SSRF validator did not block deprecated IPv4-compatible IPv6 (`::127.0.0.1` / `::7f00:1`), `.internal`/`.home.arpa` hostnames, or RFC 6890 special-use IPv4 blocks. | Hardened `isPrivateAddr` and `endpointAllowed` against all four bypass classes (Batch 3). Retested via `test/prelaunch-ops-security.js`. |
| `F-OPS-02` | Medium | `src/chain.ts`, `src/auth.ts`, `src/server.ts`, `src/preflight.ts` | Plaintext wallet challenge lacked EIP-4361 SIWE structure; email auth lacked per-IP sliding window & pre-send invite gate; `CSP_NONCE=on` did not inject nonces onto served HTML tags; `MOD_KEYS` lacked per-operator format/entropy/collision checks. | Upgraded `walletChallenge`/`walletVerify` to EIP-4361 SIWE, tightened `/v1/auth/email/start` IP throttling & pre-send invite check, implemented `servePage` CSP nonce injection, and enforced strict `MOD_KEYS` validation (Batch 3). Retested via `test/prelaunch-ops-security.js`, `test/chain.js`, `test/preflight.js`. |
| `F-OPS-03` | Medium | `render.yaml`, `src/db.ts`, `src/cardpng.ts`, `src/server.ts` | API ran on 512 MB starter tier with 2,246 boot DDL statements, unbounded PNG renders, and uncapped global WebSockets. | Upgraded `omerta-api` to `standard` (2 GB), added worker `preDeployCommand: npm run db:migrate`, `SKIP_BOOT_DDL: "on"`, fast-path `migrateSchemaUnderLock`, `cardpng` `CAP=64` + concurrency semaphore, and `WS_MAX_CONNECTIONS=1500` (Batch 3). Retested via `test/prelaunch-ops-security.js` + real Postgres CI. |
| `F-CI-01` | High | `.github/workflows/forge.yml` | `--match-path "^(...)$"` regex matched zero test files in Forge `1.7.1`, causing all 4 CI Forge test shards to exit `0` without running a single Solidity test. | Fixed `--match-path` to glob syntax `{file1,file2,...}` and added fail-closed checks forbidding `No tests found in project!` and requiring `Suite result: ok\.` (Batch 3). Verified locally across 54 Market V2 + Genesis suites (515 passed, 0 failed) and triggered across all 4 CI shards on PR #3. |
| `F-DOC-01` | Low | `docs/AGENT-PLAYER-GUIDE.md`, `omerta-mcp/index.js`, `src/agentgateway.ts`, `src/payment-receipts.ts`, `public/index.html`, `.github/workflows/ci.yml` | Stale route paths in agent guide/OpenAPI, wrong MCP `priorityLoop` enum & handshake version mismatch, dead Sheet provider-token disclosure, `#chapter-unlock-modal` click interception, and missing `crime-minigame-browser.js` CI job. | Fixed all route/schema/version mismatches, modal dismissal in `openJump()`, and wired `test/crime-minigame-browser.js` into CI (Batch 3). Retested via `test/routes.js`, `test/mcp.js`, `test/client-shell-browser.js`, `test/crime-minigame-browser.js`. |

---

## 7. Scope-specific conclusion

- **Ready within scope:** At contract commit `63f60e6370cbc321aabbef8ec5a877f78b7ae7f7`, backend commit `1074cc2a995d8e64cb1574f41c58856cbd1f465e`, and Batch 3 ops/CI hardening (`fix/prelaunch-ops-security-audit`), all 24 production Market V2 + Genesis Auction contracts compile cleanly under `solc 0.8.38` within EIP-170 size limits, pass 515 local Foundry tests (0 failed) plus real Anvil/Postgres E2E provers, have 0 unresolved High/Critical Slither diagnostics, and pair with hardened dormant backend/keeper/UI/Render infrastructure.
- **Separate owner operations remaining before mainnet launch:**
  1. Deploy and verify the production Safe multisig, run a full Robinhood Chain fork rehearsal of `DeployMarketV2.s.sol` + the 12-call atomic Safe setup batch, verify deployed-instance runtime bytecode hashes against `manifest.json` templates, and execute owner broadcast/funding.
  2. Configure production secrets on Render (`X_BEARER_TOKEN`, `X_TARGET_USER_ID`, keeper keys, RPC URLs, signed manifests) only when activating specific rails.
  3. Complete non-code launch prerequisites (legal/terms verification, DNS/monitoring sign-off, and explicit owner activation decision).
- **Accepted residual risks:** Keeper execution liveness/timing, RPC availability, MEV/slippage within configured swap floors, Safe signer operational security, and bounded active fee-bridge checkpoint coupling (capped at 64 bridges) remain operational assumptions outside smart contract guarantees.
