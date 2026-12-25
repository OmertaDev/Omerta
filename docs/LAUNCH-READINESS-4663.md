# OMERTÀ — Market V2 & Robinhood Chain (`4663`) Launch Readiness Evidence

> **Status:** `Tested` (local compiled-bytecode Foundry, Slither triage, and ephemeral Anvil `chainId=4663` rehearsal complete). **On-chain mainnet rails remain DORMANT in production.** This package is pre-mainnet security and rehearsal evidence under [SECURITY-REVIEW-POLICY.md](../omerta-contracts/SECURITY-REVIEW-POLICY.md); it does not authorize or execute mainnet deployment, funding, or rail activation.

## 1. Source, Scope & Pinned Toolchain

- **Base revision:** `599e11f64` (`origin/main`) + Wave 6 branch `feat/wave6-launch-ops-growth-822b` (zero Solidity contract source edits in Wave 6)
- **Date executed:** `2026-12-25`
- **Target chain:** Robinhood Chain (`CHAIN_ID = 4663` / `0x1237`)
- **Foundry:** `forge Version: 1.7.1` · Commit `4072e48705af9d93e3c0f6e29e93b5e9a40caed8` · Build Profile `dist`
- **Compiler pin (`omerta-contracts/foundry.toml`):** `solc 0.8.38`, `optimizer = true`, `optimizer_runs = 800`, `evm_version = "cancun"`, `via_ir = true` for `src/market-v2/Omerta*.sol` (and `via_ir = false` for `OmertaPoolManagerV2.sol`), fuzz `runs = 512`
- **Static analyzer:** `slither 0.11.6` (`SOLC_VERSION=0.8.38`, 76 detectors)
- **In-scope contracts:**
  - **Market V2 (sole canonical tokenomics model):** `omerta-contracts/src/market-v2/**/*.sol`
  - **Live withdrawal / mint / gear bridge rail:** `OMR.sol`, `VoucherClaim.sol`, `GearVault.sol`, `OMRStaking.sol`, `OmertaFees.sol`
- **Excluded from live rehearsal:** Live Robinhood Chain RPC fork tests (`AuctionGenesisRobinhoodForkTest`, `PlayerGenesisRobinhoodForkTest` — skipped offline) and production Safe multisig / broadcast ceremony (separate operator-only phase).

---

## 2. Executed Verification Evidence

### 2.1 Canonical Foundry Build, EIP-170 Sizes & Market V2 Suite

Command:
```powershell
forge build
forge build --sizes --skip FuzzTester
forge test --match-path "test/market-v2/*.t.sol" --summary
```

- **Result:** Exit `0`
- **Market V2 Totals:** **59 test suites · 557 passed · 0 failed · 2 skipped** (offline live-RPC Robinhood fork tests only)
- **Stateful Invariants (512 runs each, 0 reverts):**
  - `OmertaHookV2InvariantTest` — 256,000 calls, 0 reverts
  - `PolicyLifecycleInvariantV2Test` — 256,000 calls, 0 reverts
  - `FamilyDistributorInvariantV2Test` — 256,000 calls, 0 reverts
  - `TurfV2InvariantTest` — 256,000 calls, 0 reverts
  - `FamilyDepartureInvariantV2Test` — 256,000 calls, 0 reverts
  - `RestrictedRevenueBoundariesV2Test` / `RestrictedPoolManagerV2Test` — 256,000 invariant calls, 0 reverts
  - `RedBlueGlobalInvariantV2Test`, `EthStakingV2InvariantTest`, `FamilyDissolutionInvariantV2Test`, `StabilityV2InvariantTest` — all `PASS`, 0 failed
