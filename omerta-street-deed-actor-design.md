# OMERTÀ — Street Deed Economic Actor TBA & Atomic Settlement (Market V2 Extension)

> **Status:** `Implemented` / `Tested` (local Foundry + Slither + Adversarial Review + Anvil E2E; chain-dormant, **NOT DEPLOYED**).
> **Scope:** Strictly additive contracts under `omerta-contracts/src/market-v2/` (`IOmertaStreetDeedAccountV2.sol`, `OmertaStreetDeedAccountV2.sol`, `OmertaStreetDeedSettlementV2.sol`). Zero modifications to `StreetDeed.sol`, `DynastyNFT.sol`, `StockVault.sol`, `OmertaRestrictedOMRV2.sol`, `OmertaWorkEscrowV2.sol`, or `OmertaFees.sol`.

---

## 0. Architectural Thesis

Most "NFT as economic actor" designs fail in live game economies for three concrete reasons:

1. **Fee-moat bypass (Market V2 OMR wrapper-OTC):** Wrapping a transfer-restricted token inside a transferable ERC-6551 Token-Bound Account (TBA) would allow zero-fee peer-to-peer OTC transfers via OpenSea/Seaport, bypassing `OmertaRestrictedOMRV2`'s 400 bps Market V2 revenue rail (the exact attack `OmertaPositionManagerV2.transferFrom` blocks for LP NFTs).
2. **Sybil & reputation collapse:** Making an identity NFT transferable lets dead farms dump on secondary markets and lets bad actors buy forged reputation.
3. **Unbounded AI key risk & drain-before-sale:** Giving an autonomous agent god-mode private keys exposes Stock Token principal to prompt injection or key compromise, while selling a funded TBA on ordinary NFT marketplaces leaves buyers exposed to last-block front-running (`StreetDeed.transferLocked` provides visibility, not atomic prevention) and silent EIP-1271 `USDC.permit` post-sale drains.

OMERTÀ resolves all three cleanly without adding a fourth NFT collection:

- **Soulbound Identity stays untouched (`DynastyNFT.sol`, ERC-5192):** Non-transferable identity, zero TBA, zero `balanceOf` entitlement gating.
- **Transferable Operating Entity (`StreetDeed.sol` + `OmertaStreetDeedAccountV2.sol`):** Upgrades a Street Deed's ERC-6551 TBA from a passive Stock Token mailbox into a **scoped-delegation onchain actor** that transacts ETH/USDC directly against `OmertaWorkEscrowV2` under hard owner-configured caps, while keeping Stock Tokens unreachable by operators, keeping ERC-1271 off by default, and keeping restricted `OMR` strictly isolated.
- **Atomic Balance- & State-Pinned Settlement (`OmertaStreetDeedSettlementV2.sol`):** Closes `StreetDeed`'s residual drain-before-sale window by transferring ownership and syncing `ownerGeneration` *before* paying the seller, while binding secondary trades to TBA deployment state (`requireUndeployed`), ERC-6551 `state()`, clean approvals (including `!erc1271EverEnabled`), and pre- and post-payment asset balance floors.

---

## 1. System Model & Trust Boundaries

### 1.1 Components (Zero Admin, Zero Upgradeability, Zero Protocol Custody)

| Contract | Role | Admin / Safe Keys | Custody Model |
|---|---|---|---|
| `OmertaStreetDeedAccountV2` | Canonical ERC-6551 account implementation for `StreetDeed` clones | **None** (immutable constructor pins) | Owner-controlled TBA; operators restricted to typed `OmertaWorkEscrowV2` methods |
| `OmertaStreetDeedSettlementV2` | Trustless EIP-712 atomic settlement for `StreetDeed` + TBA contents | **None** (immutable constructor pins) | **Zero custody** — atomic peer-to-peer transfer + payment in one tx |

### 1.2 Immutable Bindings & Fail-Closed Invariants

