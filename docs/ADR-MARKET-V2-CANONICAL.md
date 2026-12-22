# ADR: Canonical On-Chain Stack — Market V2 (Superseding Dormant V1 `4663`)

- **Status:** Accepted
- **Date:** 2026-12-14
- **Scope:** On-chain `$OMR` tokenomics, settlement manager, swap router, native ETH staking rewards, `/v1/defi`, `/defi`, deployment tooling, and keeper automation.

## Decision

1. **Market V2 is the sole canonical launch stack.** All new mainnet deployment, verification, `/v1/defi` read integration, `/defi` wallet ABI selectors, and keeper automation target Market V2:
   - `OmertaRestrictedOMRV2` (fixed 100,000,000 OMR supply, sealed operator/recipient policy, EIP-7702 safe exits)
   - `OmertaPoolManagerV2` (mandatory immutable 400 bps trade fee on buys & sells)
   - `OmertaHookV2` (bounded 0–50 bps sell-pressure surcharge, epoch TWAP observations)
   - `OmertaSwapRouterV2` (self-routed canonical ETH/OMR swap entry point; exempts OMR → ETH sell exits from `isRecipient(msg.sender)` so EIP-7702 delegated wallets can always exit)
   - `OmertaEthRewardsV2` + `OmertaEthStakingV2` (30-day per-deposit OMR locks earning native ETH reward epochs; EIP-7702 safe withdrawals)
   - `OmertaGenesisCoordinatorV2`, `OmertaMarketStateV2`, `OmertaStabilityControllerV2`, `OmertaTurfV2`, `OmertaInventoryBondV2`, `OmertaCommitmentVaultV2`, `OmertaArbitrageV2`.

2. **Dormant V1 chain `4663` deployment is formally superseded and frozen.**
   - `omerta-contracts/deployments/4663/manifest.json` and legacy V1 contracts (`ProtocolLiquidityVault`, `OMRStaking`, `OmertaBond`, V1 `OmertaHook`) are retained read-only for historical audit lineage only and will NOT be mixed with Market V2.
   - Rationale: V1 and V2 are mutually incompatible (`ProtocolLiquidityVault` reverts on `OmertaHookV2` permission flags; `OmertaRestrictedOMRV2` requires 100% genesis supply before policy seal).

3. **Single canonical fee schedule (`omerta-contracts/config/market-v2-params.json`).**
   - Every doc, `/v1/defi`, `/defi`, and deployment script derives from `omerta-contracts/config/market-v2-params.json`:
     - **350 bps base fee** on buys and sells: `127 bps` Developer treasury, `51 bps` RWA reserve, `76 bps` Community treasury, `96 bps` Protocol-Owned Liquidity (POL, + atomic rounding remainder).
     - **50 bps native ETH staking allocation** → **400 bps total ordinary protocol charge**.
     - **0–50 bps bounded hook surcharge** → **450 bps maximum protocol charge** (plus static `30 bps` LP fee and network gas).
   - Legacy `0%` (`render.yaml` placeholder), `500 bps` (`DESIGN.md` draft), and `900 bps` V1 sell-tax specs are retired.

4. **Self-routed swaps replace external Universal Router Gate 4.**
   - Because `OmertaPoolManagerV2.unlock()` is `onlyOperator`, canonical swaps route through `OmertaSwapRouterV2`. Mainnet launch readiness no longer blocks on third-party Uniswap Labs Universal Router hook allowlisting.

5. **Role separation and launch safety.**
   - `guardian`, `keeper`, and `governanceSafe` MUST be distinct addresses (enforced in `DeployMarketV2.s.sol` and keeper manifest validation).
   - Production remains dormant (`configured: false`) until verified Market V2 deployment, source verification on Blockscout, sealed policy checks, and explicit launch approval.

6. **Canonical chain topology and Door 3 audit partition.**
   - See [ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md](ADR-CHAIN-TOPOLOGY-AND-AUDIT-SCOPE.md) for the single-chain Robinhood Chain (`chainId = 4663`) topology aligning Market V2, `OmertaWorkEscrowV2`, `StreetDeed`, `OmertaStreetDeedAccountV2`, `OmertaStreetDeedSettlementV2`, `DynastyNFT`, `GearVault`, and `OmertaFees`, and separating Tier 1 canonical launch contracts from Tier 2 frozen legacy lineage.
