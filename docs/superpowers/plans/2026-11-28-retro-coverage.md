# Retro UI coverage ledger

These targets are existing native tabs or published route candidates, not new permissions. A tab smoke proves navigation only. For each family, verify its actual controls, named states, responsive layout and backend effects separately before approving production. Public/legal routes also need verified availability. This ledger pairs the delivered work with concrete remaining acceptance targets.

## Master Redesign Status Ledger (2026-12-02)

Status values: `verified` | `needs implementation` | `needs interaction testing` | `deliberately retained` | `retired`

### 1. Shared Shell, Entry, Identity & Onboarding
| Surface | Route / Selector | Status | Notes & Gap Summary |
| --- | --- | --- | --- |
| Signed-out landing (retro) | `/?ui=retro` `#screen-auth` | verified | Retro hero/ticker + `.public-sale-banner strong` contrast styled; verified 390px/1440px & classic toggle (`test/retro-public-boot-browser.js`) |
| Character creation intake | `#screen-create` | verified | Styled dark-steel/brass intake card + error/referral inputs; verified guest->create flow (`test/retro-first-week-browser.js`, `batch3-pg-verify.mjs`) |
| Connection down / recovery | `#screen-down` | verified | Styled retro signal-lost recovery card and retry controls in `public/retro-console.css` |
| Shared shell & navigation | `#top`, `#vitals`, `#city-sidebar`, `#bnav`, `#retro-city-directory`, `#game-menu` | verified | Classic↔Retro switcher (`#retro-switch-classic`), URL hash/query sync, SW network-first, shared nav/menu chrome verified (`test/retro-console-browser.js`) |
| Shared dialogs & modals | `#welcome`, `#deathmodal`, `#walletpick`, `#jumpmodal`, `#confirmmodal`, `#sheetmodal`, `#helpmodal` | verified | Unified steel bezel, focus ring & button hierarchy in `public/retro-console.css`; verified across browser suites |
| Shared inner controls | `.card`, `.sect`, `.act`, `input`, `select`, `textarea`, `table`, `.chip`, `.bar` | verified | Standardized beveled steel/brass/phosphor chrome globally across `#tabbodies` |
| Start Here / First Week | `#tab-start` | verified | Dossier strip, `details.sect` summary spacing, Today/Payroll/Bulletin & Path cards styled; verified full first-job→claim & Path selection on PG 18 (`test/retro-first-week-browser.js`, `batch3-pg-verify.mjs`) |
| Signal Lock & task puzzles | `.crime-minigame`, `ux-task-puzzles.js` | verified | Signal Lock & Task Puzzle dialogs styled in `public/retro-console.css`; verified keyboard/touch, 3-alarm fail, and mechanics (`test/crime-minigame-browser.js`, `test/task-puzzles-browser.js`) |
| Player Record | `#tab-profile` | verified | Styled dossier header, vitals meters, bio editor, referral card, account links & portrait custody; verified 390px/1440px (`test/retro-player-record-browser.js`) |
| Progress Console & Path | `#tab-life` | verified | Styled progress console, skill tree, trades, bloodline & Path status; verified 390px/1440px (`test/retro-progress-browser.js`) |

### 2. Priority Gaps: Big Scores/Coordination, Law/Pen, Wire/Discover & Venues
| Surface | Route / Selector | Status | Notes & Gap Summary |
| --- | --- | --- | --- |
| Big Scores & Convoys | `#tab-scores` | verified | Styled Solo Score, Crew Heists, Convoys, Rig & Ambush; verified 390px/1440px + PG 18 (`test/retro-scores-browser.js` + `batch2-pg-verify.mjs`) |
| The Law (Case Docket) | `#tab-law` | verified | Styled Rap Sheet, Indictment courtroom (`UNDER INDICTMENT` / plea), Escapes & Informant's Door; verified 390px/1440px + PG 18 (`test/retro-docket-browser.js`) |
| The Pen (Custody / Yard) | `#tab-pen` | verified | Styled Custody/Yard, Commissary, Escapes + immediate t=0 `syncCountdowns()` hydration; verified 390px/1440px + PG 18 (`test/retro-docket-browser.js`) |
| Wire Room (Intelligence) | `#tab-wire` | verified | Styled Squeeze alerts, Premium Feed, Watches, Taps, Informants, Disinfo, Dossier, Dirty Laundry; verified live wiretap + reload 390px/1440px (`test/retro-switchboard-browser.js`) |
| Player Switchboard | `#tab-discover` | verified | Styled LFG, Vouches, Mentor offers, Filter, Recruiting Crews & Peers; verified 390px/1440px (`test/retro-switchboard-browser.js`) |
| The Speakeasy | `#tab-speakeasy` | verified | Styled Nightlife office, own house, bottles/table & districts; verified 390px/1440px + PG 18 (`test/retro-nightlife-browser.js`) |
| The Boxing Ring | `#tab-boxing` | verified | Styled Fight Office, Champion, NPC tiers, Stable & Circuit; verified 390px/1440px + PG 18 (`test/retro-venue-roster-browser.js`) |
| The Stable | `#tab-stable` | verified | Styled Stable Office, Racers, Buy/Breed & Stakes; verified 390px/1440px + PG 18 (`test/retro-venue-roster-browser.js`) |
| Street Races | `#tab-races` | verified | Styled Pit Console, Circuit PvE, NOS arming, Garage tuning, Strip PvP & GP; verified 390px/1440px + PG 18 (`test/retro-pit-den-browser.js`) |
| The Gambling Den | `#tab-den` | verified | Styled all 11 `.card.felt` tables + Hold'em/Futurity input widths; verified Blackjack pasteboards + stand 390px/1440px + PG 18 (`test/retro-pit-den-browser.js`) |