#### `OmertaStreetDeedAccountV2`
Constructor parameters (immutable in implementation bytecode, read cheaply by every ERC-1167 proxy clone):
- `STREET_DEED` (required nonzero contract): `owner()` fails closed (`address(0)`) if the proxy footer's `tokenContract != STREET_DEED`, `chainId != block.chainid`, `address(this) == _SELF`, runtime size `!= 0xad`, or `ownerOf(tokenId)` reverts (burned/redeemed deed).
- `RESTRICTED_OMR` (optional `address(0)` or deployed `OmertaRestrictedOMRV2`): defense-in-depth guard blocking `registerSmartWallet(address)` and `registerWallet(address)` calls on `RESTRICTED_OMR`, and excluding `RESTRICTED_OMR` from `USDC` and operator/settlement paths.
- `WORK_ESCROW` (optional `address(0)` or deployed `OmertaWorkEscrowV2`): sole external target reachable by delegated AI/Consigliere operators.
- `USDC` (when `WORK_ESCROW != address(0)`, must equal `WORK_ESCROW.USDC()` and have deployed code): sole ERC-20 spendable by operators via `fundWorkEscrow`.

#### Market V2 OMR Isolation (Dual-Layer Defense)
1. **EVM/Token Layer (`OmertaRestrictedOMRV2`):** Every ERC-6551 ERC-1167 proxy embeds `(salt, chainId, tokenContract, tokenId)` directly in its runtime bytecode, producing a unique `wallet.codehash` per `tokenId`. Consequently, `OmertaRestrictedOMRV2.approvedSmartWalletCodehash` cannot bulk-admit `StreetDeed` TBAs, and governance policy MUST NOT register individual transferable `StreetDeed` TBAs via `setContractHolder` or `proposeContractHolder`.
2. **TBA & Settlement Layer:**
   - `OmertaStreetDeedAccountV2` rejects `registerSmartWallet(address)` and `registerWallet(address)` calls targeting `RESTRICTED_OMR` (even by `owner()`), and operator methods only ever touch `address(0)` (native ETH) or `USDC`.
   - `OmertaStreetDeedSettlementV2` rejects `paymentToken == RESTRICTED_OMR` and rejects `RESTRICTED_OMR` inside `balanceFloors[]`.

---

## 2. Scoped Delegation State Machine (`OmertaStreetDeedAccountV2`)

### 2.1 Owner Execution (`execute`) & Approval Tracking
- Caller must equal live `owner()` (nonzero); reverts `UnauthorizedOwner()` otherwise.
- Strictly `operation == 0` (`CALL` only). `DELEGATECALL`, `CREATE`, and `CREATE2` revert with `UnsupportedOperation()`, eliminating backdoor-module installation prior to sale.
- Increments ERC-6551 `state` on every call (`nonReentrant`).
- Rejects `onERC721Received` from `STREET_DEED` (`StreetDeedNestingForbidden`) to prevent self-ownership and multi-hop deed-in-deed permanent lock cycles.
- **Tracked External Approvals (`activeTrackedApprovals`):** Inspects `owner()` calls on `execute` for standard approval selectors:
  - `approve(address,uint256)` (`0x095ea7b3`) — distinguishes ERC-721 via ERC-165 (`supportsInterface(IERC721)`), keying ERC-721 approvals by `(4, target, tokenId)` with `active = (spender != address(0))` (handling `tokenId == 0` and revocation cleanly) and ERC-20 approvals by `(1, target, spender)` with `active = (amount != 0)`.
  - `increaseAllowance(address,uint256)` (`0x39509351`) & `decreaseAllowance(address,uint256)` (`0xa457c2d7`).
  - `setApprovalForAll(address,bool)` (`0xa22cb465`).
  - Permit2 `approve(address,address,uint160,uint48)` (`0x87517c45`) — marks `active = amount != 0 && (expiration == 0 || expiration >= block.timestamp)`, matching Uniswap Permit2 same-block semantics.
- **Reconciliation Helpers:** Owner-only `reconcileErc20Approval`, `reconcileApprovalForAll`, `reconcilePermit2Approval`, and `reconcileErc721Approval` verify live zeroed/revoked/expired/transferred state before clearing tracked keys so consumed or expired approvals can never permanently stall `requireCleanApprovals` settlement.

### 2.2 ERC-1271 Default-OFF & ERC-6551 Signer Boundary
- `isValidSigner(signer, context)` accepts **only live `owner()`**.
- `isValidSignature(hash, signature)` (ERC-1271) is **disabled by default (`erc1271Enabled == false`)**. This closes the Circle `FiatTokenV2_2` (`USDC.permit`) offchain-signature drain vector where a seller could grant infinite USDC allowance to an attacker via EIP-1271 without incrementing `state` or `activeTrackedApprovals`.
- An owner who explicitly wants ERC-1271 support may opt in via `setErc1271Enabled(true)`, which flips sticky `erc1271EverEnabled = true` and increments `state`. `OmertaStreetDeedSettlementV2` rejects `requireCleanApprovals == true` for any TBA with `erc1271EverEnabled == true`.
- Delegated AI operators can **never** produce valid ERC-1271 or ERC-6551 signatures.

