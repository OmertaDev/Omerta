# OMERTÀ — launch readiness checklist and plan

**Market scope:** the [current market design](omerta-contracts/docs/market/DESIGN.md) and
[runbook](omerta-contracts/docs/market/RUNBOOK.md) define market economics and activation.
Dated contract measurements and deployment commands below are evidence for their stated targets;
they must not be reused as current market parameters or deployment clearance.

**Written 2026-08-11; security policy amended 2026-09-08.** The gated plan. `GTM.md` says who we are reaching and in what order;
`MARKETING.md` says what we say; this says **what has to be true before each door opens, and who
decides.**

The active security gate follows the
[agent-led security review policy](omerta-contracts/SECURITY-REVIEW-POLICY.md): pin source and scope,
execute the relevant proofs/tests/fuzzing/invariants, triage static results, and retain findings and
retest evidence. Historical status measurements below retain their original dates and do not clear
a changed release or an unreviewed deployment phase.

Two rules govern the whole document:

1. **A gate is not a task.** Tasks can be worked around under pressure; gates cannot. Where something
   is a gate it says so, and the correct response to a red gate is to move the date, never the gate.
2. **Verified state only.** Everything marked ✅ was checked against the tree on 2026-08-11 with the
   command named beside it. Anything unverified is marked ⬜ even where it is probably fine — an
   unchecked box that "should be OK" is how a launch finds out at 3am.

---

## THE THREE DOORS

There are three distinct launches here and conflating them is the main way this goes wrong.

| | What opens | Gated on | Status |
|---|---|---|---|
| **DOOR 1 — the game** | Real players in a live city. No chain, no token sale, no real-money extraction. | Engineering + ops readiness only | **Effectively open.** Blocked only by the Phase-0 activation items below. |
| **DOOR 2 — the agent channel** | Segment B: MCP directories, Show HN, `/arena`. | Door 1 populated | **OPEN** — `omerta-mcp@1.0.0` is live on npm (verified 2026-08-11); 1.0.1 republish pending via the publish workflow. |
| **DOOR 3 — the chain** | Genesis window, pool, community drop, on-chain extraction. | Scoped agent-led review, current `forge test`, owner launch acceptance, and applicable routing/operational checks | **Scope-specific review required.** A character NFT review does not clear the other rails. |

**Doors 1 and 2 do not wait for Door 3.** That separation is the single most important structural
decision in this plan: it means we can launch a game, learn from real players, and fix what they
find, months before anything touches real money — and it means a slipped audit does not slip the
product.

---

# DOOR 1 — the game

## 1.1 Engineering gates ✅ *(all verified 2026-08-11)*

| Gate | Command | State |
|---|---|---|
| Full suite green | `npm test` | ✅ 100 suites |
| §10.4 conservation drift-0 | `node tools/sim.js` | ✅ ends `§10.4 holds exactly` |
| Every SQL string parses on **real** Postgres | `npm run pgquery` | ✅ (pg-mem cannot see the `uuid = text` class that took production down on 2026-07-30) |
| Loop / lock / ledger integrity on real Postgres | `npm run pgcheck` | ✅ 43/43 |
| Mobile layout, real Chromium, two viewports | `npm run mobile` | ✅ |
| Client wiring — every button reaches a real route, sends fields the handler reads, and reads fields the board sends | `node test/client.js` | ✅ 7 checks |
| Contracts | `cd omerta-contracts && forge test` | ✅ 531/531 across 27 suites (2026-08-27) |
| Docs, routes, and public copy match the tree | `node test/routes.js && node test/current-copy.js && node test/site-basics.js` | ✅ |
| Signed levers pinned + register complete | `node test/levers.js` | ✅ |

**Ground rule #8 applies to all of it: a green `npm test` is not a green build.** The suite runs on
pg-mem. Before any push that touches SQL, run `pgquery` + `pgcheck` locally, and **after every push,
read CI** — a red build that nobody reads manufactures confidence, which is how seven commits once
landed on top of a broken one.

## 1.2 Phase-0 activation ⬜ *(no engineering — this is deploy config, and it is the whole gap)*

Read `/admin → Integrations` for live state and exact steps. Do not work from this table; work from
that screen.