### 3. City, Territory, Social & Operations
| Surface | Route / Selector | Status | Notes & Gap Summary |
| --- | --- | --- | --- |
| District Atlas | `#tab-map` | verified | 6-district schematic + territory cards styled; travel & territory states verified 390px/1440px + PG 18 (`test/retro-console-browser.js`, `batch4-pg-verify.mjs`) |
| City Walk / Avatar Map | `city-scene.*`, `city-world-layout.js`, `Walk the city` | retired | Permanently excluded from retro UI; asserted absent in `test/retro-console-browser.js` |
| Street Deeds & Case File | `#tab-deeds` | verified | Docket, district picker, property case file & claim CTA styled; 4-step case, travel & distinct claim verified 390px/1440px + PG 18 (`test/retro-console-browser.js`, `batch4-pg-verify.mjs`) |
| Streets & Bank Counter | `#tab-streets` | verified | Job cards, Bank Counter, Daily Work, Training, Freight & Full Book styled; verified 390px/1440px (`test/retro-bank-browser.js`, `test/retro-console-browser.js`) |
| Protection Board (Rivals) | `#tab-pvp` | verified | Threats, Safehouse, Contracts, Search & Target cards styled; verified 390px/1440px + PG 18 (`test/retro-protection-browser.js`, `batch4-pg-verify.mjs`) |
| Crew Dispatch | `#tab-crew` | verified | Styled Crew Dispatch, Invites, Roster, Crew Room, Weekly Job & role boundaries; verified 390px/1440px + PG 18 (`test/retro-crew-browser.js`, `batch5-pg-verify.mjs`) |
| Family Switchboard | `#tab-family` | verified | Styled Switchboard + 9 drawers (Roster, Posts, Turf, Diplomacy, Strongholds, Commission, Foundation, Charter, Regalia) & Boss vs Soldier role boundaries; verified 390px/1440px + PG 18 (`test/retro-social-roles-browser.js`, `batch5-pg-verify.mjs`) |
| Fieldwork Journal | `#tab-fieldwork` | verified | Journal styled; Clue/Inventory/Crafting/Crew Ops & post-refresh keyboard focus verified 390px/1440px (`test/retro-field-journal-browser.js`) |
| Content Desk | `#tab-desk` | verified | Desk styled; Cases/Workshop/Exchange/Archive & retry recovery verified 390px/1440px (`test/retro-content-desk-browser.js`) |
| City Wire | `#tab-city` | verified | City Wire, shipment, commissions, district prices, forecast & crew raids styled; verified 390px/1440px (`test/retro-city-wire-browser.js`) |
| World Command Center | `#tab-world` | verified | Command Center styled; allowlisted/blocked actions & retry recovery verified 390px/1440px (`test/retro-command-center-browser.js`) |