### 2.3 Operator Policy, Creator Scoping & Revocation
Each delegated operator policy is scoped under `mapping(uint64 generation => mapping(address operator => OperatorPolicy))` with per-operator `policyVersion` isolation and `address grantedBy`:

- **Permission Bitmask (`uint8 permissions`):**
  - `PERM_FUND (1 << 0)`: call `WORK_ESCROW.fund(...)` in ETH or USDC within configured caps; records `_escrowCreator[gen][id] = msg.sender`.
  - `PERM_ACCEPT (1 << 1)`: call `WORK_ESCROW.accept(id)` (zero outflow).
  - `PERM_ALLOCATE (1 << 2)`: call `WORK_ESCROW.allocate(id, outcomeHash)` — **strictly restricted to escrows created by `msg.sender` in the current `ownerGeneration`** (`_escrowCreator[gen][id] == msg.sender`), so low-cap operators can never release uncapped owner-funded or peer-operator escrows.
  - `PERM_SETTLE (1 << 3)`: call `WORK_ESCROW.settle(id)` (strictly pays `address(this)`; `settleTo` is **never** exposed to operators).
  - `PERM_RECOVER (1 << 4)`: call `WORK_ESCROW.recover(id)` (strictly refunds `address(this)`; `recoverTo` is **never** exposed to operators).
- **Hard Spend, Payee & Time Bounds:**
  - `validUntil`: bounded by `MAX_POLICY_DURATION = 30 days`.
  - `epochDuration`: bounded to `[1 hours, 30 days]`.
  - `ethEpochCap`, `maxSingleEth`, `usdcEpochCap`, `maxSingleUsdc`: enforced before external interaction (CEI), resetting cleanly on aligned epoch rollover (`block.timestamp >= epochStart + epochDuration`).
  - `restrictPayees`: keyed by `(generation, operator, policyVersion, payee)`. Both `setOperatorPolicy` and `revokeOperator` advance `policyVersion`, preventing stale payee allowlists from resurrecting across re-grants.
  - **Worker-only zero-risk profile:** Granting `PERM_ACCEPT | PERM_SETTLE | PERM_RECOVER` with zero spend caps allows an AI agent to accept jobs, settle earnings into the TBA, and recover expired jobs with **0 wei outbound spend surface**.
- **Exact-Delta Ephemeral USDC Approval:** `fundWorkEscrow` uses `forceApprove(WORK_ESCROW, amount)` → `WORK_ESCROW.fund(...)` → `forceApprove(WORK_ESCROW, 0)` and verifies exact outgoing balance delta `before - after == amount`. Zero residual allowance remains on the TBA.
- **Stock Token Untouchability:** No operator entry point accepts an arbitrary target address or arbitrary token address; Stock Tokens delivered by `StockVault` cannot be transferred, approved, or touched by any operator.
- **Instant Revocation on Transfer / Burn:**
  - Every operator check requires `currentOwner != address(0) && policy.grantedBy == currentOwner` at the current `ownerGeneration`, reverting `UnauthorizedOperator()` the exact block ownership transfers away or burns via `StreetDeed.redeem()`.
  - `OmertaStreetDeedSettlementV2.fillAsk` unconditionally calls `tba.syncOwner()` on deployed TBAs immediately after transfer (no gas-griefable `try/catch`), permanently advancing `ownerGeneration` so settled sales can never revive prior policies even on `A → B → A` round-trips.
  - Because `StreetDeed.sol` is unmodified, raw off-settlement `A → B → A` transfers or `redeem() → claim()` round-trips within `validUntil` require either owner `revokeAllOperators()` before transfer/burn or an off-chain watcher calling permissionless `syncOwner()` on `Transfer`/`Redeemed` events.

---

## 3. Atomic Balance- & State-Pinned Settlement (`OmertaStreetDeedSettlementV2`)

### 3.1 Closing `StreetDeed`'s Drain-Before-Sale Window
`StreetDeed.sol` defaults every deed to `transferLocked = true` and re-locks on arrival, requiring the seller to call `setTransferLock(tokenId, false)` before a transfer. On ordinary NFT marketplaces, a seller can still empty the deed's TBA between unlocking and buyer fill.

`OmertaStreetDeedSettlementV2.fillAsk(...)` eliminates this attack atomically:

