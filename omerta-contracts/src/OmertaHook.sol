// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {IInitializerHook} from "./interfaces/IInitializerHook.sol";
import {IOmrV4ObservationSource} from "./interfaces/IOmrV4ObservationSource.sol";

/// @notice The seam the hook-native oracle (omerta-v4-hook-design.md §5, sequencing step 3) plugs
///         into. It exists NOW, event-driven, because THIS HOOK'S PERMISSION SET AND LOGIC ARE BOTH
///         IMMUTABLE: an observation seam the roadmap needs later cannot be added later. See the header note
///         "what an immutable hook must ship on day one".
interface IOmrHookObserver {
    /// @param key the pool the observation belongs to. The observer samples the hook's cumulative
    ///        tick source, so missed keeper calls cannot erase intervening price changes. Windowing,
    ///        conversion and fail-closed policy remain isolated in the oracle contract.
    function observe(PoolKey calldata key) external;
}

/// @title OmertaHook — the OMR sell tax, taken inside the swap, in the currency it is spent in.
///
/// @notice Replaces `OMR.sol`'s `_update` transfer tax (economy v3 §9.6 / omerta-v4-hook-design.md).
///         Same economics — dev / rwa / lp, same rates, same hard cap, same remainder rule — but
///         charged by a Uniswap v4 hook rather than by the token.
///
///         ── WHY THIS EXISTS (the flaw it fixes) ──────────────────────────────────────────────
///         The ERC-20 tax collects **OMR**, and every downstream consumer needs **ETH**. Paying the
///         founder, funding the treasury or deepening liquidity all require SELLING that OMR — and
///         each of those sales is itself sell pressure on the very pool being taxed. The tax was
///         reflexive: we taxed a sell, then sold to realise the tax. A v4 hook charges its fee
///         inside the swap and can charge it in EITHER currency, so pointing it at the quote side
///         makes the slices arrive as ETH already. The bracketed step disappears.
///
///         ── WHAT IS TAXED, EXACTLY ───────────────────────────────────────────────────────────
///         A SELL (OMR in, quote out) — the swap-direction expression of the old `ammPairs[to]`
///         semantics. **BUYS ARE FREE**, as they are today.
///
///         The fee lands in `afterSwap`, on the UNSPECIFIED currency, which is what v4 lets a hook
///         take there. That has one consequence worth stating plainly rather than burying:
///
///           - **exact-input sell** (what every router and aggregator produces for a sell): the
///             unspecified currency is the OUTPUT, so the fee is taken in the QUOTE. This is the
///             upgrade, and it is where the volume is.
///           - **exact-output sell** (the swapper names the ETH they want): the unspecified currency
///             is the INPUT, so the fee is taken in OMR — at the same rate, on the actual input
///             consumed. That is EXACTLY what the ERC-20 tax does today, so this path is at parity
///             with the status quo rather than a regression, and it is not a bypass: it is taxed,
///             just in the worse currency. Both accrue and both sweep to the same four wallets.
///
///         `afterSwap` is deliberately the charging point rather than `beforeSwap`: it sees the
///         BalanceDelta the swap actually produced, so a partially-filled swap (one that hits a
///         price limit) is charged on what really moved. `beforeSwap` would overcharge it.
///
///         ── THE PROPERTY THAT MAKES THE EVENT TRUSTWORTHY ────────────────────────────────────
///         A hook address is part of a PoolKey, so **anyone can create a pool that uses this hook**.
///         Without a gate, an attacker could stand up an (OMR, WORTHLESS) pool, swap against
///         themselves, and emit a real `SellTaxTaken` with a real transaction hash — fabricated
///         revenue wearing the one credential the backend's anti-fabrication gate trusts. So
///         `beforeInitialize` REVERTS unless one side is OMR and the other is a quote currency the
///         Safe has allowed. Every event this contract emits therefore describes a real OMR sell
///         into a real approved market, and every wei it accrues is an asset the Safe chose to hold.
///
///         ── WHAT AN IMMUTABLE HOOK MUST SHIP ON DAY ONE ──────────────────────────────────────
///         v4 encodes a hook's permissions in the low 14 bits of its ADDRESS. They cannot be
///         changed; adding a callback later means a new hook and a full liquidity migration. This
///         contract's logic is immutable too (no proxy — see the note on neutrality below), so the
///         same is true of any seam the roadmap needs. Hence two things that look unused today:
///           - `beforeSwap` / the fee-override return slot, so a dynamic-fee pool can use THIS hook
///             later. The rate ships FLAT (no override) — a fee curve is a new economic surface and
///             belongs in its own sign-off, not smuggled in with an infrastructure migration.
///           - `observer`, the oracle seam (§5). The oracle is step 3 and is its own contract with
///             its own audit surface; without this seam it could not be wired to this pool at all.
///
///         ── ANTI-RUG POSTURE, for the auditor and the token scanners ─────────────────────────
///         - `MAX_SELL_TAX_BPS` (1000 = 10%) is a COMPILE-TIME cap, mirroring `OMR.sol`. The Safe
///           can never set a confiscatory rate. It is a ceiling on THIS LAYER: `OMR.sol` taxes the
///           same sale from inside `_update` and the two contracts cannot see each other, so a seller
///           pays the SUM of whatever is armed on their venue (red-team C3). One venue, one layer —
///           this hook taxes the canonical pool and the token path stays at zero, which is also what
///           keeps the POL-pairing bot's LP add into this pool from being taxed on arrival.
///         - The remainder rule sits on the LP slice, so dev + rwa + community + lp == total EXACTLY
///           however the bps divide. Three of four round down; a "natural" last slice would strand
///           wei belonging to nobody. Same discipline as `OMR.sol`, `OmertaBond` and the backend's
///           ingest. The COMMUNITY slice (treasury-to-family Phase 3) funds the family buyback —
///           its recipient must be the community-buyback keeper wallet, a SEPARATE key from the
///           treasury's (the custody rule: booking family backing against ETH the family keeper
///           does not hold is the class `allocated <= held` exists to prevent).
///         - **There is no pause.** A hook that can revert `beforeSwap` can halt a public market,
///           and that is a power this contract deliberately does not take. The off switch is
///           `setSellTax(0, 0, 0, 0)`: the fee stops, the pool keeps trading.
///         - The fee ACCRUES here and is swept in a separate transaction. It is not pushed to four
///           external addresses mid-swap, because then any one of them reverting on receipt would
///           brick the pool. Pool liveness must not depend on a recipient's behaviour.
///         - `sweep` is permissionless and pays ONLY the Safe-set recipients. Nobody can redirect
///           it; the balance it holds is bounded by how often it is called.
///
///         ── WHAT THIS DOES NOT DO ────────────────────────────────────────────────────────────
///         No age-based rate. `beforeSwap`/`afterSwap` receive the ROUTER as `sender`, not the
///         person, and the documented `IMsgSender(sender).msgSender()` recovery is a courtesy a
///         router may simply not implement — a wall that stops contributing precisely when someone
///         attacks it. The 48h early-exit decay stays at the game boundary (`src/tax.js`), where the
///         account's own ledger is authoritative and unfakeable.
///
///         Pool-local enforcement is the accepted cost (design §4): anyone may open an unhooked OMR
///         pool and trade untaxed. The defence is depth (protocol-owned liquidity), backed by
///         `OMR.sol`'s transfer tax retained ARMED AT ZERO as a universal backstop.
contract OmertaHook is IHooks, IInitializerHook, IOmrV4ObservationSource, Ownable2Step {
    // ── permissions (immutable, encoded in this contract's address) ──────────────────────────────
    /// @notice The exact flag set this hook implements. The constructor refuses to deploy anywhere
    ///         that does not carry it, which is what makes the CREATE2 salt search part of the
    ///         deploy rather than an assumption. Mined deliberately WIDE (design §2.2): an unused
    ///         callback that returns its selector is nearly free; a missing one is a migration.
    uint160 public constant HOOK_FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG // gate: only OMR / approved-quote pools may use this hook
            | Hooks.AFTER_INITIALIZE_FLAG // request the oracle's initial observation
            | Hooks.BEFORE_SWAP_FLAG // reserved: the dynamic-fee override slot
            | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG // reserved: input-side fees
            | Hooks.AFTER_SWAP_FLAG // the sell tax
            | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG // ...taken as a delta on the unspecified currency
    );

    /// @notice Mirrors `OMR.MAX_SELL_TAX_BPS`. Kept as a compile-time constant in BOTH contracts on
    ///         purpose: the cap must survive the migration whichever layer is charging.
    uint256 public constant MAX_SELL_TAX_BPS = 1000; // 10%

    /// @notice Gas stipend for an isolated observer poke. Bounded so a misbehaving observer cannot
    ///         consume the caller's whole budget.
    uint256 public constant OBSERVER_GAS = 150_000;

    /// @notice THE LONGEST HALT THIS CONTRACT CAN EXPRESS. Anti-snipe is the only thing here that can
    ///         refuse a swap, and the header is explicit that a hook able to revert can halt a public
    ///         market. That objection is answered by CONSTRUCTION rather than by promise: the window
    ///         is counted from an initialization block that is already in the past, and its length is
    ///         capped at compile time — so a compromised Safe cannot extend it, cannot renew it, and
    ///         cannot re-arm it on a pool that has already opened. It expires with nobody acting.
    ///         ~200 blocks is minutes, not hours, on any chain we would deploy to.
    uint256 public constant MAX_ANTISNIPE_BLOCKS = 200;

    IPoolManager public immutable poolManager;
    /// @notice The taxed token. A pool is only allowed on this hook if one of its currencies is OMR.
    address public immutable omr;
    /// @inheritdoc IInitializerHook
    /// @dev This must be the exact singleton LBPStrategy configured in Liquidity Launcher. The
    ///      strategy verifies it through ERC-165 before it accepts the launch configuration.
    address public immutable authorized;

    // ── configuration (Safe) ─────────────────────────────────────────────────────────────────────
    uint256 public sellTaxBps; // 0 = off (the deploy default). The TOTAL rate.
    uint256 public taxDevBps; // of the total; founder revenue
    uint256 public taxRwaBps; // of the total; the treasury
    uint256 public taxCommunityBps; // of the total; the family buyback (treasury-to-family Phase 3)
    // LP takes the remainder — never stored, so it can never disagree with the other three.

    address public devRecipient;
    address public rwaRecipient;
    /// @notice The community-buyback keeper wallet — a SEPARATE key from the treasury's (the custody
    ///         rule; see the header). Community ETH funds the family yield pool off-chain.
    address public communityRecipient;
    address public lpRecipient;

    /// @notice Quote currencies the Safe permits to be paired with OMR on this hook. The empty map
    ///         is the deploy default, so until the Safe allows one, NO pool can be created here.
    mapping(Currency => bool) public allowedQuote;

    /// @notice Optional oracle sink (design §5). Zero = no observer, which is the deploy default.
    IOmrHookObserver public observer;

    // ── the opening window (anti-snipe) ──────────────────────────────────────────────────────────
    // The launch argues nobody can dump at the bell because the 120h bond vest outlasts the 72h
    // window — but that is an argument about BONDERS. It says nothing about someone who buys in
    // block 0 and sits on it, and since the genesis price equals the LP init price by design, that
    // buyer captures the whole early move for the price of a 9% exit tax they are glad to pay.
    uint256 public antiSnipeBlocks; // 0 = off (the deploy default)
    uint256 public antiSnipeBuyBps; // extra fee on buys inside the window
    uint256 public antiSnipeMaxBuy; // largest single buy inside the window, in QUOTE. 0 = uncapped.

    /// @notice The block a pool opened, per pool. Written once, in `afterInitialize`. Never updated —
    ///         which is what makes the window non-renewable.
    mapping(PoolId => uint256) public openedAt;
    /// @notice The immutable opening deadline captured from `antiSnipeBlocks` at initialization.
    ///         Later Safe changes configure future pools but cannot extend or re-arm this one.
    mapping(PoolId => uint256) public openingEndsAt;

    // ── surge (design §2.2) ──────────────────────────────────────────────────────────────────────
    // Scales the rate with PRICE IMPACT rather than with depth consumed, because impact is the damage
    // metric `tools/bond-dials.js` identified when it sized `dailyCapOMR` ("the damage metric that
    // matters, since a griefer need not profit"), and because measuring the price the pool actually
    // moved to needs no oracle and no conversion between L and token units.
    uint256 public surgeMaxBps; // 0 = off. The ceiling impact can drive the rate to.
    uint256 public surgeFullBps; // the impact (in bps) at which the ceiling is reached.

    /// @dev Transient slot holding the pre-swap `sqrtPriceX96`. Per-swap scratch, never state: it is
    ///      written in `beforeSwap` and read in `afterSwap` of the SAME call, so it must not survive
    ///      the transaction and must not cost a cold SSTORE on every trade.
    bytes32 private constant PRE_PRICE_SLOT = keccak256("omerta.hook.prePrice");
    bytes32 private constant OPENING_BUY_SLOT = keccak256("omerta.hook.openingBuy");
    /// @dev Packed `(blockNum << 160) | sqrtPriceX96` per pool so same-block multi-tx split dumps
    ///      retain the opening block's pre-swap price alongside pool-keyed transient storage.
    mapping(PoolId => uint256) private _blockPrePrice;

    /// @notice Fees taken and not yet swept, per currency. Four counters rather than one total, so
    ///         the split that the event reports is exactly the split that gets transferred.
    struct Owed {
        uint256 dev;
        uint256 rwa;
        uint256 community;
        uint256 lp;
    }

    mapping(Currency => Owed) public owed;

    /// @dev One packed slot per pool. `tickCumulative` is the integral of the active tick over chain
    ///      seconds, matching the v3 oracle convention. It is updated before replacing `tick` with
    ///      each swap's post-swap tick, so every interval is charged to the price that actually
    ///      prevailed during it. The uint32 timestamp and int56 cumulative deliberately use v3's
    ///      wrapping arithmetic. A full last-write time keeps counterfactual accumulation continuous
    ///      even when an idle interval spans the whole uint32 timestamp range.
    struct TickAccumulator {
        int56 tickCumulative;
        int24 tick;
        uint32 blockTimestamp;
        bool initialized;
        // Fits the existing packed slot; the externally returned timestamp remains uint32.
        uint64 fullTimestamp;
    }

    mapping(PoolId => TickAccumulator) private _tickAccumulators;

    // ── events ───────────────────────────────────────────────────────────────────────────────────
    /// @notice One per taxed swap. `sender` is the PoolManager's caller — for an ordinary trade that
    ///         is the ROUTER, not the person (see "what this does not do"). It is emitted as
    ///         telemetry, never relied on as identity.
    event SellTaxTaken(
        address indexed sender,
        PoolId indexed poolId,
        Currency indexed currency,
        uint256 total,
        uint256 dev,
        uint256 rwa,
        uint256 community,
        uint256 lp
    );
    event Swept(Currency indexed currency, uint256 dev, uint256 rwa, uint256 community, uint256 lp);
    event SellTaxSet(uint256 bps, uint256 devBps, uint256 rwaBps, uint256 communityBps);
    event RecipientsSet(address dev, address rwa, address community, address lp);
    event QuoteAllowed(Currency indexed currency, bool allowed);
    event ObserverSet(address observer);
    /// @notice Signals keepers to call `pokeObserver` after settlement has fully completed. Calling
    ///         an arbitrary observer from inside PoolManager.unlock would let it leave a deferred
    ///         currency delta that only reverts when the outer unlock finishes.
    event ObservationRequested(PoolId indexed poolId);
    event AntiSnipeSet(uint256 blocks_, uint256 buyBps, uint256 maxBuy);
    event SurgeSet(uint256 maxBps, uint256 fullBps);
    event PoolOpened(PoolId indexed poolId, uint256 blockNumber);

    // ── errors ───────────────────────────────────────────────────────────────────────────────────
    error HookAddressMismatch();
    error NotPoolManager();
    error HookNotImplemented();
    error BadBps();
    error ZeroAddress();
    error InvalidRecipient();
    error PoolNotAllowed();
    error InvalidInitializer(address caller, address expected);
    error NothingToSweep();
    /// @dev The opening window's two refusals. Named separately from `PoolNotAllowed` so a swapper
    ///      who hits one can tell "this pool is not for me" from "you are early and too big".
    error SnipeTooLarge();
    error SnipeExactOutput();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(IPoolManager poolManager_, address omr_, address safe, address authorizedInitializer) Ownable(safe) {
        if (
            address(poolManager_) == address(0) || omr_ == address(0) || safe == address(0)
                || authorizedInitializer == address(0)
        ) revert ZeroAddress();
        // The permission bits ARE the address. Deploying to an address that does not carry exactly
        // this flag set would silently give the pool a different hook contract than the one audited.
        if (uint160(address(this)) & Hooks.ALL_HOOK_MASK != HOOK_FLAGS) revert HookAddressMismatch();
        poolManager = poolManager_;
        omr = omr_;
        authorized = authorizedInitializer;
    }

    /// @inheritdoc IERC165
    /// @dev This is the same interface signal checked by Liquidity Launcher's MigratorParams.validateHook.
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IInitializerHook).interfaceId
            || interfaceId == type(IOmrV4ObservationSource).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    // ── admin (the Safe) ─────────────────────────────────────────────────────────────────────────

    /// @notice Arm/tune the sell tax and how it splits. Signature mirrors `OMR.setSellTax` exactly so
    ///         the two layers stay in lockstep and neither can be tuned by habit into disagreement.
    ///         `devBps + rwaBps + communityBps <= bps`; LP takes the remainder.
    function setSellTax(uint256 bps, uint256 devBps, uint256 rwaBps, uint256 communityBps) external onlyOwner {
        if (bps > MAX_SELL_TAX_BPS) revert BadBps();
        if (devBps + rwaBps + communityBps > bps) revert BadBps();
        if (
            bps > 0
                && (devRecipient == address(0)
                    || rwaRecipient == address(0)
                    || communityRecipient == address(0)
                    || lpRecipient == address(0))
        ) {
            revert ZeroAddress();
        }
        sellTaxBps = bps;
        taxDevBps = devBps;
        taxRwaBps = rwaBps;
        taxCommunityBps = communityBps;
        emit SellTaxSet(bps, devBps, rwaBps, communityBps);
    }

    function setRecipients(address dev, address rwa, address community, address lp) external onlyOwner {
        if (dev == address(0) || rwa == address(0) || community == address(0) || lp == address(0)) {
            revert ZeroAddress();
        }
        // A sweep to this contract clears the owed claim without moving the asset out. There is
        // no unaccounted-balance rescue, so reject self for every native/ERC-20 fee leg.
        if (dev == address(this) || rwa == address(this) || community == address(this) || lp == address(this)) {
            revert InvalidRecipient();
        }
        devRecipient = dev;
        rwaRecipient = rwa;
        communityRecipient = community;
        lpRecipient = lp;
        emit RecipientsSet(dev, rwa, community, lp);
    }

    /// @notice Allow (or revoke) a quote currency for OMR pools on this hook. Revoking does not close
    ///         an existing pool — v4 pools cannot be closed — it only stops new ones being created.
    function setAllowedQuote(Currency currency, bool allowed) external onlyOwner {
        allowedQuote[currency] = allowed;
        emit QuoteAllowed(currency, allowed);
    }

    function setObserver(IOmrHookObserver observer_) external onlyOwner {
        observer = observer_;
        emit ObserverSet(address(observer_));
    }

    /// @notice Configure the opening window for pools initialized afterward. `blocks_ = 0` is off
    ///         and is the deploy default. Fee/cap changes affect a still-active window, but its
    ///         snapshotted deadline can never move.
    function setAntiSnipe(uint256 blocks_, uint256 buyBps, uint256 maxBuy) external onlyOwner {
        if (blocks_ > MAX_ANTISNIPE_BLOCKS) revert BadBps();
        // The extra buy fee lives under the same compile-time cap as the sell tax. The window must
        // not become a way to charge a rate the anti-rug wall forbids everywhere else.
        if (buyBps > MAX_SELL_TAX_BPS) revert BadBps();
        if (
            buyBps > 0
                && (devRecipient == address(0)
                    || rwaRecipient == address(0)
                    || communityRecipient == address(0)
                    || lpRecipient == address(0))
        ) {
            revert ZeroAddress();
        }
        antiSnipeBlocks = blocks_;
        antiSnipeBuyBps = buyBps;
        antiSnipeMaxBuy = maxBuy;
        emit AntiSnipeSet(blocks_, buyBps, maxBuy);
    }

    /// @notice Arm the surge. `maxBps = 0` is off and is the deploy default.
    /// @dev    `maxBps` is a CEILING WITHIN the existing cap, never an escape from it — the surge
    ///         raises the rate toward it as price impact grows, so a pool that is never moved much
    ///         is never charged more than `sellTaxBps`.
    function setSurge(uint256 maxBps, uint256 fullBps) external onlyOwner {
        if (maxBps > MAX_SELL_TAX_BPS) revert BadBps();
        // A zero `fullBps` would mean "reach the ceiling at zero impact", i.e. a flat raise wearing a
        // surge's name. Require a real ramp whenever the surge is armed.
        if (maxBps > 0 && fullBps == 0) revert BadBps();
        // (red team 2026-08-16) …and never arm a fee into unset wallets. `setSellTax` and `setAntiSnipe`
        // both refuse on this exact state; this one did not, and the deploy order arms the surge before
        // the recipients. Reproduced: 4.75 ETH accrued on a fresh hook and the permissionless `sweep`
        // paid every wei of it to address(0), irrecoverably.
        if (
            maxBps > 0
                && (devRecipient == address(0)
                    || rwaRecipient == address(0)
                    || communityRecipient == address(0)
                    || lpRecipient == address(0))
        ) {
            revert ZeroAddress();
        }
        surgeMaxBps = maxBps;
        surgeFullBps = fullBps;
        emit SurgeSet(maxBps, fullBps);
    }

    // ── the sweep ────────────────────────────────────────────────────────────────────────────────

    /// @notice Push accrued fees to the four wallets. Permissionless — it cannot send anywhere but
    ///         the Safe-set recipients, and keeping it open means a stalled Safe cannot strand fees.
    ///         Deliberately NOT done inside the swap: a recipient that reverts on receipt would then
    ///         brick the pool. Here it only fails this sweep, and the Safe can repoint and retry.
    function sweep(Currency currency) external {
        Owed memory o = owed[currency];
        if (o.dev == 0 && o.rwa == 0 && o.community == 0 && o.lp == 0) revert NothingToSweep();
        // (red team 2026-08-16) THE WALL AT THE POINT OF IRREVERSIBLE LOSS — and it is deliberately
        // UNREACHABLE defence in depth, which is worth saying rather than leaving a reader to wonder.
        // The three fee setters now refuse while any recipient is address(0), and `setRecipients`
        // refuses a zero, so no armed fee can accrue unwired. This holds anyway, because a sweep is
        // permissionless and `currency.transfer` to address(0) BURNS: a reverting sweep leaves the fees
        // where they are, recoverable the moment the Safe sets the wallets — the conservative direction,
        // and the one guard that does not depend on having enumerated every accrual path.
        if (
            devRecipient == address(0) || rwaRecipient == address(0) || communityRecipient == address(0)
                || lpRecipient == address(0)
        ) {
            revert ZeroAddress();
        }
        delete owed[currency]; // effects before interactions
        if (o.dev > 0) currency.transfer(devRecipient, o.dev);
        if (o.rwa > 0) currency.transfer(rwaRecipient, o.rwa);
        if (o.community > 0) currency.transfer(communityRecipient, o.community);
        if (o.lp > 0) currency.transfer(lpRecipient, o.lp);
        emit Swept(currency, o.dev, o.rwa, o.community, o.lp);
    }

    /// @notice Native fees arrive here when the hook `take`s them out of the PoolManager.
    receive() external payable {}

    // ── hooks ────────────────────────────────────────────────────────────────────────────────────

    /// @notice THE POOL GATE. One side must be OMR; the other must be an allowed quote currency.
    ///         Without this, anyone could mint this contract's events out of a worthless pool.
    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != authorized) revert InvalidInitializer(sender, authorized);
        bool zeroIsOmr = Currency.unwrap(key.currency0) == omr;
        bool oneIsOmr = Currency.unwrap(key.currency1) == omr;
        if (zeroIsOmr == oneIsOmr) revert PoolNotAllowed(); // neither side is OMR (both is impossible)
        Currency quote = zeroIsOmr ? key.currency1 : key.currency0;
        if (!allowedQuote[quote]) revert PoolNotAllowed();
        return IHooks.beforeInitialize.selector;
    }

    function afterInitialize(address, PoolKey calldata key, uint160, int24 tick)
        external
        onlyPoolManager
        returns (bytes4)
    {
        // Stamp the birth block. Written ONCE, here, and never updated anywhere — that is what makes
        // the opening window non-renewable, and it is why this is recorded rather than configured.
        PoolId id = key.toId();
        uint256 nowBlock = _blockNumber();
        openedAt[id] = nowBlock;
        openingEndsAt[id] = nowBlock + antiSnipeBlocks;
        _tickAccumulators[id] = TickAccumulator({
            tickCumulative: 0, tick: tick, blockTimestamp: uint32(block.timestamp), initialized: true,
            fullTimestamp: uint64(block.timestamp)
        });
        emit PoolOpened(id, nowBlock);
        emit ObservationRequested(id);
        return IHooks.afterInitialize.selector;
    }

    function _blockNumber() internal view returns (uint256) {
        if (address(100).code.length != 0) {
            (bool ok, bytes memory data) = address(100).staticcall(abi.encodeWithSignature("arbBlockNumber()"));
            if (ok && data.length == 32) return abi.decode(data, (uint256));
        }
        return block.number;
    }

    /// @notice THE OPENING WINDOW, and the surge's price snapshot.
    ///
    /// @dev    Returns no delta and no fee override (a zero override means "use the pool's stored
    ///         fee", correct for a static-fee pool and harmless for a dynamic-fee one) — the surge is
    ///         charged in `afterSwap` with the rest of the tax, because that is where the amount that
    ///         REALLY moved is known. All this does here is refuse the two snipe shapes and record the
    ///         price to measure impact against.
    ///
    ///         This is the ONLY function in this contract that can refuse a swap, and it can only do
    ///         so for `antiSnipeBlocks` (≤ `MAX_ANTISNIPE_BLOCKS`) after a pool opens. See that
    ///         constant for why that is not a pause.
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        _guardOpening(key, params);

        // Snapshot for the surge on SELLS only, keyed per PoolId so multi-hop/cross-pool swaps
        // never alias, and anchored across same-block transactions via `_blockPrePrice[id]`.
        // Buys must not anchor pre-price below the post-buy OMR price.
        if (surgeMaxBps > 0) {
            bool zeroIsOmr = Currency.unwrap(key.currency0) == omr;
            if (zeroIsOmr != (Currency.unwrap(key.currency1) == omr) && params.zeroForOne == zeroIsOmr) {
                PoolId id = key.toId();
                bytes32 slot = keccak256(abi.encode(PRE_PRICE_SLOT, id));
                uint256 existing;
                assembly ("memory-safe") {
                    existing := tload(slot)
                }
                if (existing == 0) {
                    uint256 nowBlock = _blockNumber();
                    uint256 packed = _blockPrePrice[id];
                    uint160 prePrice;
                    if ((packed >> 160) == nowBlock && uint160(packed) != 0) {
                        prePrice = uint160(packed);
                    } else {
                        (prePrice,,,) = StateLibrary.getSlot0(poolManager, id);
                        _blockPrePrice[id] = (nowBlock << 160) | uint256(prePrice);
                    }
                    assembly ("memory-safe") {
                        tstore(slot, prePrice)
                    }
                }
            }
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    /// @dev The opening window's refusals, split out to keep `beforeSwap` readable.
    ///      Applies to BUYS only: a sell during the window is already taxed, and refusing sells would
    ///      be a honeypot — the exact thing `MAX_SELL_TAX_BPS` exists to make impossible.
    function _guardOpening(PoolKey calldata key, SwapParams calldata params) private {
        PoolId id = key.toId();
        uint256 opened = openedAt[id];
        uint256 deadline = openingEndsAt[id];
        // A pool that predates the stamp (impossible for a pool created against this hook, since
        // `afterInitialize` always runs) reads zero and is treated as long since open.
        if (opened == 0 || _blockNumber() >= deadline) return;

        bool zeroIsOmr = Currency.unwrap(key.currency0) == omr;
        if (zeroIsOmr == (Currency.unwrap(key.currency1) == omr)) return; // not an OMR pool: not ours to guard
        if (params.zeroForOne == zeroIsOmr) return; // OMR is the INPUT ⇒ a sell ⇒ untouched

        uint256 cap = antiSnipeMaxBuy;
        // If Safe explicitly disarmed anti-snipe (cap == 0 and fee == 0), stop refusing exact-output buys.
        if (cap == 0 && antiSnipeBuyBps == 0) return;

        // EXACT-OUTPUT BUYS ARE REFUSED OUTRIGHT, and this is the load-bearing half of the cap rather
        // than an extra. A cap on the quote spent is trivially circumvented by naming the OMR you
        // want and letting the router work out the input — so a cap without this is not a cap.
        if (params.amountSpecified > 0) revert SnipeExactOutput();

        if (cap == 0) return; // fee-only window: legitimate, and the default when no size is set
        // Track cumulative exact-input buy spend across hops within the same transaction so atomic
        // multi-swap splitting cannot bypass the opening buy cap.
        uint256 spent = uint256(-params.amountSpecified);
        bytes32 buySlot = keccak256(abi.encode(OPENING_BUY_SLOT, id));
        uint256 prev;
        assembly ("memory-safe") {
            prev := tload(buySlot)
        }
        if (spent > cap || prev > cap - spent) revert SnipeTooLarge();
        uint256 next = prev + spent;
        assembly ("memory-safe") {
            tstore(buySlot, next)
        }
    }

    /// @notice THE SELL TAX. Returns a positive delta on the unspecified currency, which the
    ///         PoolManager credits to this hook and debits from the swapper; the hook then `take`s
    ///         it. Zero on a buy, on an untaxed pool, and whenever the rate is off.
    function afterSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata
    ) external onlyPoolManager returns (bytes4, int128) {
        PoolId id = key.toId();
        uint160 postSqrtPriceX96 = _writeTickAccumulator(id);
        emit ObservationRequested(id);
        if (surgeMaxBps > 0 && postSqrtPriceX96 != 0) {
            _advanceSurgeHighWatermark(key, params, id, postSqrtPriceX96);
        }

        (Currency feeCurrency, uint256 total) = _fee(key, params, delta, postSqrtPriceX96);
        if (total == 0) return (IHooks.afterSwap.selector, 0);

        _accrue(sender, key, feeCurrency, total); // effects
        poolManager.take(feeCurrency, address(this), total); // then the interaction
        return (IHooks.afterSwap.selector, int128(uint128(total)));
    }

    /// @inheritdoc IOmrV4ObservationSource
    /// @dev Counterfactually brings the accumulator forward through an idle interval. No keeper is
    ///      needed to make quiet-pool time count, and no external contract is entered from a hook
    ///      callback. An unknown pool reports `initialized = false` instead of fabricating tick 0.
    function currentTickCumulative(PoolId id)
        external
        view
        returns (int56 tickCumulative, uint32 blockTimestamp, bool initialized)
    {
        TickAccumulator memory accumulator = _tickAccumulators[id];
        if (!accumulator.initialized) return (0, 0, false);

        blockTimestamp = uint32(block.timestamp);
        uint256 elapsed = block.timestamp - accumulator.fullTimestamp;
        unchecked {
            tickCumulative = accumulator.tickCumulative + int56(int256(accumulator.tick) * int256(elapsed));
        }
        initialized = true;
    }

    /// @dev Accrue the tick that prevailed since the prior write, then adopt the post-swap tick.
    ///      This is deliberately internal bookkeeping only: the oracle's window policy and price
    ///      conversion remain outside the PoolManager callback path.
    function _writeTickAccumulator(PoolId id) private returns (uint160 sqrtPriceX96) {
        TickAccumulator storage accumulator = _tickAccumulators[id];
        if (!accumulator.initialized) return 0;

        uint32 blockTimestamp = uint32(block.timestamp);
        uint256 elapsed = block.timestamp - accumulator.fullTimestamp;
        unchecked {
            accumulator.tickCumulative += int56(int256(accumulator.tick) * int256(elapsed));
        }
        accumulator.blockTimestamp = blockTimestamp;
        accumulator.fullTimestamp = uint64(block.timestamp);
        int24 tick;
        (sqrtPriceX96, tick,,) = StateLibrary.getSlot0(poolManager, id);
        accumulator.tick = tick;
    }

    /// @dev Which currency the fee lands in and how much of it. Returns `total == 0` — the "charge
    ///      nothing" answer — for a buy, for an unrecognised pool, and whenever the rate is off.
    ///      Split out from `afterSwap` because the two together do not fit the EVM's stack.
    function _fee(PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, uint160 postSqrtPriceX96)
        private
        view
        returns (Currency feeCurrency, uint256 total)
    {
        bool zeroIsOmr = Currency.unwrap(key.currency0) == omr;
        // Defensive: `beforeInitialize` already guarantees exactly one side is OMR, and a pool that
        // predates this hook cannot exist (the hook is part of the PoolKey). Belt-and-braces.
        if (zeroIsOmr == (Currency.unwrap(key.currency1) == omr)) return (feeCurrency, 0);

        // A SELL is OMR flowing IN. `zeroForOne` means currency0 is the input.
        bool isSell = params.zeroForOne == zeroIsOmr;

        // BUYS ARE FREE, except inside the opening window — and even there the rate is windowed
        // rather than permanent. The permanent buy-side rate the four-slice resolution calls for is
        // deliberately NOT this (design §3): it is an economic surface with a fourth recipient, and it
        // should not arrive smuggled in behind a launch guard.
        uint256 rate = isSell ? _sellRate(key.toId(), postSqrtPriceX96, zeroIsOmr) : _openingBuyRate(key);
        if (rate == 0) return (feeCurrency, 0);

        // The unspecified currency is the OUTPUT for an exact-input swap and the INPUT for an
        // exact-output one — see the header for why that is left as-is rather than forced. Derived
        // from `zeroForOne` rather than from `zeroIsOmr`: the two are equal only because of the sell
        // guard directly above, and a fee-currency derivation that silently depends on a guard three
        // lines away is a trap for whoever edits the guard.
        bool feeOnCurrency0 = params.amountSpecified < 0 ? !params.zeroForOne : params.zeroForOne;
        feeCurrency = feeOnCurrency0 ? key.currency0 : key.currency1;

        // Positive when the swapper is receiving (exact input: their output), negative when paying
        // (exact output: their input). The rate applies to the magnitude either way.
        int128 swapperDelta = feeOnCurrency0 ? delta.amount0() : delta.amount1();
        uint256 base = swapperDelta < 0 ? uint256(uint128(-swapperDelta)) : uint256(uint128(swapperDelta));
        total = (base * rate) / 10000;
    }

    /// @dev After a BUY raises OMR's price above an existing same-block/same-tx sell anchor,
    ///      advance that anchor to the post-buy high-watermark so a subsequent dump back down pays
    ///      surge tax from the peak. A small buy that leaves OMR below the existing anchor never
    ///      lowers/resets the anchor, so wash buys cannot erase a dump anchor.
    function _advanceSurgeHighWatermark(
        PoolKey calldata key,
        SwapParams calldata params,
        PoolId id,
        uint160 postSqrtPriceX96
    ) private {
        bool zeroIsOmr = Currency.unwrap(key.currency0) == omr;
        if (zeroIsOmr == (Currency.unwrap(key.currency1) == omr)) return;
        if (params.zeroForOne == zeroIsOmr) return; // sell: never raise/alter anchor here

        uint256 nowBlock = _blockNumber();
        uint256 packed = _blockPrePrice[id];
        if ((packed >> 160) == nowBlock) {
            uint160 blockPre = uint160(packed);
            if (blockPre != 0 && (zeroIsOmr ? postSqrtPriceX96 > blockPre : postSqrtPriceX96 < blockPre)) {
                _blockPrePrice[id] = (nowBlock << 160) | uint256(postSqrtPriceX96);
            }
        }
        bytes32 slot = keccak256(abi.encode(PRE_PRICE_SLOT, id));
        uint256 txPre;
        assembly ("memory-safe") {
            txPre := tload(slot)
        }
        if (txPre != 0 && (zeroIsOmr ? uint256(postSqrtPriceX96) > txPre : uint256(postSqrtPriceX96) < txPre)) {
            assembly ("memory-safe") {
                tstore(slot, postSqrtPriceX96)
            }
        }
    }

    /// @dev The sell rate: the flat base, raised toward `surgeMaxBps` by the PRICE IMPACT this swap
    ///      actually caused in the sell direction. Impact is measured, not modelled — the pre-swap
    ///      `sqrtPriceX96` was stashed in transient storage by `beforeSwap`, and the post-swap price
    ///      is read here — so there is no oracle, no liquidity math, and nothing for a manipulated
    ///      feed to loosen. The result can only ever sit BETWEEN `sellTaxBps` and `surgeMaxBps`,
    ///      both of which the Safe set under `MAX_SELL_TAX_BPS` — the anti-rug wall binds the surge
    ///      by construction.
    function _sellRate(PoolId id, uint160 postSqrtPriceX96, bool zeroIsOmr) private view returns (uint256) {
        uint256 base = sellTaxBps;
        uint256 ceil = surgeMaxBps;
        if (ceil <= base) return base; // surge off, or configured at/below base: flat

        bytes32 slot = keccak256(abi.encode(PRE_PRICE_SLOT, id));
        uint256 pre;
        assembly ("memory-safe") {
            pre := tload(slot)
        }
        if (pre == 0) return base; // no snapshot (surge armed mid-tx?) — charge the base, never guess

        uint256 post = uint256(postSqrtPriceX96);
        if (post == 0) return base;

        // Sell-direction Δ sqrtPrice / sqrtPrice, in bps. Selling OMR lowers sqrtPrice when
        // currency0 == OMR (zeroIsOmr) and raises sqrtPrice when currency1 == OMR (!zeroIsOmr).
        uint256 diff = zeroIsOmr ? (pre > post ? pre - post : 0) : (post > pre ? post - pre : 0);
        uint256 impactBps = (diff * 10000) / pre;
        if (impactBps >= surgeFullBps) return ceil;
        return base + ((ceil - base) * impactBps) / surgeFullBps;
    }

    /// @dev The opening window's buy fee. Zero — the permanent state — outside the window, when the
    ///      window is off, and when the window carries no fee (a size-cap-only configuration).
    function _openingBuyRate(PoolKey calldata key) private view returns (uint256) {
        PoolId id = key.toId();
        uint256 opened = openedAt[id];
        if (opened == 0 || _blockNumber() >= openingEndsAt[id]) return 0;
        return antiSnipeBuyBps;
    }

    /// @dev Book the four slices. The remainder rule sits on LP, so they sum to `total` exactly.
    ///
    ///      The divisor is `sellTaxBps` because each slice is defined as its share OF THE RATE — but
    ///      the BUY path's rate is `antiSnipeBuyBps`, an INDEPENDENT lever, and both ship at 0. The
    ///      window is armed for a pool's OPENING, which is precisely the moment the sell tax may not be
    ///      armed yet, so dividing unconditionally panicked (0x12) and refused every buy inside the
    ///      window — the launch guard closing the market it was written to protect, on a contract with
    ///      no proxy to fix it. With no split configured the fee goes wholly to LP, which is already
    ///      where the remainder rule sends whatever the three named slices don't claim: it deepens the
    ///      pool rather than paying anyone, which is the right default for an unconfigured rate.
    function _accrue(address sender, PoolKey calldata key, Currency feeCurrency, uint256 total) private {
        uint256 denom = sellTaxBps;
        uint256 dev;
        uint256 rwa;
        uint256 community;
        if (denom > 0) {
            dev = (total * taxDevBps) / denom;
            rwa = (total * taxRwaBps) / denom;
            community = (total * taxCommunityBps) / denom;
        }
        uint256 lp = total - dev - rwa - community;

        Owed storage o = owed[feeCurrency];
        o.dev += dev;
        o.rwa += rwa;
        o.community += community;
        o.lp += lp;

        emit SellTaxTaken(sender, key.toId(), feeCurrency, total, dev, rwa, community, lp);
    }

    /// @notice Run the optional observer only after PoolManager settlement has ended. Permissionless
    ///         because it can update only the Safe-selected observer, for a pool this hook opened.
    /// @dev    A reverting/gas-hungry observer is swallowed and bounded. More importantly, this call
    ///         never runs inside PoolManager.unlock, so an observer cannot return successfully with
    ///         an unsettled transient currency delta and poison an otherwise valid swap.
    function pokeObserver(PoolKey calldata key) external {
        PoolId id = key.toId();
        if (address(key.hooks) != address(this) || openedAt[id] == 0) revert PoolNotAllowed();

        IOmrHookObserver obs = observer;
        if (address(obs) == address(0)) return;
        try obs.observe{gas: OBSERVER_GAS}(key) {} catch {}
    }

    // ── unused callbacks ─────────────────────────────────────────────────────────────────────────
    // Their flags are NOT set, so the PoolManager never calls them. They revert rather than return a
    // selector so that a mis-mined address (one carrying a flag this contract does not implement)
    // fails loudly on first use instead of silently no-op'ing a permission nobody meant to grant.

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