### 4. Economy, Assets, Harbor, Garage & Capital
| Surface | Route / Selector | Status | Notes & Gap Summary |
| --- | --- | --- | --- |
| Garage & Armory | `#tab-garage` | verified | Styled Native Garage bays, classic cars, salvage, gear assignment & recovery; verified 10 test groups 390px/1440px (`test/nativegarage-browser.js`) |
| Black Market Exchange | `#tab-market` | verified | Styled live market filters, goods/gun cards, auctions, buy orders, sell post & `[data-gbuy]` CTAs; verified 390px/1440px + PG 18 buy/cancel (`test/retro-market-browser.js`, `batch6-pg-verify.mjs`) |
| Credit Ledger (Loans) | `#tab-loans` | verified | Styled active debt, owed book, listed offers, House marker, warnings & paper market; verified 390px/1440px (`test/retro-loans-browser.js`) |
| Kitchen Control | `#tab-kitchen` | verified | Styled Lab, Makings, Burner, Crew, Cooling & Sales panels; verified 390px/1440px (`test/retro-kitchen-browser.js`) |
| Business Control Desk | `#tab-business` | verified | Styled 6-stage control desk, balance tiles, consent & cash ledger; verified 390px/1440px (`test/retro-business-browser.js`) |
| Empire Front Office | `#tab-empire` | verified | Styled fronts, till/upkeep telemetry, catalog & assets; verified 390px/1440px (`test/retro-empire-browser.js`) |
| Harbor Control (Port) | `#tab-port` | verified | Styled fleet bays, sea lanes, boatyard, warehouse & `[data-collect]` CTAs; verified 390px/1440px + PG 18 restart idempotent replay (`test/retro-port-browser.js`, `batch6-pg-verify.mjs`) |
| Estate Register | `#tab-estate` | verified | Styled property tier, past spend, household, wings & estate auction; verified 390px/1440px (`test/retro-estate-browser.js`) |
| Capital Desk (Portfolio) | `#tab-portfolio` | verified | Styled Capital Desk overview, Wallet link status, Character NFT, Deeds, dormant Extraction & inactive ETH Staking panels clearly separated from in-game claims; verified 390px/1440px (`test/retro-capital-browser.js`) |
| Store Counter | `#tab-store` | verified | Styled entitlements, Store Shelf & in-game vs ETH checkout demarcation; verified 390px/1440px (`test/retro-store-tools-browser.js`) |
| Tools Console | `#tab-deck` | verified | Styled masthead, route selector, monospace JSON body/output wells; verified 390px/1440px (`test/retro-store-tools-browser.js`) |

### 5. Public, Legal, Share & Retained Operator Surfaces
| Surface | Route / Selector | Status | Notes & Gap Summary |
| --- | --- | --- | --- |
| Public Agent Setup | `/play` | verified | Retro Signal Room styled; verified 390px/1440px JS=true/false (`test/retro-public-agent-setup-browser.js`) |
| Public Arena | `/arena` | verified | Retro wire board styled; verified 390px/1440px + JS=false parity (`test/retro-public-arena-browser.js`) |
| Public Beginner Guide | `/guides/getting-started` | verified | Retro intake terminal styled with `How to play OMERTÀ / First night in Omertà`; verified 390px/1440px + `site-basics.js` (`test/retro-public-first-night-browser.js`) |
| Public Codex | `/wiki` | verified | Complete 57-chapter retro Codex + search & anchors verified 390px/1440px (`test/retro-public-codex-browser.js`) |
| Public Sale & Deed Guide | `/sale` | verified | Full page (`/sale` hero, auction panel, progress bar, steps, district preview, Deed guide box, FAQ) unified in dark-steel/phosphor/brass; verified 390px/1440px (`test/retro-public-deed-browser.js`, `test/retro-public-parity-browser.js`) |
| Public Path Terminal | `/path`, `/path/:id` | verified | Retro Path palette + keyboard & server scorer verified 390px/1440px (`test/retro-public-path-browser.js`) |
| Public Capital Desk | `/defi` | verified | Status-first dark-steel reserves & dormant contract board verified 390px/1440px (`test/retro-public-defi-browser.js`) |
| Public Fee Sandbox | `/fee-flows` | verified | Interactive allocation sandbox & export verified 390px/1440px JS=true/false (`test/retro-public-fees-browser.js`) |
| Public Profile & Beef | `/u/:name`, `/beef/:a/:b` | verified | Upgraded `src/cards.js` share pages to retro steel/phosphor/brass with OG tags & CTA preserved; verified 390px/1440px (`test/retro-social-roles-browser.js`) |
| Public Deed Legend | `/deed/:tokenId` | verified | Upgraded `deedPage()` in `src/deeds.js` (missing & populated tokens) to dark-steel/phosphor/brass case file; verified `test/nft-art.js` & 390px/1440px (`test/retro-public-parity-browser.js`) |
| Legal & Trust Pages | `/terms`, `/privacy`, `/dmca`, `/resources` | verified | Upgraded `legalPage()` in `src/legal.js` to framed dark-steel/brass console typography; verified `test/legal-security.js` & 390px/1440px (`test/retro-public-parity-browser.js`) |
| Error & Invite Gate | `/404`, `/invite` (`public/invite.html`) | verified | Upgraded `public/404.html` and legacy launch `public/invite.html` to dark-steel/phosphor/brass while leaving invite logic/retirement untouched; verified 390px/1440px (`test/retro-public-parity-browser.js`) |
| Consigliere Portal | `/consigliere` | verified | Upgraded `public/consigliere.html` AI advisor portal to dark-steel/phosphor/brass terminal preserving `consigliere.js` hooks; verified 390px/1440px (`test/retro-public-parity-browser.js`) |
| Classic UI Fallback | `/?ui=classic`, default `/` | deliberately retained | Required Classic fallback & rollback parity surface; kept functional & parity checked in `test/retro-public-parity-browser.js` and `test/retro-console-browser.js` |
| Operator Admin Console | `/admin` | deliberately retained | `MOD_KEY`-gated internal operator dashboard; not player-facing; parity checked (`200` + `noindex`) in `test/retro-public-parity-browser.js` |
| Genesis Deploy Signer | `/genesis-deploy` | deliberately retained | Operator-only contract deploy signer; dormant in production; parity checked (`200`, dormant) in `test/retro-public-parity-browser.js` |