1. Seller signs an EIP-712 `DeedAskOrder` committing to:
   - `(seller, buyer, tokenId, paymentToken, price, expectedTbaState, balanceCommitment, requireCleanApprovals, requireUndeployed, nonce, deadline)`
   - `balanceCommitment = keccak256(abi.encode(minEthBalance, balanceFloors))`
2. Seller unlocks the deed (`setTransferLock(tokenId, false)`) and approves `OmertaStreetDeedSettlementV2`.
3. Buyer calls `fillAsk(order, sellerSig, minEthBalance, balanceFloors, recipient)`:
   - Verifies deadline, open or exact `buyer`, `msg.sender != seller`, nonce unused, EIP-712 signature (`SignatureChecker.isValidSignatureNow` — EOA & Safe compatible), `seller == STREET_DEED.ownerOf(tokenId)`, `recipient != address(0)`, `recipient != seller`, and `recipient != tba` (prevents self-locking even when `tba` is undeployed).
   - Computes exact canonical TBA address via `ERC6551_REGISTRY.account(ACCOUNT_IMPL, ACCOUNT_SALT, block.chainid, address(STREET_DEED), order.tokenId)`.
   - Verifies pre-transfer: `requireUndeployed => tba.code.length == 0`, `tbaState == order.expectedTbaState`, `requireCleanApprovals => !erc1271EverEnabled && activeTrackedApprovals == 0`, `tba.balance >= minEthBalance`, and every `BalanceFloor(token, minAmount)` holds (rejecting duplicates, zero addresses, and `RESTRICTED_OMR`).
   - Marks `usedNonce[order.seller][order.nonce] = true` (CEI).
   - **Executes `STREET_DEED.safeTransferFrom(order.seller, recipient, order.tokenId)` AND `tba.syncOwner()` BEFORE paying the seller.** This immediately strips seller `owner()` authority, permanently advances `ownerGeneration`, re-locks `StreetDeed.transferLocked[tokenId] = true`, and invokes `recipient.onERC721Received` with canonical `msg.sender == STREET_DEED` (enforcing `StreetDeedNestingForbidden` on TBA recipients).
   - Transfers exact payment to `order.seller` (exact `msg.value == order.price` for ETH, or exact-delta `SafeERC20.safeTransferFrom` for non-OMR ERC-20).
   - **Post-Payment Invariant Re-Check:** Re-verifies deployment state (`requireUndeployed`), `tbaState == order.expectedTbaState`, `requireCleanApprovals`, `tba.balance >= minEthBalance`, and every `BalanceFloor` balance **after** paying the seller—catching any callback-driven drain during seller payment receipt.

### 3.2 Accepted Residual Risks (Explicitly Documented)
- **Non-standard approval mechanisms:** `activeTrackedApprovals` tracks standard ERC-20/721/1155 and Permit2 approval selectors executed through `execute`, and `erc1271EverEnabled` guards against EIP-1271 `permit`. Exotic custom-selector approvals on non-standard tokens cannot be enumerated generically onchain. Buyers purchasing high-value deeds may set `requireUndeployed = true` for counterfactual TBAs or sweep received assets after acquisition.
- **Off-settlement raw transfers / burns:** Because `StreetDeed.sol` is unmodified, preventing stale operator revival across raw off-settlement `A → B → A` transfers or `redeem() → claim()` within `validUntil` depends on calling `revokeAllOperators()` or running permissionless `syncOwner()` during the intermediate state.
- **Deployment gating:** Both contracts remain **dormant / undeployed** until chain activation and security sign-off. Passing `OmertaStreetDeedAccountV2` as `ERC6551_ACCOUNT_IMPL` to `src/stockdeliver.ts` requires zero backend code changes because `resolveTbaOnchain` already computes the canonical registry address from `ERC6551_ACCOUNT_IMPL`.

---

## 4. Compatibility With Existing Production Backend (`src/stockdeliver.ts`)

`src/stockdeliver.ts` resolves each Street Deed's TBA via `ERC6551Registry.account(ERC6551_ACCOUNT_IMPL, ERC6551_SALT, CHAIN_ID, STREET_DEED_ADDRESS, tokenId)`. Pointing `ERC6551_ACCOUNT_IMPL` at `OmertaStreetDeedAccountV2` requires **zero changes** to `src/stockdeliver.ts`, `src/watcher.ts`, or `StockVault.sol`, and is proven end-to-end on Anvil in `tools/deed-actor-e2e.js`.