- [ ] **Web push** — `node tools/vapid.js`, set `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` on **both**
      the API (serves the public key) and the worker (does the sending), redeploy.
      *Highest-ROI retention item we own. On iOS it works only from the installed PWA, which we ship.*
- [ ] **X one-click sign-in** — register an X app; set `X_CLIENT_ID`, `X_CLIENT_SECRET`, `PUBLIC_URL`;
      register the callback as `PUBLIC_URL + /v1/auth/x/callback`.
      *Without it we are asking X users to paste a bearer token. Nobody does that.*
- [ ] **Discord city wire** — create a **public community channel** webhook, set
      `CITY_WIRE_WEBHOOK_URL` on the API.
      ⚠ **Must be a different webhook from `INVARIANT_WEBHOOK_URL`.** Preflight hard-errors if they
      match — city drama on the ops-alarm channel is both a leak and an alarm nobody will read.
- [ ] **Confirm `INVARIANT_WEBHOOK_URL` reaches a human.** Preflight warns when unset; nothing can
      warn that the channel is muted. Post a test alert and watch someone receive it.

## 1.3 Ops readiness ⬜

- [ ] `npm run preflight` **on the box, with the real environment loaded.** Green means it will boot.
- [ ] `/health` returns 200 **and** `worker.stale` is false. The worker is a separate process and the
      sole source of every proactive alarm and every timed settlement — its silence is
      indistinguishable from a quiet night, which is exactly why the heartbeat exists.
- [ ] Backups: `npm run backup` completes and **verifies** (it restores the dump and counts rows — a
      schema-only dump passes a size check and holds nothing).
- [ ] The archiver watchdog reads `ok` on `/admin`, not `failing`/`off`. `archive_mode=off` means
      there is no WAL chain at all, which the first cut of that check reported as healthy.
- [ ] `autoDeployTrigger: checksPass` is set in `render.yaml` ✅ *(verified)* — a red CI cannot
      auto-ship.
- [ ] Decide and write down: who is on call, and what they do when the §10.4 alarm fires at 3am. The
      answer is "read `/admin → invariants`, find the check that is red, and page the developer" —
      but it needs to be written before it is needed.
- [ ] **Sweep the test debris out of the player population** (needs `MOD_KEY`). Every smoke run and
      deploy check that created a character left one behind, and nothing counting heads can tell them
      from players. `DISCOVERY.SEEN_DAYS` now hides anyone untouched for 30 days from the discovery
      and collision boards ✅ — so players never see them — but they still inflate every population
      figure the baseline is about to freeze, and the baseline cannot be redone later. Then the
      policy: a smoke run that creates a character deletes it, or names it sweepably.
- [ ] **Walk the funnel yourself, as a first player, on the real box.** The suite proves the code
      does what it says; this asks whether a stranger arriving cold has a good first ten minutes.
      Every defect it has found was invisible to green tests — the 2026-08-20 rehearsal found the
      "real players near you" board reading 10 of 12 dead accounts, with nothing broken and every row
      correctly listed. `LAUNCH-NIGHT.md` carries it as a T-minus step.

## 1.4 Content and copy ⬜

- [ ] `/wiki`, `/openapi.json`, and public copy agree with the tree ✅ *(verified by `node test/routes.js`, `node test/current-copy.js`, and `node test/site-basics.js`)*
- [ ] The five never-claim rules are on the wall for whoever writes public copy — including Discord
      replies, which is where an earnings claim actually happens.
- [ ] The landing page, `/arena`, `/play` and `/agents` all resolve and describe the current build ✅
- [ ] `SOCIAL_GAME_URL` / `PUBLIC_URL` point at the live host. *(The default fallback pointed at a
      dead domain until 2026-08-09; every brag/referral link derives from it.)*

## 1.5 The launch night itself ⬜

- [ ] **Pick a start night and recruit toward it.** Ten players arriving together find each other; ten
      arriving across ten days each find an empty city. This is the highest-leverage tactic in the
      plan and it costs nothing.
- [ ] Baseline written down **before** anyone arrives: `/admin` funnel, engagement, screen reach,
      coach census. Week two tells us nothing without week one.
- [ ] `INVITE_MODE` decided. On = a controlled cohort and a real Sybil bound; off = open doors. For a
      seeded first night, **on** is the better answer.
- [ ] Founder present and playing. In a game about families, running one is content.
- [ ] Read the coach census the next morning (`GET /v1/mod/coach`). A rung half the base is sitting on
      is the drop-off, and it names its own fix.