| Surface family | Native tabs / public route candidates | Outcome and state to verify |
| --- | --- | --- |
| Start & identity | start profile /play | Guest/account identity preserved; sealed portrait explained separately from Character NFT and auction eligibility |
| Onboarding & progression | start streets life /getting-started | Unaided discovery, result, win and reward claim measured separately; cooldown and unlock reasons |
| Player sheet | profile life | Stale, depleted, next refill, account mismatch, pending updates |
| City & travel | map city world | Schematic territory map and button travel only; origin/destination, fare and lock reason; offline/stale snapshot |
| Suburbs & City Home | map deeds estate | Property inspection and verified ownership through the existing cards; no walking avatar, no automatic claim from visiting |
| Street jobs | streets | Cost before commit; study text accessible, conceal on entry; cancellation/pending/failure/cooldown explicitly distinct |
| Fieldwork | desk fieldwork | Clue discovery ≠ qualification; errors retain notes; show unspoiled clue states and a non-color reading order |
| Quests & story | fieldwork desk start | Prerequisites and reward state; branches protected; draft/review/publish permission distinct |
| Cars & racing | garage races | Ownership, condition and irreversible salvage receipt; distinguish native pilot from live; no lost-wallet guesswork |
| Gear & packing | garage fieldwork | Owned vs bound vs reserved vs consumed; exact amount and provenance; inventory limit and retry |
| Crafting & Kitchen | kitchen fieldwork | Atomic consumptions and costs; sample pilot chain is not general availability; show blocked reasons |
| Ports & logistics | port | Staged vs loaded vs underway vs delivered; handle partials, recovery, and replay without double debit |
| Skill contests & PvP | pvp boxing law | Challenge is not acceptance; timer and stakes visible; avoid irreversible default action |
| The Den & social play | den speakeasy stable races | Clear rules, costs, odds where applicable, and eligibility; no simulated UI can place a real wager |
| Law & recovery | law pen | Explain why blocked, duration if known, irreversible outcomes and safe recovery; private records redacted |
| Dynasty & estate | profile estate | Show what survives, who controls succession, re-entry and irrevocable loss; custody source precise |
| Family & crew | family crew | Pending membership and role authority; free-credit eligibility ≠ personalized portrait; sane phone PNG path |
| Coordination & operations | scores crew fieldwork | Authority, missed clocks, missing participants, reservation vs execution, outcome/receipt |
| Contacts & social | wire discover family | Explicit audience; mute/block/report; timezone/chronology and read state |
| Territory & rackets | map family world | Identify controller, contest status and expiry; do not equate preview map with live control |
| Businesses | business empire | Booked vs paid; obligation and authority; no auto-settlement implied |
| Bank & loans | loans streets portfolio | Available vs pending vs reserved; fee/rate basis; failed/returned/reconciled receipts |
| Goods & services | market store desk | Expiration, fill/refund, inventory and settlement; no exchange balances presented as bank cash |
| Street Deeds | deeds map | Eligibility not mint; paid and partnership are separate; equip/loss/release and pending chain rails explicit |
| Character collectible | portfolio profile | Same confirmed wallet at bid time; stale voucher/reconciliation states; no export of generic image as personal |
| Chain & wallet | portfolio deeds garage | Correct chain/wallet; waiting/rejected/dropped/replaced/confirmed; no auto-repeat; no claims while inactive |
| OMR & Genesis | portfolio /sale | State by phase and chain finality; eligible ≠ allocated; distinguish in-game and onchain amounts |
| Stock Token delivery | deeds portfolio /defi | Stock-price exposure not direct shares; allocated vs delivered; holds, quarantine and successor control when applicable |
| ETH staking & yield | portfolio /defi | Pending vs claimable vs paid, deployment/funding/availability explicit; no APY or guaranteed rewards implied |
| Liquidity & backing | market business /defi | Distinguish observable chain state from experimental/test/pending routes; no activation from a mockup |
| Governance & city goals | family city world | Proposal vs vote vs execution, voting power, time remaining and exact change; show public/private audience |
| Activity & growth | discover profile /arena | Human/agent and verified counts separate; activity window, empty and stale states; notification choices |
| Agent & spectator surfaces | deck /play /arena | Stable machine errors and receipts unchanged; roles, rate-limit and auth requirements explicit |
| Settlement & failure | start portfolio deeds | Loading, no result, interruption, stale, rollback and failed settlement; stable redaction; retain intent |
| Public, legal & trust | / /wiki /sale /getting-started /terms /privacy /dmca | No artificial activity or active financial labels; signed-out, keyboard and static reading parity |
| Settings & operator tools | deck profile /admin | No secrets in public screens; safe defaults and audit trails; user confirms consequential operations |