- **Core Bridge & Bond Suites:** **7 test suites · 184 passed · 0 failed · 0 skipped** (`OmertaTest` 56, `OmertaBondTest` 42, `OmertaHookTest` 54, `OmertaHookV2Test` 21, `OmertaGuardedAuctionTest` 8, `OmertaHookObserverDoSTest` 2, `OmertaHookV2InvariantTest` 1)
- **EIP-170 Bytecode Compliance (24,576 B runtime limit):** All Market V2 and core contracts pass cleanly:
  - `OmertaPositionManagerV2`: `22,384 B` (margin `2,192 B`)
  - `OmertaPoolManagerV2`: `22,304 B` (margin `2,272 B`)
  - `OmertaGenesisCoordinatorV2`: `19,907 B` (margin `4,669 B`)
  - `OmertaStabilityControllerV2`: `19,749 B` (margin `4,827 B`)
  - `OmertaStreetDeedAccountV2`: `18,392 B` (margin `6,184 B`)
  - `OmertaAuctionCoordinatorV2`: `17,219 B` (margin `7,357 B`)
  - `OmertaFamilyDistributorV2`: `16,508 B` (margin `8,068 B`)
  - `OmertaCommitmentVaultV2`: `15,899 B` (margin `8,677 B`)
  - `OmertaTurfV2`: `15,645 B` (margin `8,931 B`)
  - `OmertaRestrictedOMRV2`: `14,801 B` (margin `9,775 B`)
  - `OmertaEthRewardsV2`: `13,276 B` (margin `11,300 B`)
  - `OmertaHookV2`: `13,090 B` (margin `11,486 B`)
  - `OmertaSwapRouterV2`: `9,182 B` (margin `15,394 B`)
  - `OmertaGameCustodyV2`: `7,740 B` (margin `16,836 B`)
  - `VoucherClaim`: `6,771 B` (margin `17,805 B`) · `OMR`: `6,838 B` · `GearVault`: `11,273 B` · `OmertaFees`: `5,599 B`

### 2.2 Local Anvil `chainId=4663` End-to-End Prover (`tools/chain-e2e.js`)

Executed against a local ephemeral Anvil instance (`anvil --host 127.0.0.1 --port 18545 --chain-id 4663`) using compiled Foundry `solc 0.8.38` Cancun bytecode (`OMR`, `GearVault`, `VoucherClaim`, `OMRStaking`, `OmertaFees`) and standard deterministic local Anvil accounts (zero mainnet keys or broadcasts).

- **Result:** **`28/28 steps green` (`CHAIN_E2E_EXIT=0`)**
- **Verified flow:**
  1. Deploy suite (`OMR`, `GearVault`, `VoucherClaim`, `OMRStaking`, `OmertaFees`), bind `GearVault.setMinter(VoucherClaim)`, set fail-closed dual caps (`gearId=1` capped at `100` on both asset & bridge), fund `1000 OMR` tranche.
  2. Boot real Fastify backend against `http://127.0.0.1:18545` (`chainId=4663`), create guest character, complete SIWE challenge/verify wallet link.
  3. Send on-chain `0.01 ETH` `payMintFee()`, verify inexact fee reverts, run `syncFeeEvents()` getLogs cursor watcher, mint character.
  4. Credit earned `$OMR`, fund `500 $OMR` full-reserve queue, issue EIP-712 withdrawal voucher (`nonce=1`, gross `25`, exit toll `12.999997`, net `12.000003`).
  5. Execute on-chain `VoucherClaim.claim()`, verify exact ERC-20 balance delta, confirm replay reverts and tampered amount reverts.
  6. Run `syncClaimedEvents()` watcher and confirm voucher marked claimed & reserve accounting closed.
  7. **Double-spend regression check:** Simulate missed watcher event + expired deadline, execute `reclaimExpiredVouchers()`, confirm it reads `usedNonce()==true` on-chain and reconciles without refunding `$OMR`.
  8. Mint ERC-1155 `gearId=1` via signed voucher; verify uncapped `gearId=2` reverts even with valid signature and direct non-minter `GearVault.mint` reverts.
  9. Run `runLedgerInvariants()` — **`$OMR conservation` drift = `0`**.

---

## 3. Slither `0.11.6` Static-Analysis Triage

Command:
```powershell
$env:SOLC_VERSION = "0.8.38"
slither . --filter-paths "lib/|test/|script/" --exclude-informational --exclude-optimization --fail-none
```