---

# DOOR 2 — the agent channel

- [x] **`npm publish` from `omerta-mcp/`.** ✅ DONE — `omerta-mcp@1.0.0` is live on the registry
      (verified 2026-08-11: `npx -y omerta-mcp` installs and connects), so the copy-paste config in
      `/play`, `AGENTS.md` and the MCP README is real. A **1.0.1 republish is queued** (README +
      tool-copy fixes; run the publish workflow).
- [x] `omerta-mcp` is publish-shaped ✅ — `files`, `repository`, `homepage`, `keywords`,
      `publishConfig.access: public`, `bin` + shebang all present.
- [x] `/play` — three-step no-code setup, vendor-neutral (MCP is an open protocol; ChatGPT, Cursor,
      Cline, Zed and the OpenAI Agents SDK all speak it) ✅
- [x] `/arena` + `GET /v1/arena` — public, keyless, wealth **banded** so a public indexed page can
      never be scanned for an agent's exact liquid ✅
- [x] `/openapi.json` — derived from the live route registry (so it cannot drift), `/v1/mod` excluded
      ✅
- [x] `robots.txt` welcomes every crawler and agent explicitly, pointing at `/llms.txt` ✅
- [ ] Write the technical post. One honest piece: how the API is shaped, why agents are first-class
      players, what the anti-Sybil walls are, and why agents are excluded from human status axes. Take
      it to Show HN and the MCP directories.
- [ ] Verify the published package end-to-end from a clean machine before posting anywhere.

---

# DOOR 3 — the chain

**Nothing below ships until the gates applicable to its exact release scope are green.**
`CHAIN-DEPLOY.md` §0 and the current security review policy govern review and activation;
`UNISWAP-ROUTING.md` governs routing. A fee-to-character-NFT activation is a separate scope from
genesis, liquidity, bonds, RWA delivery, THE BANK, and token withdrawals.

| Gate | State | Owner |
|---|---|---|
| **1 — `forge test` green** | Historical: ✅ **896/896 across 43 suites** under pinned forge v1.7.1 at head `b0a214ca` (2026-09-06). Rerun for the selected release. | agents |
| **2 — scoped agent-led review of contracts AND the signer** | Authorized and in progress for the character NFT workstream; retain the exact source/evidence package and unresolved findings. Broader rails require their own scope coverage. | agents |
| **3 — owner launch acceptance** | Historical: ✅ **CLEARED 2026-08-13** (founder statement — the then-current checklist). Record current release choices and readiness. | owner |
| **4 — Market V2 self-routed `OmertaSwapRouterV2` verification** | ⏳ **Canonical stack is Market V2 (`docs/ADR-MARKET-V2-CANONICAL.md`); mainnet deploy, Blockscout source verification, and `OmertaSwapRouterV2` smoke test pending** | core / ops |

### Gate 2 — the scoped security review

- **Freeze a current review package** using the three pinned method repositories in the policy.
  `CHAIN-AUDIT-PACKET-O1.md`, frozen at release head `b0a214ca`, and the earlier 2026-08-21
  `CHAIN-AUDIT-PACKET.md` remain historical context. They do not clear source changes. Record the
  reviewed files/dependencies, commit and working-tree hashes, compiler/artifacts, scope exclusions,
  executed proofs/tests/fuzzing/invariants, static-analysis triage, and findings/retests. Neither
  `StockTokenRegistryV2`, `SettlementGasPool`, nor the O1-only `AcquisitionVault` is authorized for
  production merely because its source and tests exist.
- **Review the changed property.** Until economy step 4, every prior review of
  this suite rested on "nothing mints". That is no longer true — bonds mint — and what replaced it is
  four walls (`dailyCapOMR`, `MAX_DISCOUNT_BPS`, `maxOmrPerEth`, the accretion oracle). A review based
  on the old claim assesses the wrong behavior.
- Also cover, when in scope: no oracle on THE BANK's borrow path and no `liquidate()` anywhere (the design's
  central claim, and the class that cost Inverse ~$21M twice); the hook's pool gate (without it anyone
  can emit fabricated revenue wearing a real tx hash); and the accrue-don't-forward rule in both the
  hook and the Alchemist.