## Verified Family Switchboard slice

The optional retro layout opens the existing Family roster, posts, turf, diplomacy, stronghold, Commission, foundation, charter and regalia drawers. Keyboard activation moves focus to the drawer summary; the original open state persists across reloads. A local Chromium test verified the empty recruitment screen, seeded one family in the disposable database, joined through the normal player UI and verified the resulting soldier role and roster after reload. A soldier cannot see the declare-war control. Founding, leadership actions, pending invitations, crew operations and the personalized portrait path are not qualified by this test.

## Verified District Atlas slice

The retro district map is a clickable schematic, not a travel command. All eight displayed connections were compared against the current six districts' actual server-provided borders in the browser. Keyboard selection focuses the matching territory card; its named link leads into existing Deed discovery, where selecting a real building opens its detail. Playable character movement and physical crossings are retired and excluded. Travel is via existing buttons; stale/offline action acceptance remains unqualified.

The local browser now also verifies a full investigation for Docks house docks-0001. At level 24 the file is readable with neither investigate nor claim controls, and inspection spends no energy or progress. At level 25 the four actions follow server-issued objectives, spend the server-quoted energy, and keep the same building file through Foundry, Canal Row and return-to-Docks travel. Each confirmed trip changes server location and deducts exactly its response fare. Completing the case does not claim the house; a separate submitted in-game claim does. This covers button-based travel, not physical suburb crossings, explicit denied/pending crossings, restart recovery, NFT minting, or production.

## Installed browser compatibility

A separate Chromium browser context with a controlling service worker, old cached retro script/style URLs and a restored guest session loaded current content-tagged assets and opened Docks through the Atlas at 390 px. Switching the same browser back to classic removed the retro directory and theme while the original cache entries remained. This is a local UI fallback rehearsal, not a Render rollback; rerun against the final candidate, without adding a playable character map.

The retro Deed view now has a labeled case-file region, a native progress meter, an evidence strip, and explicit read-only, travel, blocked, earned and claimed states. It reflects existing discovery responses, never adds eligibility, and does not expose future evidence or intermingle paid and partnership allocation UI. Chromium asserted read-only and zero progress at level 24, all four progress updates, and claim-earned before the distinct in-game claim.

## Verified Street Wire slice

The retro Streets screen now includes a Street Wire desk with live Nerve and Heat from the current player state. Quick controls go to the original job cards and open the native Daily Work, Training and Freight drawers; none of the desk controls submits an action. Job cards retain the server-provided cost, baseline win range, heat/jail tradeoffs, disabled states, and all three approach controls. Local Chromium re-exercised opening a job (no charge), backing out (no charge, focus restored), playing the native lock by keyboard/touch, server receipt and failure. The test also checks the desk is absent from classic mode. Daily claim, training, freight, and seeding-free first-time discovery remain separate acceptance cases.

## Verified First Week dossier slice

Start Here presents the existing server-backed Make Your Bones checklist as a case file. Only the next active First Job card gets the three-step strip and one direct Street Jobs CTA; later ready tasks still come from the server. In fresh isolated Chromium profiles at 390 px and 1440 px, the visible guest flow created a new character (no seeded authentication or player stats), showed the checklist without requiring a tour, routed through the real job and lock input, and recorded one result per player. Winning paths required a separate native onboarding claim and displayed 1 complete on reload. Desktop's winning roll was controlled in the fixture; no user-study or real retention conclusion. Wallet linking, further first-week milestones, and production are not qualified by this slice.

## Verified Player Record slice

The signed-in profile now starts with actual Health/Energy/Nerve meters, wallet link status only, a profile editor jump, and an Estate shortcut. The 390px and 1440px browser runs compare numbers and caps to canonical rules/player data, read a sealed portrait, exercise the real bio save and reload, verify a local lockup condition, and open the Estate without wallet, mint, or estate mutations. Revealed portraits, linked-wallet verification, publishing/recruitment, and succession are separate scope.

## Verified Streets Bank Counter slice

The retro Streets board exposes pocket cash, total banked, the cleared portion, and lootable cash in transit with the original amount, deposit, and withdraw controls. Transit is still withdrawable under existing bank rules. Chromium at 390 and 1440 px exercised the zero-write keyboard shortcut, native deposit/withdraw/refusal receipts, canonical amounts, refresh/reload, and clearing after a controlled local clock change. Bank focus clears the mobile job tray from the viewport without changing its controls. No PostgreSQL, real funds, wallet, Loans, or production proof.

## Verified Loans Credit Ledger slice

The Loans screen splits active player debt from money owed to the player and shows listed offers separately. The House window, Paper Market, warnings, and native credit actions remain distinct. The 390 and 1440 px Chromium tests seeded a real server-side offer, accepted it in the native borrower UI, confirmed the same $6,000 obligation on both sides, repaid through the native control, verified no duplicate writes and reopened after reload with no debt. Keyboard shortcuts do not submit actions. Classic loan controls remain available. Offer creation through the browser, collateral, delinquency, collection, house markers, and paper purchases were not qualified here.