- **Coverage:** 392 contracts analyzed across 76 detectors (`SLITHER_EXIT=0`).
- **In-scope (`src/market-v2/` + `OMR`, `VoucherClaim`, `GearVault`, `OMRStaking`, `OmertaFees`) non-info/opt totals:** `311` (`24 High`, `99 Medium`, `188 Low`).
- **Core Bridge Rail (`OMR`, `VoucherClaim`, `GearVault`, `OMRStaking`, `OmertaFees`):** **0 High findings**.

### High-Impact Disposition Table (`fp-check` verified)

| Detector | Count | Affected Contracts | Verdict | Verification Evidence |
| --- | ---: | --- | --- | --- |
| `arbitrary-send-erc20` | 2 | `OmertaAuctionCoordinatorV2.fundInventory` (`#133-146`), `OmertaSwapRouterV2.unlockCallback` (`#274-309`) | **FALSE POSITIVE** | `fundInventory` is `nonReentrant` and enforces `msg.sender == policy.genesisTreasury()`, `policySealed()`, `!inventoryFunded`, `block.chainid == chainId`, `auctionCodeHash`, and exact delta check. `unlockCallback` enforces `msg.sender == address(manager)`, `_callbackPending == true`, and `keccak256(data) == _activePayloadHash` where `request.payer` was exclusively set from `msg.sender` in `swap()`. |
| `arbitrary-send-eth` | 5 | `OmertaFamilyDistributorV2._payout` (`#432-445`), `OmertaEthRewardsV2._fundRewards` (`#227-238`), `OmertaStabilityControllerV2._send` (`#685-690`), `OmertaWorkEscrowV2._pay` (`#123-135`), `OmertaReserveFundingV2._flush` (`#166-185`) | **FALSE POSITIVE** | All five are private/internal payout helpers: `_payout` clears `credits[member]` and `nativeLiability` before transferring member's own accrued share under `nonReentrant`; `_fundRewards` sends only to pinned `rewardVault` bounded by per-call/daily caps and post-balance checks; `_pay` runs only after terminal state & liability decrement for `msg.sender == payee` or post-deadline `funder`; `_flush` targets only Safe-timelocked, codehash-verified `controller`. |
| `reentrancy-balance` | 14 | `OmertaStreetDeedAccountV2`, `OmertaSwapRouterV2`, `OmertaGenesisCoordinatorV2`, `OmertaAuctionCoordinatorV2`, `OmertaEthRewardsV2`, `OmertaFamilyDistributorV2` | **FALSE POSITIVE** | Intentional before/after balance-delta settlement assertions (`balanceAfter - balanceBefore == expected`) guarded by `nonReentrant` or `manager.unlock` callback locks. |
| `reentrancy-eth` | 3 | `OmertaTurfLiquidityControllerV2.closeSlab` (`#219-226`), `OmertaTurfFeeBridgeV2.close` (`#74-77`), `OmertaReserveFundingV2.executeControllerProposal` (`#99-105`) | **FALSE POSITIVE** | All three external entry points carry `nonReentrant` (`executeControllerProposal` also enforces `msg.sender == safe` with timelock). |

### Medium/Low Summary

- `divide-before-multiply` (12): Fixed-point fee/rate/tick-spacing math in `OmertaHookV2`, `OmertaStabilityControllerV2`, `OmertaMarketStateV2`, `OmertaPoolManagerV2`, `OmertaStreetDeedAccountV2`, `OMR`, and `OMRStaking` — verified against conservation & rounding invariants across 512-run Foundry fuzz suites.
- `reentrancy-no-eth` (15): Pinned internal protocol calls under `nonReentrant` / Safe governance guards.
- `unused-return` (41), `incorrect-equality` (17), `uninitialized-local` (14), `timestamp` (94), `calls-loop` (63): Standard Uniswap v4 tuple unpacks (`getSlot0`, `getPoolAndPositionInfo`), exact settlement/expiry checks, and bounded crew/tranche loops (`MAX_MEMBERS`).