- Retain the indexed audit reports as **point-in-time** context. Do not rewrite them or present their
  old test totals as evidence for current code; compare their assumptions with the selected release.
- Material changes reopen the affected review. Fix and retest critical/high findings before that
  scope is ready, and record every remaining finding, accepted residual risk, and unverified boundary.

### Gate 3 — owner launch acceptance

The checklist is kept **outside this repo** — see the founder. It is the review of every surface that
moves real value. The surfaces it covers are the ones this repo builds chain-dormant and never arms
on its own: treasury stock purchases, transferable TBA drops, the claim rail, NFT proceeds, the
play-pool redistribution, the free community distribution, provenance traits, the activator's leg,
and THE BANK's four (synthetic issuance, yield-bearing deposits, revenue distribution, custody).

**Historical: ✅ CLEARED 2026-08-13** — the founder states the launch review cleared the WHOLE checklist,
every surface above included. Recorded here as the founder's statement, which is what closes this
gate (the $OMR side had already been recorded cleared 2026-08-12 in `CHAIN-DEPLOY.md`; this widens
it to the full list). Retain this as the decision for that dated scope, and record the choices applicable
to the current release. **Gate 2 is separate: nothing here should be ARMED until its scoped security
review and executed evidence are complete.** Product acceptance does not substitute for that evidence.

### Gate 4 — Market V2 self-routed `OmertaSwapRouterV2` verification

Under `docs/ADR-MARKET-V2-CANONICAL.md`, **Market V2** is the sole canonical launch stack (superseding the dormant V1 chain `4663` deployment and legacy 9% sell-tax `OmertaHook`). Because `OmertaPoolManagerV2.unlock()` is `onlyOperator`, canonical ETH ↔ OMR swaps route directly through the audited, pinned **`OmertaSwapRouterV2`** (charging the canonical `400 bps` fee from `omerta-contracts/config/market-v2-params.json`: `127` dev / `51` RWA / `76` community / `96` POL + `50` native ETH staking, `<= 50 bps` bounded hook surcharge, plus `30 bps` LP fee) rather than third-party Universal Router allowlisting. Before opening public trading: deploy Market V2 with `DeployMarketV2.s.sol` (enforcing distinct `guardian`, `keeper`, and `governanceSafe` identities), verify 100% of canonical sources on Blockscout, verify EIP-7702 withdrawal and OMR → ETH sell-exit continuity, and confirm live read-only `/v1/defi` parity.

### If gate 2 also goes green — the sequence

`omerta-launch-sequence-design.md` is the plan; `CHAIN-DEPLOY.md` §2 is the exact call order.

- **G-0 pre-flight** — every item there is a gate. Note the snapshot rule: it must be a **historical
  block predating every committed document that names the target communities**, because those targets
  are already enumerated in this repo, so snapshot-before-announce alone no longer closes the farm.
- **G-1 the genesis window (1–3 days)** — bonding at the genesis price on a `GenesisOracle`, throttled
  per day by THE DAILY OFFERING (live). The 120h bond vest outlasts the longest window, so **nobody
  can dump the genesis at the bell, by construction.**
- **G-2 the pool & canonical Market V2 deployment** — run `DeployMarketV2.s.sol` (and generate the pinned manifest via `tools/market-v2-deployment-plan.js`) with distinct `guardian`, `keeper`, and `governanceSafe` addresses: deploy `OmertaRestrictedOMRV2` (fixed 100M OMR supply, no post-genesis minting), `OmertaPoolManagerV2` (immutable `400 bps` trade fee), `OmertaHookV2` (ownerless, bounded `0–50 bps` sell surcharge), `OmertaSwapRouterV2` (self-routed canonical swaps with EIP-7702 sell-exit continuity), `OmertaMarketStateV2`, `OmertaStabilityControllerV2`, `OmertaInventoryBondV2`, `OmertaEthRewardsV2`, and `OmertaEthStakingV2`. Seed the canonical pool, verify runtime/owner bindings, call `OmertaRestrictedOMRV2.sealPolicy()`, warm `OmertaMarketStateV2` epoch TWAP observations, and verify live `/v1/defi` parity before public trading opens. Gate 4 must already be green before the pool is announced.
- **G-3 the community drop** — snapshot-before-announce, published merkle roots, claims-never-pushes,
  90–180 day window, unclaimed reverts to the Safe.