## Verified Black Market Exchange slice

The retro Black Market shows location and live matching counts with thumb-sized native filters and read-only links to the relevant boards. Prices, district gates, inventory, fees, and receipts stay with existing game logic. At 390 and 1440 px, Chromium verified filter-sensitive results, fractional quantity refusal, the exact $1,000 quote and debit for two goods, single purchase receipt, delivered cargo, seller net proceeds, and seller cancellation returning six unfilled units. Classic retains the original board. Native listing creation, auctions, buy-order fulfillment, expiry settlement, and external market rails were not qualified.

## Verified Estate Register slice

The register displays the account property tier, past spend, next tier cost, and household wages in in-game OMR. Named keyboard jumps do not act. At 390 and 1440 px Chromium verified no estate initially, the native purchase of a Safe House for exactly 240 in-game OMR once, the updated tier/price, household navigation, persistence after reload, and intact classic controls. Succession, wages, staffing, auction settlement, and chain ownership were not qualified.

## Verified Business Control Desk styling

The retro skin restyles the native six-stage desk, balance tiles, section controls, and cash ledger. The underlying component, consent, recovery, and mutation handlers are unchanged. With the existing disposable in-memory business fixture, Chromium at 390 and 1440 px verified the native scoped cash ledger, keyboard focus, a single $1,000 purchase of the exact junker, the updated cash balance and garage custody, and unchanged classic controls. This run did not repeat the complete supply-to-reinvestment loop or verify paid production functions.

## Verified Empire Front Office slice

The retro Empire separates money still in front tills, upkeep owed, and the posted hourly rate. It retains all native gate states and monetary controls, and places read-only keyboard jumps ahead of the boards. Chromium at 390 and 1440 px matched the amounts to real server responses, submitted one native collection against a disposable owned laundromat, confirmed higher pocket cash and a cleared till after reload, and retained classic behavior. Front acquisitions via browser, upheaval, raids, safehouse refusal, recurring recovery, and production are separate cases.

## Verified Harbor Control slice

The redesigned Port shows current dock access and canonical fleet counts for docked, at sea, and returned to collect. Navigation to fleet, lanes, yard and warehouse is read-only. Chromium at 390 and 1440 px used a disposable cutter on a clean, instant-arrival fixture: native launch debit, one native collect, confirmed payout and docked return, and disabled run after reloading away from the docks. Classic remains available. Timed transitions, interception, rendezvous, warehouse sale, PostgreSQL recovery, and production are separate checks.

## Verified Crew Dispatch slice

The retro Crew board shows membership, its capacity, invitations sent to you, and the weekly job status. Keyboard shortcuts jump to native invites, roster and crew room without submitting. Chromium at 390 and 1440 px used a real invitation between two disposable accounts, joined through existing controls, confirmed member rather than leader permissions, sent one local message visible to the other crew account, and confirmed persistence after reload and intact classic. Recruiting, leadership transfer, crew objectives and operations were not separately qualified.

## Verified Capital Desk account-status slice

Retro Portfolio displays in-game OMR beside, but distinct from, wallet link and recorded Character NFT state. Deed, character, extraction and ETH labels are status links, not promises of activation. Local Chromium 390 and 1440 verified the known game balance, unlinked/unminted account, displayed server reason for unavailable ETH staking, no stake, approval, claim, mint or extraction button in the observed fixture, normal keyboard navigation to Deeds, zero HTTP POSTs and no provider calls, and intact classic mode. Linked-wallet and funded chain states are not qualified.

## Verified Score Operations slice

The Big Scores surface shows native solo cooldown, current crew heist readiness, and convoy state separately. Keyboard jumps perform no action. Chromium at 390 and 1440 px used the native controls to plan a disposable two-person job, checked the exact stake and disabled execute while a seat was empty, confirmed the second participant through the public fixture API, then executed once and matched the server share to the pocket credit. Success was pinned only for the local fixture. Convoy lifecycle, solo payout, failures, expired plans, and restart recovery remain separate.

## Verified Case Docket and Pen Intake slice

The retro Law screen shows the server stage, exposure/indictment threshold, and counsel status; Pen shows custody and the native sentence clock separate from release and work options. Chromium at 390 and 1440 px verified an exact native retainer debit, outside custody with no work action, an inside fixture with read-only yard navigation, and one paid yard shift that reduced the sentence and updated the clock. Classic entry remains intact. Indictment disposition, commissary, release, safehouse, trial and escape are separate checks.

## Verified Player Switchboard and Wire Room slice