---

## 4. Go / No-Go Decision & Remaining Operator-Only Gates

### Verdict
- **Local Bytecode & Protocol Rail:** **GO** for testnet / controlled Robinhood Chain (`4663`) staging rehearsal.
- **Mainnet Activation (`4663`):** **HOLD** until the operator executes the external gates below (none can or should be automated by an agent).

### Operator-Only Production Checklist

#### A. Live Web / Render Ops Hygiene (Immediate, Pre-Chain)
1. **Unblock `GET /terms` (currently HTTP `503`):**
   - `src/legal.ts:22-26` intentionally holds `/terms` at `503` until `LEGAL_OPERATOR_NAME`, `LEGAL_POSTAL_ADDRESS`, `PRIVACY_CONTACT_EMAIL`, and `PAYMENT_REFUND_POLICY` are set in Render's shared `omerta-shared` env group (and `LEGAL_PROFILE_DEFER=off`).
   - Optionally add `DMCA_AGENT_*` + `DMCA_AGENT_REGISTERED=true` after U.S. Copyright Office registration to enable `/dmca`.
2. **Enable Transactional Email / Lapsed Digests (`emailAuth: true`):**
   - Set `EMAIL_API_KEY` (Resend/Postmark) and `EMAIL_FROM` in Render `omerta-shared` (requires `LEGAL_POSTAL_ADDRESS`).
3. **Sync Render Blueprint (`SELL_TAX_*=0`):**
   - Reconcile Blueprint in Render Dashboard so live `SELL_TAX_BPS`, `SELL_TAX_DEV_BPS`, `SELL_TAX_RWA_BPS`, `SELL_TAX_LP_BPS`, and `SELL_TAX_COMMUNITY_BPS` all match `render.yaml` (`0`), clearing legacy V1 parity log noise.
4. **Baseline Legacy `car conservation` (`75`) Drift Checkpoint:**
   - Audited static legacy pre-ledger offset (`+75` cars). Zero active drift on cash, bank, escrow, or `$OMR`. Record the checkpoint explicitly via authenticated operator endpoint:
     ```bash
     curl -fsS -X POST https://www.omerta.fun/v1/mod/invariants/checkpoint \
       -H "x-mod-key: $MOD_KEY" \
       -H "content-type: application/json" \
       -d '{"name":"car conservation","baselineDrift":75,"reason":"Audited legacy pre-ledger car baseline offset"}'
     ```
5. **Cloudflare R2 Media Offload (`public/art/`, `609.74 MB` after 27.73 MB duplicate prune):**
   - Upload: `R2_BUCKET=<bucket> R2_ENDPOINT=https://<acct>.r2.cloudflarestorage.com node tools/offload-media-r2.mjs --sync --execute`
   - Verify before switching: `node tools/offload-media-r2.mjs --verify https://media.omerta.fun --all`
   - Set `MEDIA_BASE_URL=https://media.omerta.fun` in Render `omerta-shared` (already wired in `src/server.ts` & `render.yaml`).

#### B. Robinhood Chain (`4663`) Mainnet Activation Ceremony (Separate Operation)
1. Run the two live-RPC fork tests (`AuctionGenesisRobinhoodForkTest`, `PlayerGenesisRobinhoodForkTest`) against the real Robinhood Chain RPC (`4663`) once RPC access is live.
2. Deploy via hardware/Safe multisig ceremony per [omerta-contracts/DEPLOYMENT.md](../omerta-contracts/DEPLOYMENT.md) and [CHAIN-DEPLOY.md](../CHAIN-DEPLOY.md), verify all source/runtime hashes on block explorer, and confirm Safe owner/threshold + separate hot voucher signer key isolation.
3. Fund `VoucherClaim` tranche, set explicit per-`gearId` caps on both `GearVault` and `VoucherClaim`, configure `CHAIN_RPC_URL`, `CHAIN_ID=4663`, `CHAIN_CONFIRMATIONS`, `CHAIN_START_BLOCK`, and verified contract addresses on Render only after final owner sign-off.