### Deploy items that fail *silently* — the ones to double-check

Three configuration steps produce a deployment that looks healthy and is not:

1. **Enforce distinct `guardian`, `keeper`, and `governanceSafe` roles and seal `OmertaRestrictedOMRV2.sealPolicy()` last.**
   Once `sealPolicy()` executes, the operator/recipient allowlist policy is permanent; confirm every
   Market V2 operator (`OmertaPoolManagerV2`, `OmertaSwapRouterV2`, `OmertaEthStakingV2`,
   `OmertaStabilityControllerV2`, `OmertaInventoryBondV2`, `OmertaGameCustodyV2`) and the full
   100,000,000 OMR genesis allocation before sealing.
2. **Verify `omerta-contracts/config/market-v2-params.json` and pinned manifest SHA-256 hashes.**
   `OmertaPoolManagerV2` enforces an immutable `400 bps` fee (`127` dev / `51` RWA / `76` community /
   `96` POL + `50` ETH staking) and `OmertaHookV2` caps surcharges at `50 bps`; verify runtime code
   hashes in `MARKET_V2_MANIFEST_PATH` / `ETH_REWARDS_MANIFEST_PATH` before enabling keeper automation.
3. **Verify `OmertaInventoryBondV2` inventory funding and `OmertaEthRewardsV2` health lease.**
   `OmertaInventoryBondV2` distributes only pre-funded inventory (never mints), and `OmertaEthRewardsV2`
   OMR → ETH conversion halts fail-closed when `healthValidUntil` expires (`ethrewardsworker` warns at
   48h and alerts critically at 24h). Keep `OmertaMarketStateV2.refresh()` / keeper automation running
   so TWAP snapshots and native ETH epoch finalizations never go stale.

---

## THE KILL SWITCHES — know these before you need them

| Situation | Switch |
|---|---|
| Inventory bond issuance needs to stop | `OmertaInventoryBondV2.setPaused(true)` — halts new bond purchases (`OmertaRestrictedOMRV2` has a fixed 100M supply and cannot mint) |
| Automated POL / stability actions need to pause | `OmertaStabilityControllerV2.setPaused(true)` — halts automated tranche deployments/rebalances while keeping canonical swaps live (**`OmertaHookV2` has no owner and no swap pause, deliberately:** swaps and OMR → ETH exits remain open) |
| ETH rewards conversion or new OMR staking needs to pause | `OmertaEthRewardsV2.pause()` and `OmertaEthStakingV2.setPaused(true)` — halts new conversions/stakes while preserving mature withdrawals and earned ETH claims |
| Game custody or commitment vault deposits need to pause | `OmertaGameCustodyV2.pause()` / `OmertaCommitmentVaultV2.setPaused(true)` — halts new deposits while keeping withdrawal paths intact |
| A player token is compromised | `POST /v1/mod/revoke` (lighter than a ban) or `POST /v1/auth/logout-all` |
| The game itself | `INVITE_MODE=on` closes the doors without touching anyone already inside |

---

## WHAT WE ARE DELIBERATELY NOT DOING AT LAUNCH

Written down so it is a decision on the record rather than something that quietly creeps back in.

- **No paid acquisition.** Cold paid traffic into a deep game with a cold start converts terribly, and
  we would be paying to learn what Phase 1 teaches free.
- **No promised chain date.** Publish timing only after the scoped evidence and applicable operational gates are ready.
- **No earnings, yield, or price messaging.** In any channel, including replies.
- **No leading with crypto.** Segment C is last, by design, and its acquisition motion is the
  community drop rather than a campaign.
- **No new systems until the census says the base is not stuck.** The honest failure mode of a project
  this deep is shipping feature 40 while nobody has found feature 3.

---

## THE ONE-PAGE VERSION

**Ready now:** the game. Every engineering gate is green and verified.

**Blocking Door 1:** four deploy-config items and a launch night. No engineering.

**Blocking Door 2:** nothing — the package is live; populate Door 1 and post.

**Door 3 readiness:** complete the agent-led review package and operational checklist for the exact
release being opened. Keep unreviewed rails dormant; they do not hold the off-chain game.

**The real risk is not any of the above.** It is launching into a city where nobody meets anybody.
Recruit in cohorts, read the coach census, and watch co-presence rather than headcount.