Discover separates the player's crew signal from the board's looking-player and recruiting-crew counts, with a labeled district filter and compact keyboard navigation. The Wire Room shows the current outgoing tap capacity, incoming taps, and pressure notices; existing urgent notices stay above the summary. Chromium at 390 and 1440 px verified a read-only district filter and focus restoration, crew signal on/off via the native endpoint and persistence across reload, and one free native trace on clear lines with no OMR change. Classic retains its original controls. Mentor acceptance, vouches, paid taps and recurring subscriptions were not qualified.

## Verified Fight Office and Stable Office slice

The offices surface the native roster capacity, counts not injured, and the signing gate. Native forms keep their original fee and outcome; keyboard jumps do not submit. Chromium at 390 and 1440 px verified the locked fighter recruit control on a fresh account, exact in-game cash debits for one recruited boxer and one purchased greyhound on an eligible local account, one training session and stat improvement each, and both rosters after reload. Classic controls remain unchanged. PvP, wagering, scheduled bouts, circuit starts, races and breeding were not qualified.

## Verified Nightlife Office slice

The Speakeasy shows local district and room status, ownership intake or the uncollected bar take. In retro, the existing opening action stays disabled when either the published level requirement or server-supplied Made status is not met. Chromium 390 and 1440 px tested both eligibility states, one native opening costing exactly the server's published in-game price, persistent room ownership, and a bar collection with the returned gross/upkeep/net accounting and confirmed pocket credit. Classic controls remain unchanged. A fixture advanced the accrual timestamp; raids, patronage, ownership transfer, wagering and paid rails were not tested.

## Verified Pit Console and Den directory slice

Street Races now puts garage count, circuit cooldown and driver wins above the native activity. Browser tests at 390 and 1440 px verified the disabled early circuit, one tune with exact in-game debit and persisted power increase, and one native circuit run with fee, purse and cooldown reconciled to the server. The Den presents the actual Street Craps minimum/maximum, provides labeled inputs, and brings the three main rules sections into keyboard focus. Browser tests matched the public fairness seal preview and verified opening the section controls submits no requests or wagers and moves no cash. Classic remains available. Grand Prix, PvP, pink slips and Den wagers/settlements were not tested.

## Verified Kitchen Control slice

The workspace presents lab tier, batch state, wages due and Heat distinctly. Read-only jumps land at the existing lab, batch and crew controls. The two verified retro decisions refresh the visible board on the same screen after a successful native receipt. Chromium at 390 and 1440 px verified keyboard navigation, a first lab purchase and hire through the existing endpoints, exact game-cash debits and retained ownership and headcount after reload. Classic remains unchanged. Batches, stock sales, wages settlement and premium rails were not exercised.

## Verified Fieldwork Journal slice

The retro palette applies to the actual Field Office with original Inventory, Crafting, Journal and Crew Operations tabs, clear focus, case stamps and success/error states. The component and server data are unchanged. At 390 and 1440 px, tested accepting a real local test case, keeping its next clue sealed, navigating to the visible step without submitting, revealing the next server-issued lead only through the prior action, and reopening the journal after reload. Classic remains unchanged. Full later-case resolution, crafting and crew-operation lifecycles were not repeated in this retro browser run.

## Verified Progress Console slice

Life separates available skill points, inherited schooling and current street standing. The tree uses named learn and unlearn controls, and shortcuts move focus without changing skills. At 390 and 1440 px, verified current values against the native server, a prerequisite rejection without points spent, one eligible skill learn for the exact number of points, persistence after reload and intact Classic. Respec, active skills, season reset and succession were not exercised.

## Verified Protection Board slice

The retro defense screen distinguishes the exact safehouse quote, contracts on the player and active search status. Existing urgent contract notices keep priority and the new buttons only move to existing sections. Chromium 390 and 1440 px verified an exact safehouse price and one native debit, a persistent sheltered state with no duplicate entry button, and a server-refused bank deposit with no cash change during the stay. Classic is unchanged. Combat, guard offers, challenge and bounty mutations were not tested.

## Verified Content Desk slice

The signed-in Content Desk uses a retro terminal hierarchy across Cases, Workshop, Exchange and Archive, retaining native permissions and server-issued actions. When the first read fails, retro shows an explicit retry instead of an indefinite loading state. Browser tests at 390 and 1440 px exercised the interruption and recovery, matched the four counters to the current server response, verified keyboard focus persists through section redraw, and checked zero mutations and the unchanged Classic palette. Case acceptance, publishing, crafting and exchange settlement were not performed in this slice.

## Verified City Wire slice

City Wire separates the published forecast count, shared shipment inventory and listed crew raids. These are board reads, not guarantees that the player may claim a shipment or join a raid. Native trade, forecast and raid sections get read-only keyboard jumps. At 390 and 1440 px, matched figures to /v1/city and /v1/citywide, verified focus and zero writes, and confirmed no canvas, no walking and unchanged Classic. City economy, vote and raid mutations were not qualified in this check.

## Verified World Command Center style

World gets a retro command-desk palette, a compact account/context strip, clear ready and waiting commands and notice styling. The component, rules, cached retry identity and gates did not change. At 390 and 1440 px, two explicitly allowlisted local fixture accounts read the native command projection, received an injected read failure with no stale executable commands, and recovered via keyboard refresh with unchanged balances and no gameplay mutation. Command execution was not tested here. Classic remains unchanged; no avatar, canvas, map movement, broader rollout or production activation.

## Verified Store Counter and Tools Console slice

Store distinguishes game OMR, recorded mint credits, and the inactive ETH checkout. In retro it does not offer wallet linking as a way around a disabled rail or promise checkout at launch. Tools opens in read mode if the selected category offers a GET; categories with only writes start with no route and the submit button disabled. The two layouts preserve native runtime permissions. Chromium 390 and 1440 px matched Store balances and credits, verified checkout controls are disabled, ran one real market-data GET via Tools, checked the write-only category default, and observed zero browser writes. Payments, minting, extraction and command submission were not tested or activated. Classic is unchanged.

## Verified public Deed guide slice

The Sale page opens its actual signed-out property guide, instead of sending visitors unannounced to guest entry. The guide separates level eligibility, casework, and NFT minting, and links explicitly to public district artwork rather than pretending to open the signed-in Atlas. Browser tests at 390 and 1440 px, plus 390 px with JavaScript disabled, verified both links, visible guide content, disabled mint controls and no writes or login requirement. No production or launch configuration changed.

## Verified public Codex slice

All 57 chapters now arrive in the signed-out HTML, including direct links, illustrations and horizontally scrollable tables. Search progressively enhances the same document. The manual Streets flow describes its required lock and distinguishes an attempt from a win; no gameplay route changed. A baseline parity check preserved every other chapter body. The focused browser test verifies signed-out anchors without JavaScript and search, clearing, and no writes at 390 and 1440 px. Not deployed.

## Verified public First Night guide

The beginner guide opens with a clickable field index and a ready-to-play route to the real guest-entry control. It names the required Streets lock and separates submitting an attempt from winning the job. Browser checks at 390 and 1440 px plus phone without JavaScript verified the job anchor, Codex link, game-entry route and zero writes. The earlier First Week fixture covers actual guest creation and entering a job; this signed-out pass does not create accounts. Not deployed.

## Verified public Arena

The public leaderboard uses a retro signed-out board and identifies the read time, not a last trade or activity window. The responsive board preserves banded wealth, read-only links, and inactive extraction labels. Browser checks at 390 and 1440 px match a generated local agent against the real keyless API, preserve the last successful snapshot after a failed refresh, and verify keyboard retry. Phone without JavaScript follows the real public JSON link. No browser writes. Not deployed.

## Verified public Agent Setup

The Signal Room separates Claude Desktop, other desktop MCP hosts and direct JSON API. The configuration and prompt are still selectable without JavaScript. Chromium at 390 and 1440 px verified native anchors, exact config contents after Windows clipboard newline normalization, blocked-clipboard selection and navigation to the real API guide. Phone without JavaScript verified the manual config and links. No external host, connector, wallet, account or gameplay action was executed. Not deployed.

## Verified public boot screen

The signed-out lean landing now uses a phosphor guest control, tactile navigation and poster-first styling when the retro preview is explicitly selected. Classic keeps its own appearance. The shared banner points to auction and Deed details without implying minting is open. A 390 and 1440 px browser pass verified the real signed-out route and chapter links before any writes, successful guest creation after an explicit click, reduced-motion access with no ambient video load, and a Classic phone control. Not deployed.

## Verified public Path Terminal

The seven-decision terminal now lets keyboard users continue from the next question, preserves the selected answer on Back and returns focus to the retry choice on failed completion. All six real dossiers can be opened before taking the quiz, including on a phone with JavaScript off. Browser checks used the existing server scorer and verified a complete Ledger result with its real tradeoffs, same-answer retry after a simulated service outage, and navigation to Wheel. No account changes; the quiz recommends a Path but does not select one in-game. Not deployed.

## Verified public Capital Desk

The public page puts the actual snapshot above planned terms and does not suggest that Deed minting, Stock Token delivery, or ETH claims are live. The isolated candidate returns 404 for the live snapshot endpoint; the browser now reports “Live snapshot not published,” clears loading indicators, leaves unknown figures blank and disables the connect prompt. At 390 and 1440 px the new navigation and keyboard retry were tested against that real response, and the phone with JavaScript off still opens the planned terms and sale guide. No transaction, wallet connection or route activation. Not deployed.

## Verified public Fee Sandbox

The browser-only fee sandbox now puts editable controls first and keeps planned policy in a native disclosure. Browser checks at 390 and 1440 px verified a hypothetical change from 10,000 to 9,000 basis points, imbalance feedback, local persistence, the JSON download and both cancel/confirm reset. Phone without JavaScript could read terms and open the public Capital Desk; no dead edit controls. No browser writes to any server or on-chain calls. Not deployed.
