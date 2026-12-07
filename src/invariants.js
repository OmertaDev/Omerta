const collectSaleAttributionIssues=async(c)=>(await import('./saleattribution.js')).collectSaleAttributionIssues(c);
const collectMerchantLoyaltyIssues=async(c)=>(await import('./merchantloyalty.js')).collectMerchantLoyaltyIssues(c);
const collectShoppingBasketIssues=async(c)=>(await import('./shoppingbasket.js')).collectShoppingBasketIssues(c);
const collectEventMarketIssues=async(c)=>(await import('./eventmarkets.js')).collectEventMarketIssues(c);
import {collectCrossDockIssues} from './crossdocking.js';
const collectBusinessRelocationIssues=async(c)=>(await import('./businessrelocationhistory.js')).collectBusinessRelocationIssues(c);
import {collectProductionSlotIssues} from './productionslots.js';
import {collectMerchantReturnIssues} from './merchantreturnsinvariants.js';
import { collectMultiHopCourierIssues } from './multihopcourier.js';
import { customerVaultAccounting } from './customervaults.js';
import { collectCustomerLayawayIssues } from './customerlayaway.js';
import { collectCommissionedCraftingIssues } from './commissionedcrafting.js';
import { collectFreightHistoryIssues } from './freight-history.js';
import { economicIntelligenceTransferBooks } from './economicintelligence.js';
import { collectStrategyLaboratoryIssues } from './strategylaboratories.js';
import { collectCompanyRestructuringIssues, collectCommercialHistoryIssues } from './company-commercial-invariants.js';
// §10.4 — the nightly ledger-invariant job. Value transfers, it is never minted:
// every bucket of value must reconcile against the enumerated faucet/sink reasons
// in the transactions ledger. Any reported drift — or any ledger row with a reason
// outside the known vocabulary — is an alert unless that check documents a tolerance.
import crypto from 'node:crypto';
import { logisticsCoverageFaults } from './logisticscoverageinvariants.js';
import { strategyLicenseFaults } from './strategylicenseinvariants.js';
import { companySuccessionFaults } from './companysuccessioninvariants.js';
import { strategyLeagueFaults } from './strategyleagueinvariants.js';
import { employmentCashInvariant } from './gameemploymentinvariants.js';
import { runCompanyWorkflowInvariants } from './companyworkflowinvariants.js';
import { commercialPremisesInvariant } from './commercialpremisesinvariants.js';
import { runCompanyBankPortfolioInvariants } from './companybankportfolioinvariants.js';
import { logisticsHubInvariant } from './companylogisticshubsinvariants.js';
import { runBuyerCooperativeInvariants } from './buyercooperativeinvariants.js';
import { collectItemConditionIssues } from './itemdurability.js';
import { collectEquipmentRentalIssues } from './equipmentrentals.js';
import { collectServiceSubscriptionIssues } from './servicesubscriptions.js';
import { collectWorkerTrainingIssues } from './workertraining.js';
import { collectMiddleFiveIssues } from './company-middle-five-invariants.js';
import { collectEquipmentInsuranceIssues } from './equipmentinsurance.js';
import { collectConsignmentIssues } from './consignments.js';
const collectMobileShopIssues = async (...args) => (await import('./mobileshops.js')).collectMobileShopIssues(...args);
import { collectAtomicBarterIssues } from './atomicbarterinvariants.js';
import { collectPickingPackingIssues } from './pickingpackinginvariants.js';
import { collectTerritoryEconomicsIssues } from './territoryeconomics.js';
import { dbCaps } from './db.js';
import { withPhase2Read } from './content/phase2-transactions.js';
import { withItemRead } from './items.js';
import { collectDefinitionChecks } from './content/definition-invariants.js';
import { definitionByHash } from './itemdefinitions.js';
import { canonicalBytes } from './content/canonical.js';
import { intelForecastAccounting } from './intelforecastinvariants.js';
import { deliveryFinanceTerms } from './deliveryfinanceterms.js';
import { DESK, DESK_RECYCLE_REASON, loanOwed, loanVig } from './rules.js';
import {
  PHASE1_HARDENING_CASH_COST,
  PHASE1_HARDENING_CASH_REASON,
  PHASE1_HARDENING_RECIPE_ID,
} from './content/phase1-policy.js';

// The complete reason vocabulary, by currency. Entries ending in `:` name an open
// namespace; other entries match only themselves. A row outside those boundaries is
// an unenumerated faucet/sink — the loudest possible §10.4 alarm.
const KNOWN_REASONS = {
  cash: ['crime:', 'racket:income', 'racket:upgrade', 'bank:interest', 'bank:', 'heal', 'checkin', 'travel', 'heist', 'heist:',
    'coordination:capital:deposit', 'coordination:capital:refund', 'coordination:capital:spend', 'coordination:capital:forfeit',
    // `racket:retire:` is the walk-away refund (economy.js `retireRacket`, the `business:shutter` twin). It
    // ships behind RACKET_RETIRE_BPS 0 and so has never written a row — but the day that lever is raised the
    // first refund would be an unknown reason, and check (g) has ZERO tolerance and reads the whole ledger,
    // so the alarm would latch red forever and bury a real drift under it (the recorded `path:` precedent).
    // Kept as its own entry rather than collapsing the four into a blanket `racket:` — the individual
    // entries are what make an unexpected `racket:*` loud.
    'melt:tithe', 'fence', 'repair', 'craft:', 'goods:', 'racket:buy:', 'racket:retire:', 'asset:', 'swap:', 'gun:buy:',
    'ammo:buy', 'gang:found', 'gang:tribute', 'gang:war', 'gang:dissolved', 'turf:seize:', 'turf:claim', 'turf:claim:', 'jump:',
    'bounty:', 'bust:reward', 'whack:chop', 'whack:loot', 'death:', 'exchange:', 'crew:sales', 'deal:', 'makings:',
    'lab:', 'crew:hire', 'crew:wages', 'crew:objective', 'crew:bringone', 'laylow', 'kitchen:', 'mission:', 'daily:', 'onboard:', 'social:', 'referral:', 'syndicate:', 'firstblood:', 'mod:confiscate', 'npchit:', 'safehouse',
    // TOKENOMICS v2 — THE EXCHANGE: the one-way window's cash side. An honest FAUCET, bounded by
    // the pool and proven a redistribution by `exchange pool backed` (paid <= funded) in exchange.js.
    // `window:` not `exchange:` — the M3 cb/ammo barter board already owns that prefix.
    'window:',
    'gang:contract', 'gang:contract:', 'bodyguard:', 'territory:', 'business:', 'depot:', 'warehouse:rent', 'coverage:reserve:', 'coverage:premium:', 'coverage:claim:', 'coverage:refund:', 'strategy:buy:', 'strategy:sell:', 'pilot:capital', 'path:', 'casino:', 'convoy:', 'market:', 'underworld:',
    'law:', 'world:', 'pen:', 'loan:', 'speakeasy:', 'boxing:', 'race:', 'port:', 'stable:', 'family:', 'maintenance:pay', 'maintenance:receive',
    'equipment_rental:rent_pay', 'equipment_rental:rent_receive', 'equipment_rental:deposit',
    'equipment_rental:deposit_refund', 'equipment_rental:deposit_burn',
    'equipment_insurance:reserve', 'equipment_insurance:premium_pay', 'equipment_insurance:premium_receive',
    'equipment_insurance:claim', 'equipment_insurance:refund', 'equipment_insurance:burn', 'death:equipment_insurance',
    'consignment:purchase', 'consignment:proceeds', 'consignment:host_fee',
    'picking_packing:pay', 'picking_packing:receive',
    'manufacturing_license:pay','manufacturing_license:receive',
    'merchant_return:reserve', 'merchant_return:payout', 'merchant_return:refund',
    'sale_attribution:reserve', 'sale_attribution:commission', 'sale_attribution:refund',
    'event_market:reserve', 'event_market:reward', 'event_market:refund',
    'customer_layaway:reserve', 'customer_layaway:proceeds', 'customer_layaway:refund',
    'multi_hop_courier:reserve', 'multi_hop_courier:fee', 'multi_hop_courier:refund',
    'commissioned_crafting:reserve', 'commissioned_crafting:fee', 'commissioned_crafting:refund',
    'subscription:reserve', 'subscription:release', 'subscription:refund',
    'worker_training:reserve', 'worker_training:wage', 'worker_training:refund',
    'business_partnership:fund:pay', 'business_partnership:fund:receive', 'business_partnership:profit:pay', 'business_partnership:profit:receive',
    'company_acquisition:pay', 'company_acquisition:receive',
    'economic_intelligence:pay', 'economic_intelligence:receive',
    // FIVE PILLARS: `sov:` — pure treasury sinks (build/upgrade/upkeep/siege, gang-level, no faucet);
    // `campaign:` — the authored-chain reward, a once-per-street-per-chain character_id'd faucet
    // (the missions precedent — check (a) reconciles it per character).
    'sov:', 'campaign:',
    // THE POPULATION: NPC residents are REAL characters, so they sit inside the per-character cash
    // check and every dollar they hold needs a reason. `npc:seed` is the cash a resident spawns
    // holding (the one new FAUCET — bounded by TARGET × band seed × turnover, sim P9.21) and
    // `npc:retire` burns what a retired resident was carrying (a SINK). A resident KILLED by a
    // player needs nothing new: the loot rides `whack:loot` and the estate burns the rest.
    'npc:',
    // MARRIAGES & SOLDIERS: dynasty ceremony/consigliere fees + the soldier hire — all
    // character_id'd cash SINKS (check (a) reconciles); the soldier's 5% crime cut is a
    // pre-ledger shave (the faucet shrinks — no reason of its own)
    'dynasty:', 'soldier:',
    // SECRETS: the hush payment is the audited taxed two-party transfer (mark −demand w/ character_id,
    // holder +98% w/ character_id — check (a) reconciles; the 1% tax rides the non-§10.4 street_tax
    // pool, the 1% dev is off-ledger — the bodyguard/speakeasy-round mechanism)
    'secret:', 'intel:',
    // THE MEGAPROJECT: `megaproject:cash` — a character_id'd cash BURN into the monument
    // (check (a) reconciles it per character; nothing is ever paid back out — no faucet)
    'megaproject:',
    // THE DUELING LADDER: `duel:wager` — the audited casino:pvp taxed transfer (both rows
    // character_id'd; the rake's pool half rides the non-§10.4 street_tax, the rest burns)
    'duel:',
    // CLUE SCROLLS: `clue:casket` — the treasure-trail faucet (character_id'd; bounded by the
    // 2% drop × one-active-hunt × the 8h post-casket cooldown — sim P9.19)
    'clue:',
    // THE HUSTLE: `hustle:payoff` — the daily three-stop chain's completion faucet (character_id'd;
    // bounded ONCE a day per street by the (character, day) PK — the clue-casket posture)
    'hustle:',
    // THE CAREER: `career:<taskId>` — the post-First-Week ladder's task rewards (character_id'd;
    // bounded ONCE EVER per account per task by the career_claims PK — a fixed lifetime total)
    'career:',
    // THE SHIPMENT (scarcity §3): `shipment:commission` — a pure cash SINK. The MATERIAL itself is
    // NOT a currency (an owned quantity on the character, like contraband — no reason, no rows), and
    // its only economic role is to gate this sink, so the whole system is emission-NEGATIVE.
    'shipment:',
    // THE MENTOR: `mentor:protege` — a protégé's onboarding cash at level milestones (character_id'd;
    // once-ever per milestone via mentorships.claimed_mask, level-real → ~$20k lifetime, petty & bounded)
    'mentor:',
    // THE STREAK: `streak:daily` (the daily-login reward, capped ~$4k/day) + `streak:milestone` (the
    // run-unlock ladder — once-ever per milestone, keyed off monotonic `best`, Σ bonus = 560k lifetime).
    // Both character_id'd → the per-character cash check reconciles. Petty vs the passive stack, BALANCE.md.
    'streak:',
    // PRIME TIME: `primetime:rally` — the co-present nightly faucet (character_id'd; once/night per street
    // on a `value` night, bounded BASE + PER×min(turnout−1, CAP), level-floored, agent-excluded; settled
    // by the worker at final turnout — check (a) reconciles it per character). BALANCE.md, sim-flagged.
    'primetime:',
    // WORD ON THE STREET: `corner:job` — the district quest board's envelope (character_id'd;
    // hard-bounded CORNER.MAX_DAY claims per street per day — a petty located faucet, BALANCE.md)
    'corner:',
    // STREET DEEDS (Phase 2): `deed:corner` — the corner take on every deed you CONTROL (your own, or a
    // rival's you muscled in on). Character_id'd → the per-character cash check reconciles it; bounded by
    // CORNER_CAP_MS (≤24h banked) × the deeds one controls. A located, contestable faucet, BALANCE.md.
    'deed:',
    // THE CALL: `contact:freight` / `contact:visit` — a contact's request settled from THEIR OWN
    // pocket (both legs character_id'd with counterparty — a pure transfer, the recycle-only rule)
    'contact:',
    // THE FAVOR (step two): a PLAYER-posted call. `favor:post` escrows the pay, `favor:pay` is the
    // runner's net, `favor:take` the 2% carved from it (NULL char — half street tax, half burns),
    // `favor:refund` cancel/expiry, `favor:loot`/`favor:death` the dead poster's escrow. Reconciled
    // by the per-character check (a) AND its own `favor escrow` identity below.
    'favor:',
    'intel_job:', 'employment:reserve:', 'employment:wage:', 'employment:refund:', 'employment:estate:loot:',
    'commercial_premises:rent:pay', 'commercial_premises:rent:receive',
    'buyer_cooperative:fund', 'buyer_cooperative:refund', 'buyer_cooperative:death_cash', 'buyer_cooperative:loot_cash',
    // COMMISSION step three: proposal deposits — treasury→escrow (`commission:proposal`, NULL char),
    // refunded on an enacted motion (`commission:refund`) or forfeited to the confiscation pool
    // (`commission:forfeit`) — reconciled by the treasury check (b) + the commission-escrow check
    'commission:', 'feud:', 'concession:', 'b2b:', 'vault:'],
  omr: ['swap:', 'stake:reward', 'gear:mint:', 'vest:', 'lab:', 'cleanpapers', 'path:', 'mission:',
    'daily:all', 'referral:', 'family:weekly', 'gang:dissolved', 'withdraw:omr', 'vanity:', 'intel:', 'respec', 'respec:skills',
    'gang:tribute', 'whack:loot', 'plex:', 'prize:omr', 'law:jury', 'law:envelope', 'foundation:', 'rwa:', 'estate:', 'auction:', 'dividend:', 'emission:', 'tax:', 'megaproject:', 'kitchen:', 'bond:', 'business:spec', 'death:duty',
    // Drop 5 (B — $OMR-collateralized loans): loan:pledge (borrower → escrow), loan:pledge:return
    // (escrow → borrower on repay/void), loan:seize:omr (escrow → lender on default/forfeit) and
    // loan:pledge:loot (escrow → the killer's fire-kill cut at the borrower's death) — ALL transfers
    // (the loans.collateral_omr active rows are a §10.4 bucket), in NEITHER the mint nor burn term.
    'loan:',
    // TOKENOMICS v2 — `window:burn` is the redemption window's $OMR burn; `yield:family` is the
    // family-yield distribution, a pool -> gangs.omr_reserve TRANSFER (both sides in omrBuckets,
    // so it is in NEITHER the mint nor the burn term).
    // ECONOMY v3 step 2 — `desk:recycle` is the desk's side of a recycled sink (a TRANSFER: it rides
    // inside the burn term so the pair cancels, and desk_inventory holds the value).
    // ECONOMY v3 step 5 — `made:dues` is THE MADE MAN's subscription burn (it is in DESK.SINK_REASONS,
    // so like every sink since step 2 it recycles to the desk rather than being destroyed).
    // ECONOMY v3 step 7 — `rarity:upgrade` is the deterministic one-tier NFT upgrade: a $OMR SINK
    // in DESK.SINK_REASONS, so it recycles to the shelf. No new bucket and no faucet — the item's
    // rarity is status, not currency.
    'window:', 'yield:', 'desk:', 'made:', 'rarity:', 'brokers:', 'deed:upgrade',
    // THE COMMUNITY DROP (G-3): drop:claim is an enumerated MINT (the mission:% shape — backed by
    // the Safe's genesis reserve, reconciled by the 'drop claims ledgered' check below).
    'drop:',
    // Inbound ERC-20 $OMR deposits into VoucherClaim reserve (reconciled by 'omr deposits backed').
    'omr:deposit'],
  cb: ['crime:', 'craft:', 'gun:buy:', 'jump:', 'death:', 'exchange:', 'onboard:', 'cook:', 'port:', 'business:'],
  gin: ['buyer_cooperative:claim', 'buyer_cooperative:death_gin'],
  ammo: ['melt', 'melt:tithe', 'craft:ammo', 'ammo:buy', 'jump', 'jump:', 'fire', 'death:', 'exchange:', 'gang:dissolved', 'convoy:', 'world:', 'port:', 'contract:', 'family:', 'business:torch'],
};
const knownReasonMatches = (reason, namespace) => namespace.endsWith(':')
  ? reason.startsWith(namespace)
  : reason === namespace;

// The $OMR burn/sink predicate, generated from the single source in rules.js (economy v3 step 2).
// Trailing '%' = a LIKE prefix, otherwise an exact reason — mechanically identical to the string
// this replaced. `desk:recycle` is appended so a recycled sink's two legs cancel inside the term.
const burnSql = () => "currency='omr' AND ("
  + [...DESK.SINK_REASONS, DESK_RECYCLE_REASON]
    .map((p) => (p.endsWith('%') ? `reason LIKE '${p}'` : `reason='${p}'`)).join(' OR ') + ')';

const sum = async (pool, where) =>
  Number((await pool.query(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE ${where}`)).rows[0].s);
const one = async (pool, q) => Number((await pool.query(q)).rows[0].s);

// (red-team R6 B) Consistent-snapshot wrapper: the ~40 aggregate-vs-ledger reads must see ONE point
// in time. Without it, a player action committing between the two halves of a check (e.g. charWealth
// SUM then charLedger SUM) tears the read into a FALSE drift → a false webhook alarm at the founder.
// Run every read inside a single REPEATABLE READ, READ ONLY transaction; alert AFTER, on the pool.
// `opts.alert` exists for the MEASUREMENT harnesses (tools/loadtest.js, tools/chaos.js). They seed cash
// and ammo by SQL, so their baseline drift is non-zero BY CONSTRUCTION and they assert a before/after
// DELTA instead — but every read still fired the production alarm, burying the actual ✓/✗ lines under
// 🚨 banners that are true and irrelevant. A harness measuring is not a production drift; the alarm's
// job is production, so it stays on by default and only a deliberate caller turns it off.
export async function runLedgerInvariants(pool, { alert = true, activationPolicy = null } = {}) {
  let client, res;
  try {
    if (dbCaps.skipLocked) {
      client = await pool.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    }
    res = await withPhase2Read(client || pool, (q) => withItemRead(q, (itemClient) => collectLedgerChecks(itemClient, activationPolicy)));
    if (client) await client.query('COMMIT');
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch { /* already gone */ } }
    throw e;
  } finally { if (client) client.release(); }
  if (alert && !res.ok) await alertDrift(pool, res.checks.filter((c) => !c.ok));
  return res;
}

async function collectLedgerChecks(pool, activationPolicy) {
  const checks = [];
  const push = (name, lhs, rhs, tolerance = 0, extra = {}) => {
    const roundedLhs = Math.round(lhs * 1e6) / 1e6;
    const roundedRhs = Math.round(rhs * 1e6) / 1e6;
    const drift = Math.round((lhs - rhs) * 1e6) / 1e6;
    checks.push({ name, lhs: roundedLhs, rhs: roundedRhs, drift, ok: Math.abs(drift) <= tolerance, ...extra });
  };

  // (a) CHARACTER CASH: every character starts with an unledgered $500; everything
  // after that has a row. Dead rows are zeroed and their estate burn is ledgered.
  const charWealth = await one(pool, 'SELECT COALESCE(SUM(cash+bank),0) s FROM characters');
  const charCount = await one(pool, 'SELECT COUNT(*) s FROM characters');
  const charLedger = await sum(pool, "currency='cash' AND character_id IS NOT NULL");
  push('character cash', charWealth, 500 * charCount + charLedger);

  // (b) GANG TREASURIES: inflows are tribute (mirrored off character rows) and the
  // melt tithe; sinks are war chests, garrisons, and dissolution; spoils are internal.
  const treasuries = await one(pool, 'SELECT COALESCE(SUM(treasury),0) s FROM gangs');
  const tributeIn = -(await sum(pool, "currency='cash' AND reason='gang:tribute'"));
  const titheIn = await sum(pool, "currency='cash' AND reason='melt:tithe'");
  const warOut = -(await sum(pool, "currency='cash' AND reason='gang:war'"));
  const seizeOut = -(await sum(pool, "currency='cash' AND reason LIKE 'turf:seize:%'"));
  // THE SEALED BID: a stake is treasury -> escrow ('turf:claim', an OUT); a loser's kept share comes
  // home ('turf:claim:refund', an IN). The winner's stake and every forfeited share leave the escrow
  // for good ('turf:claim:burn') and reach no treasury, so they are counted only by the escrow check.
  const claimOut = -(await sum(pool, "currency='cash' AND reason='turf:claim'"));
  const claimRefund = await sum(pool, "currency='cash' AND reason='turf:claim:refund'");
  const dissolvedCash = -(await sum(pool, "currency='cash' AND reason='gang:dissolved'"));
  // M7 Phase 4 family contracts: treasury → escrow ('gang:contract' + its 2% ':take') is an
  // outflow; a cancel/expiry refund comes home as a character_id-NULL 'bounty:refund' row
  // (character refunds carry a character_id, so the split is exact).
  const contractOut = -(await sum(pool, "currency='cash' AND reason LIKE 'gang:contract%'"));
  const treasuryRefunds = await sum(pool, "currency='cash' AND reason='bounty:refund' AND character_id IS NULL");
  // COMMISSION step three: a proposal deposit is treasury→escrow (out); an enacted motion's refund
  // comes home (in). Forfeits go to the confiscation pool, never a treasury — excluded here, counted
  // in the commission-escrow check below.
  const proposalOut = -(await sum(pool, "currency='cash' AND reason='commission:proposal'"));
  const proposalRefund = await sum(pool, "currency='cash' AND reason='commission:refund'");
  // Phase 3 territory rackets: `territory:income` is a treasury FAUCET, `territory:establish` a SINK,
  // and (recurring sinks) `territory:upkeep` a treasury SINK too — all character_id NULL (gang-level).
  const territoryIncome = await sum(pool, "currency='cash' AND reason='territory:income'");
  const territoryOut = -(await sum(pool, "currency='cash' AND reason IN ('territory:establish','territory:upkeep','territory:raid','territory:fortify')"));
  // FIVE PILLARS #3: sovereignty's sinks (build/upgrade/upkeep/siege). TIER-4 §C added `sov:income` —
  // a held stronghold's lazy tribute, a treasury FAUCET (the territory:income precedent) — so it's
  // EXCLUDED from the sink sum and carried as its own IN term below. All character_id NULL, counterparty = gang.
  const sovOut = -(await sum(pool, "currency='cash' AND reason LIKE 'sov:%' AND reason <> 'sov:income'"));
  const sovIncomeIn = await sum(pool, "currency='cash' AND reason='sov:income'");
  // STEP FOUR — a RIVAL raid muscles a held operation for a CUT of its pending income: `territory:muscle`
  // is a treasury FAUCET (character_id NULL, counterparty = the RAIDER's gang) that REDIRECTS uncollected
  // income (the owner's clock advances so they collect that much less — the business-shakedown pattern),
  // so total territory:income+muscle emission stays bounded by the signed curve. A treasury IN term.
  const territoryMuscleIn = await sum(pool, "currency='cash' AND reason='territory:muscle'");
  // Den step 2: the neon family's fight fix is a treasury sink (character_id NULL, like gang:war)
  const fixOut = -(await sum(pool, "currency='cash' AND reason='casino:fix'"));
  // Convoy step 2: the destination toll is a TRANSFER — the shipper's negative row mirrors the
  // holder treasury's credit (the gang:tribute pattern).
  const tollIn = -(await sum(pool, "currency='cash' AND reason='convoy:toll'"));
  // Port step 3 THE HARBORMASTER: a clean landing at docks held by another family tolls the shipper —
  // a TRANSFER (the shipper's negative port:toll row mirrors the holder treasury's direct credit).
  const portTollIn = -(await sum(pool, "currency='cash' AND reason='port:toll'"));
  // World step 4 THE FRONTIER: a held outfit's tribute is a treasury FAUCET (character_id NULL, like
  // territory:income); invading a held outpost is a treasury SINK (like a turf seize). Both counterparty=gang.
  const worldTributeIn = await sum(pool, "currency='cash' AND reason='world:tribute'");
  const worldInvadeOut = -(await sum(pool, "currency='cash' AND reason='world:invade'"));
  const worldReinforceOut = -(await sum(pool, "currency='cash' AND reason='world:reinforce'")); // step six: garrison-stiffen treasury SINK
  // BLOOD WAR conquest: a routed NPC family held as a vassal pays a bounded tribute to the holder's
  // treasury (a FAUCET, character_id NULL, counterparty=gang — the world:tribute twin; family:raid loot
  // is character_id'd and rides the per-character cash check, so it is NOT double-counted here).
  const familyTributeIn = await sum(pool, "currency='cash' AND reason='family:tribute'");
  const familyStipendOut = -(await sum(pool, "currency='cash' AND reason='family:stipend'"));
  push('gang treasuries', treasuries,
    tributeIn + titheIn + territoryIncome + territoryMuscleIn + tollIn + portTollIn + worldTributeIn + sovIncomeIn + familyTributeIn - warOut - seizeOut - dissolvedCash - contractOut - territoryOut - sovOut - fixOut - worldInvadeOut - worldReinforceOut - familyStipendOut + treasuryRefunds - proposalOut + proposalRefund - claimOut + claimRefund);

  // COMMISSION ESCROW (step three): open proposal deposits == posted − refunded − forfeited
  // (the bounty-escrow twin on the chamber's table; a dissolved family's deposit forfeits at settle).
  const commissionEscrow = await one(pool, "SELECT COALESCE(SUM(deposit),0) s FROM commission_proposals WHERE status='open'");
  const commissionForfeited = -(await sum(pool, "currency='cash' AND reason='commission:forfeit'"));
  push('commission escrow', commissionEscrow, proposalOut - proposalRefund - commissionForfeited);

  // (c) BOUNTY/CONTRACT ESCROW: posted (escrow rows, player 'bounty:post' + family 'gang:contract')
  // − claimed − refunded (cancel/expiry) − cleared at death.
  const escrow = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM bounties');
  const posted = -(await sum(pool, "currency='cash' AND reason='bounty:post'"));
  const gangPosted = -(await sum(pool, "currency='cash' AND reason='gang:contract'"));
  // LOAN step 4: the underworld's WANTED_BOUNTY on a defaulter is funded from the confiscation pool —
  // a NULL-char 'bounty:wanted' post into escrow. It pays a player killer (claimed), refunds to the
  // pool on square/expiry (refunded, the HOUSE branch), or burns on an NPC/mod kill (deadBounties).
  const wantedPosted = -(await sum(pool, "currency='cash' AND reason='bounty:wanted'"));
  const claimed = await sum(pool, "currency='cash' AND reason='bounty:claim'");
  const refunded = await sum(pool, "currency='cash' AND reason='bounty:refund'");
  // the wanted HOUSE-share refund uses a DISTINCT reason (→ the pool, not a treasury) so it stays out
  // of check (b)'s treasuryRefunds; it IS an escrow outflow here, so the escrow check must count it.
  const wantedRefunded = await sum(pool, "currency='cash' AND reason='bounty:wanted:refund'");
  const deadBounties = -(await sum(pool, "currency='cash' AND reason='death:bounty'"));
  push('bounty escrow', escrow, posted + gangPosted + wantedPosted - claimed - refunded - wantedRefunded - deadBounties);

  // (d) $OMR CONSERVATION: buckets = accounts (omr + staked; unclaimed rewards mint
  // at claim time) + AMM reserve + event fund + family reserves. Genesis is the
  // 20,000-token pool seed. Legal mints: staking-reward claims, mission rewards.
  // Legal burns: vests, clean papers, lab tiers, gear mints, path switches,
  // dissolution. Swaps, buybacks, and fund-sourced payouts are transfers — they
  // move between buckets and cancel inside the total.
  // (unbonding = unstaked principal in its exposure window — same account bucket, still conserved)
  // THE AUCTION HOUSE: live $OMR bids sit in escrow (the bounty/loan/market-escrow twin, on $OMR).
  // The escrow is a genuine bucket — add it so conservation stays exact (bid = account→escrow and
  // refund = escrow→account are TRANSFERS inside omrBuckets; only auction:win escapes as a burn).
  // Tier-4 — the escrow now spans BOTH the server weekly auctions AND live player CONSIGNMENTS (a
  // resale bid escrows $OMR the same way; miss the consignments term and every live consignment bid drifts).
  const auctionEscrow = await one(pool, "SELECT COALESCE(SUM(current_bid),0) s FROM auctions WHERE status='live'")
    + await one(pool, "SELECT COALESCE(SUM(current_bid),0) s FROM auction_consignments WHERE status='live'");
  const omrBuckets = await one(pool, 'SELECT COALESCE(SUM(omr+staked+unbonding),0) s FROM account_persistent')
    + await one(pool, 'SELECT COALESCE(SUM(omr_reserve),0) s FROM amm_pool')
    + await one(pool, 'SELECT COALESCE(SUM(fund),0) s FROM street_tax')
    + await one(pool, 'SELECT COALESCE(SUM(omr_reserve),0) s FROM gangs')
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM stake_pool')   // Phase 4 backed-emission pool
    + await one(pool, 'SELECT COALESCE(SUM(omr),0) s FROM dev_fund')          // the exit toll's dev share (tax:dev — a transfer bucket)
    + await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM rwa_dividend_pool') // Dynasty Fund personal dividend pool (fed by invests, paid to holders — both dividend: transfers)
    + await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM rwa_family_dividend_pool') // the SEPARATE family dividend pool (reserve→pool→reserve; keeps reserve $OMR off personal accounts)
    // TOKENOMICS v2: what individual staking rewards and personal dividends were repurposed into.
    // Holds soft $OMR between funding and the 12h distribution, so it MUST sit inside the bucket sum
    // or `yield:family` (a pool→reserve TRANSFER) would read as a burn.
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM family_yield_pool')
    // ECONOMY v3 STEP 2 — THE DESK'S INVENTORY. A sink no longer destroys the token, it hands it here
    // for the daily auction to sell back. This bucket is what turns the sink from a BURN into a
    // TRANSFER without changing the identity below: the sink's own row and the paired `desk:recycle`
    // row are BOTH inside the burn term, so they cancel, and the value shows up here instead.
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM desk_inventory')
    // Drop 5 (B) — the $OMR PLEDGE ESCROW: a $OMR-secured loan holds the borrower's pledge in the
    // loan row itself (collateral_omr on ACTIVE rows only — on an open row it is just the lender's
    // demand, nothing has moved). pledge/return/seize/loot are transfers into and out of this bucket.
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM loans WHERE status='active'")
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM collateral_loan_requests WHERE status='open'")
    + auctionEscrow;
  // prize:omr is a Phase-2 mint: an in-game $OMR credit BACKED by hard $OMR the Vig moved into the
  // withdrawal reserve (src/vig.js payPrizes) — admissible because real revenue backs every token.
  // Phase 4: stake:reward is NO LONGER a mint — rewards are paid from stake_pool (a transfer, both
  // sides inside omrBuckets), so staking contributes zero to net supply. It's out of the mint term.
  // THE STREET WAGE, RETIRED (economy v3 step 1 — the "no faucet" wall). `emission:%` STAYS in the
  // mint term and STAYS in the vocabulary, and that is not an oversight: a live database holds the
  // rows the wage already wrote, and conservation is a statement about the WHOLE ledger. Drop the
  // reason and every server that ever paid a wage drifts by exactly what it paid. Nothing writes a
  // new one — the `emission faucet retired` check below asserts that directly.
  // ECONOMY v3 STEP 4 — `desk:buyback` is a mint, and it is the EXACT INVERSE of `withdraw:omr`.
  // A withdrawal is an in-game burn paired with hard OMR leaving the reserve: supply exits the game.
  // The buyback is an in-game mint paired with hard OMR ENTERING the reserve: supply re-enters. It
  // credits the DESK'S SHELF and never a player, so wall 1 ("no faucet") is untouched — nobody is
  // paid, and the token only reaches a player by being bought at the auction for ETH. It is
  // admissible exactly to the extent that the hard token really arrived, which conservation cannot
  // see (it counts the mint and moves on) — so `runDeskInvariants` asserts the soft credit equals the
  // hard purchase, and the Vig's two-sided reserve-backing pair carries the desk's contribution.
  // yield:buyback (the family buyback, src/community.js) is the desk:buyback shape one pool over:
  // an in-game mint into family_yield_pool paired with a hard $OMR purchase off the DEX, admissible
  // exactly to the extent the hard token arrived — which runFamilyBuybackInvariants asserts
  // (credited == bought, real rows only). The EXACT reason, never the yield:% prefix: yield:window
  // and yield:family are genuine transfers and must stay out of both terms.
  const omrMints = await sum(pool, "currency='omr' AND (reason LIKE 'mission:%' OR reason='prize:omr' OR reason LIKE 'emission:%' OR reason='desk:buyback' OR reason='yield:buyback' OR reason='drop:claim' OR reason='omr:deposit')");
  // plex:* was a Phase-2 burn: a player paid a real-money fee from earned $OMR instead of ETH (the
  // PLEX bridge). RETIRED 2026-08-10 (fees are ETH only) — the rows are real, so the reason stays in
  // the burn term forever; only new writes stopped ('plex bridge retired' below asserts that).
  // law:jury is a Phase-3 sink: the war chest reaches the jury box. It is in DESK.SINK_REASONS, so
  // since v3 step 2 it RECYCLES to the desk's shelf like every other sink — it does not leave the
  // game and it is not deflationary. (That word was left here from before the recycle shipped; a
  // stale internal claim is exactly what licenses a false player-facing one later — the retired
  // `ammSpot` class. Its neighbour two lines down gets it right for `auction:win`.)
  // rwa:* is a $OMR BURN. Live: rwa:vault (THE VAULT — treasury.js). HISTORICAL: rwa:invest /
  // rwa:dynasty (the retired Portfolio, D11 2026-08-05) — the rows are real, so the reason stays in
  // the burn term forever; only new writes stopped ('portfolio retired' below asserts that).
  // estate:* (THE ESTATE) is a $OMR BURN — the deep personal compound sink, account bucket, pure
  // status (like rwa:/vanity:); no new §10.4 bucket, only the burn term.
  // auction:win (THE AUCTION HOUSE) is a $OMR SINK — the winning bid leaves escrow for good. It sits
  // in the burn TERM so conservation stays exact, but it is in DESK.SINK_REASONS, so the value goes
  // to the shelf (revenue), not to the fire. bid/refund are transfers (escrow ↔ account, both inside
  // omrBuckets), NOT here.
  // law:envelope (THE ENVELOPE) is a $OMR BURN — the standing graft (account bucket, the law:jury twin).
  // foundation:tier (THE FOUNDATION) is a $OMR BURN — the family charity, against the gang reserve bucket
  // (the vanity:gang:seal precedent; the reserve is already in omrBuckets, so only the burn term is new).
  // Tier-4 consignment: auction:take (the house cut) + auction:consign:fee (the listing fee) are $OMR
  // BURNS — added as EXACT matches. Do NOT widen reason='auction:win' to LIKE 'auction:%': that would
  // wrongly classify auction:bid/auction:refund/auction:consign (transfers) as burns and break conservation.
  // Built from `DESK.SINK_REASONS` — the ONE list, shared with the ledger's recycle hook (rules.js),
  // so the set of things that are a sink and the set of things that feed the desk can never drift.
  // `desk:recycle` rides INSIDE this same term on purpose: the sink's −X and the desk's +X then sum
  // to zero, the value shows up in the desk_inventory bucket, and conservation holds with no new
  // term. A HISTORICAL burn row (written before the recycle shipped) has no partner and still counts
  // as the burn it was — which is what makes this change safe on a database that already has rows.
  const omrBurns = -(await sum(pool, burnSql()));
  push('$OMR conservation', omrBuckets, 20000 + omrMints - omrBurns, 0.001);

  // THE FAUCET IS RETIRED (economy v3 wall 1, made CHECKABLE). The wage used to be bounded by an
  // endowment; now it is bounded by not existing, which is a much stronger claim — so assert the
  // strong one. Any `emission:%` row dated inside the last day means somebody re-armed the printer
  // (a reverted retirement, a stray worker still running the old build), and that is worth waking
  // someone for: it is the difference between "$OMR is only ever bought" and "$OMR is printed".
  // Historical rows are deliberately NOT in scope — they are real, they are in `omrMints`, and
  // conservation depends on them staying there.
  //
  // HONEST SCOPE: this covers the wage. Two mint reasons survive into later migration steps —
  // `mission:%` (the one-off mission $OMR ladder) and `prize:omr` (the Vig's backed prize credit).
  // Wall 1 is not fully true until those retire with their own systems (design §9 steps 2–4).
  const freshEmission = await sum(pool, "currency='omr' AND reason LIKE 'emission:%' AND at >= now() - interval '1 day'");
  const lifetimeEmission = await sum(pool, "currency='omr' AND reason LIKE 'emission:%'");
  push('emission faucet retired', freshEmission, 0, 0.001, { lifetimeEmission, since: 'v3 step 1' });

  // (d1a1b) THE PLEX BRIDGE IS RETIRED (founder-directed 2026-08-10: "Make plex items and consumables
  // eth only"). Every real-money price — the identity mint, the respawn token, every Store SKU — is
  // ETH now. Two arguments carried it: a fee with two rails is always priced by the CHEAPER one (fatal
  // for the mint, which is the Sybil bound), and since v3 step 2 the $OMR rail did not even burn —
  // `plex:%` is in `DESK.SINK_REASONS`, so it RECYCLED to the desk shelf, which is what the bridge was
  // sold as an alternative to.
  //
  // The reason STAYS in the vocabulary and the burn term forever: real `plex:*` rows exist and
  // conservation is a claim about the WHOLE ledger (the emission.js lesson, in its second costume).
  //
  // What is checked is FRESHNESS, on the EXACT reason `plex:mint` and never on `plex:%`. The whole
  // prefix was briefly right — for the hours the entire bridge was retired — and is WRONG now that
  // the founder pulled that back to the mint alone: `plex:respawn` and `plex:<sku>` are LIVE rails,
  // so a prefix check would alarm on ordinary play. This is the `rwa:vault` distinction exactly: a
  // retirement check must name the dead thing, not the family it belonged to, or it fires on its
  // living siblings.
  const freshPlexMint = await sum(pool, "currency='omr' AND reason='plex:mint' AND at >= now() - interval '1 day'");
  const lifetimePlex = await sum(pool, "currency='omr' AND reason LIKE 'plex:%'");
  push('plex mint retired', freshPlexMint, 0, 0.001,
    { lifetimePlex, since: 'the mint is ETH only; respawn + Store SKUs are payable in earned $OMR' });

  // (d1a2) THE PORTFOLIO IS RETIRED (D11, 2026-08-05). The in-game stock book — invests, dynasty
  // naming, the Dynasty Fund dividends — writes nothing new. EXACT reasons, not `rwa:%`, because
  // `rwa:vault` (THE VAULT) is live and must never trip this. Historical rows stay in the
  // vocabulary + terms above; a fresh row here means somebody re-opened a retired till.
  const freshPortfolio = await sum(pool,
    "currency='omr' AND reason IN ('rwa:invest','rwa:dynasty','dividend:fund','dividend:omr') AND at >= now() - interval '1 day'");
  push('portfolio retired', freshPortfolio, 0, 0.001, { since: 'D11 2026-08-05' });

  // (d1b) THE DESK'S INVENTORY (economy v3 step 2). The shelf must hold exactly what the sinks handed
  // over minus what the auction has sold — the stake-pool/exchange-till shape, on the supply side.
  // Two claims, because they fail differently: the BALANCE can drift from its own books (a write that
  // moved the bucket without a ledger row, or the reverse), and the books can drift from the LEDGER
  // (a recycle credited without its row, which would be a silent mint).
  const desk = (await pool.query('SELECT balance, lifetime_in, lifetime_sold, lifetime_bought FROM desk_inventory WHERE id=1')).rows[0]
    || { balance: 0, lifetime_in: 0, lifetime_sold: 0, lifetime_bought: 0 };
  push('desk inventory backed', Number(desk.balance),
    Number(desk.lifetime_in) + Number(desk.lifetime_bought) - Number(desk.lifetime_sold), 0.001,
    { lifetimeIn: Number(desk.lifetime_in), lifetimeSold: Number(desk.lifetime_sold),
      lifetimeBought: Number(desk.lifetime_bought) });
  // The reason is a LITERAL rather than interpolated from DESK_RECYCLE_REASON so the term extractor
  // (tools/graph.js) can see which reason this check reconciles — it reads the predicates lexically
  // above each push, which is also why this sum sits BELOW the check before it rather than with it.
  // Drift between literal and constant is self-catching: change one and lifetime_in stops matching
  // the summed rows, which is precisely what this check reports.
  const recycled = await sum(pool, "currency='omr' AND reason='desk:recycle'");
  push('desk inventory ledgered', Number(desk.lifetime_in), recycled, 0.001, { recycled });
  // (d1c) THE OUTBOUND HALF (economy v3 step 3). The sale is a TRANSFER — shelf down, buyer up, both
  // inside omrBuckets — so conservation above never moves and cannot catch a sale that credited a
  // buyer without decrementing the shelf. This does: what the desk says it has sold must equal what
  // the ledger says it handed over. (The `desk:sale` row is also what makes a purchase VEST, since
  // tax.js replays credits as FIFO lots — so a missing row is two defects, not one.)
  const sold = await sum(pool, "currency='omr' AND reason='desk:sale'");
  push('desk sales ledgered', Number(desk.lifetime_sold), sold, 0.001, { sold });
  const depositedBooked = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM omr_deposits WHERE real');
  const depositedLedger = await sum(pool, "currency='omr' AND reason='omr:deposit'");
  push('omr deposits backed', depositedBooked, depositedLedger, 0.001, { depositedBooked, depositedLedger });

  // (d2) AUCTION ESCROW ($OMR): live standing bids == bid − refunded − won (the bounty-escrow twin,
  // on the $OMR side). bid rows are negative (escrowed in); refund rows positive (out); auction:win
  // negative (burned out of escrow). No death term — $OMR is account-level and survives death.
  // Tier-4 — the escrow identity now also drains at a CONSIGNMENT settle: auction:consign is the
  // escrow→seller TRANSFER (a positive seller credit, subtracted here, NOT a burn), auction:take the
  // escrow→burn house cut (subtracted here AND in omrBurns). aucBids/aucRefunds already span both
  // tables (they sum by reason). auction:consign:fee is a DIRECT seller burn, never in escrow — absent here.
  const aucBids = -(await sum(pool, "currency='omr' AND reason='auction:bid'"));
  const aucRefunds = await sum(pool, "currency='omr' AND reason='auction:refund'");
  const aucWins = -(await sum(pool, "currency='omr' AND reason='auction:win'"));
  const aucConsign = await sum(pool, "currency='omr' AND reason='auction:consign'");
  const aucTake = -(await sum(pool, "currency='omr' AND reason='auction:take'"));
  push('auction escrow', auctionEscrow, aucBids - aucRefunds - aucWins - aucConsign - aucTake, 0.001);

  // (e) CAR CONSERVATION: boost/resident grants are the faucets; melt, fence, death,
  // resident retirement, and a completed graph-salvage guard are the sinks. Salvage is
  // deliberately cashless, so its completed logical mutation guard is the durable authority
  // instead of a transaction row. Read only the server result: the request digest is opaque and
  // must never become a client-nominated car-sink counter.
  const salvageGuardRows = (await pool.query(
    `SELECT idempotency_key,result_json FROM item_mutation_guards
      WHERE mutation_kind='salvage_car'
        AND result_json IS NOT NULL AND completed_at IS NOT NULL`,
  )).rows;
  const salvageGuardKeys = new Set();
  const salvagedCarIds = new Set();
  const salvageGuardIssues = [];
  for (const row of salvageGuardRows) {
    const key = String(row.idempotency_key || '');
    let result;
    try {
      result = typeof row.result_json === 'string'
        ? JSON.parse(row.result_json) : row.result_json;
    } catch {
      salvageGuardIssues.push(`${key || '<missing-key>'}:invalid_json`);
      continue;
    }
    const carId = result?.car?.id;
    const carInputs = Array.isArray(result?.inputs)
      ? result.inputs.filter((input) => input?.assetType === 'car') : [];
    const input = carInputs[0];
    const validCarId = typeof carId === 'string' && carId.length >= 1 && carId.length <= 200
      && carId.trim() === carId;
    const valid = result && typeof result === 'object' && !Array.isArray(result)
      && result.ok === true && result.kind === 'salvage_car'
      && validCarId
      && Array.isArray(result.inputs) && result.inputs.length === 1
      && carInputs.length === 1 && input?.id === carId && input?.quantity === 1
      && result.cashCost === 0;
    if (!valid) {
      salvageGuardIssues.push(`${key || '<missing-key>'}:invalid_result`);
      continue;
    }
    if (salvagedCarIds.has(carId)) salvageGuardIssues.push(`${key}:duplicate_car:${carId}`);
    salvageGuardKeys.add(key);
    salvagedCarIds.add(carId);
  }
  const salvageCarSinks = salvageGuardKeys.size;
  push('world graph salvage car audit', salvageGuardIssues.length, 0, 0,
    { logicalSinks: salvageCarSinks, carIds: [...salvagedCarIds].sort(),
      issues: salvageGuardIssues.sort() });
  const carsHeld = await one(pool, 'SELECT COUNT(*) s FROM cars');
  const boosts = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='gta' AND outcome='success'");
  const melts = await one(pool, "SELECT COUNT(*) s FROM transactions WHERE reason='melt' AND currency='ammo' AND character_id IS NOT NULL");
  const fences = await one(pool, "SELECT COUNT(*) s FROM transactions WHERE reason='fence'");
  const deaths = (await pool.query("SELECT props FROM telemetry WHERE event='death'")).rows;
  const deathCars = deaths.reduce((a, r) => a + (JSON.parse(r.props).cars || 0), 0);
  // STREET WAR step two (residents-as-marks): a RESIDENT's spawn car is a second, explicitly
  // counted faucet (an rng_audit 'npc:car' grant row per car — the boost-counting mechanism), and
  // its retirement the matching sink (a retire row per car deleted). A resident KILLED by a player
  // goes through the ordinary runEstate, so the death telemetry term already covers that exit; a
  // STOLEN resident car just changes hands (rows conserve). PvP theft itself moves rows, never counts.
  const npcCarGrants = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='npc:car' AND outcome='grant'");
  const npcCarRetires = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='npc:car' AND outcome='retire'");
  push('car conservation', carsHeld,
    boosts + npcCarGrants - melts - fences - deathCars - npcCarRetires - salvageCarSinks, 0,
    { salvageCarSinks });

  // (f) CONTRABAND & AMMO: characters + exchange escrow (+ the family armories);
  // ammo starts at 25/character, crates at 0.
  for (const cur of ['cb', 'ammo']) {
    const held = await one(pool, `SELECT COALESCE(SUM(${cur}),0) s FROM characters`);
    const inEscrow = await one(pool, `SELECT COALESCE(SUM(qty),0) s FROM listings WHERE item_kind='${cur}'`);
    const banked = cur === 'ammo' ? await one(pool, 'SELECT COALESCE(SUM(ammo_bank),0) s FROM gangs') : 0;
    const ledgered = await sum(pool, `currency='${cur}'`);
    const start = cur === 'ammo' ? 25 * charCount : 0;
    push(`${cur} conservation`, held + inEscrow + banked, start + ledgered);
  }

  // (f2) CONVOY INSURANCE POOL (step two): a zero-sum cash bucket — premiums in
  // ('convoy:insure', negative character rows), pool-capped payouts out ('convoy:payout').
  const insurancePool = await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM convoy_insurance');
  const premiumsIn = -(await sum(pool, "currency='cash' AND reason='convoy:insure'"));
  const payoutsOut = await sum(pool, "currency='cash' AND reason='convoy:payout'");
  push('convoy insurance pool', insurancePool, premiumsIn - payoutsOut);

  // (f3) BLACK MARKET ESCROW: standing bids on live listings PLUS un-filled buy-order balances
  // (step two: qty×price of live orders) == posted ('market:bid' + 'market:order') − refunds −
  // seller nets ('market:sale' + 'market:fill') − takes (NULL 'market:take': half street tax +
  // half burn) − dead-poster burns (NULL 'market:death'). The 'market:list' fee is a plain
  // sink — NOT in here. Order balances summed in JS (pg-mem SUM over an expression is dicey).
  const bidEscrow = await one(pool,
    "SELECT COALESCE(SUM(bid),0) s FROM market_listings WHERE status='live' AND bidder IS NOT NULL");
  const orderRows = (await pool.query(
    "SELECT qty, price FROM market_listings WHERE status='live' AND kind='order'")).rows;
  const orderEscrow = orderRows.reduce((a, r) => a + Number(r.qty) * Number(r.price), 0);
  const mPosted = -(await sum(pool, "currency='cash' AND reason IN ('market:bid','market:order')"));
  const mRefunded = await sum(pool, "currency='cash' AND reason='market:refund'");
  const mSales = await sum(pool, "currency='cash' AND reason IN ('market:sale','market:fill')");
  const mTakes = -(await sum(pool, "currency='cash' AND reason='market:take'"));
  const mDead = -(await sum(pool, "currency='cash' AND reason='market:death'"));
  // audit #1: a fire-kill LOOTS CASH_LOOT_RATE of the victim's live order escrow — the killer's
  // matching +row is a `whack:loot` credit (in check (a)); this NULL-char `market:loot` row is
  // the escrow-side outflow (the rest of the looted order burns as market:death). Net 0.
  const mLoot = -(await sum(pool, "currency='cash' AND reason='market:loot'"));
  push('market escrow', bidEscrow + orderEscrow, mPosted - mRefunded - mSales - mTakes - mDead - mLoot);
  const deliveryRows = (await pool.query("SELECT * FROM delivery_commitments WHERE status='accepted' AND deadline>now()")).rows;
  const deliveryOrders = (await pool.query("SELECT id,qty,price,seller_character,depot_id,good_id,district,status,expires_at FROM market_listings WHERE kind='order'")).rows;
  for (const id of [...new Set(deliveryRows.map((c) => c.order_id))]) {
    const contracts = deliveryRows.filter((c) => c.order_id === id), order = deliveryOrders.find((o) => o.id === id);
    const reserved = contracts.reduce((n, c) => n + Number(c.remaining), 0);
    push(`delivery capacity:${id}`, Math.max(0, reserved - Number(order?.qty || 0)), 0, 0);
    const mismatch = contracts.filter((c) => !order || order.status !== 'live' || order.depot_id !== c.depot_id
      || order.seller_character !== c.buyer_character || order.good_id !== c.good_id || order.district !== c.district
      || Number(order.price) !== Number(c.unit_price) || new Date(c.deadline) > new Date(order.expires_at)
      || Number(c.spent) > Number(c.spend_limit)).length;
    push(`delivery terms:${id}`, mismatch, 0, 0);
  }

  // Pilot business custody is independently journaled. Cash funding/withdrawals and
  // customer receipts must also reconcile with the existing character ledger.
  const depots = (await pool.query('SELECT id,owner_character,treasury,stock,stock_cost FROM business_depots')).rows;
  const depotJournal = (await pool.query('SELECT id,depot_id,reason,cash_delta,stock_delta,cost_delta,expense,customer_character,lease_id,lease_stock_delta,lease_stock_after,lease_sequence,source_journal_id,franchise_license_id FROM business_depot_journal')).rows;
  const franchiseLicenses = (await pool.query('SELECT * FROM depot_brand_licenses')).rows;
  const warehouseLeases = (await pool.query('SELECT * FROM business_warehouse_leases')).rows;
  const warehouseNow = Date.now();
  const depotOrders = (await pool.query("SELECT depot_id,qty,filled_qty,status FROM market_listings WHERE depot_id IS NOT NULL AND (status='live' OR filled_qty>0)")).rows;
  for (const depot of depots) {
    const entries = depotJournal.filter((entry) => entry.depot_id === depot.id);
    for (const [column, delta] of [['treasury', 'cash_delta'], ['stock', 'stock_delta'], ['stock_cost', 'cost_delta']])
      push(`depot ${column}:${depot.id}`, Number(depot[column]), entries.reduce((n, entry) => n + Number(entry[delta]), 0), 0);
    const promised = Number(depot.stock) + depotOrders.filter((order) => order.depot_id === depot.id)
      .reduce((n, order) => n + Number(order.filled_qty) + (order.status === 'live' ? Number(order.qty) : 0), 0);
    const warehouseReserved = warehouseLeases.filter(l => l.depot_id === depot.id)
      .reduce((n, l) => n + (l.status === 'active' && new Date(l.expires_at).getTime() > warehouseNow
        ? Number(l.units) : ['active', 'landlord_closed'].includes(l.status) ? Number(l.held_qty) : 0), 0);
    push(`depot capacity:${depot.id}`, Math.max(0, promised + warehouseReserved - 40), 0, 0);
  }
  const depotCash = (reason) => depotJournal.filter((entry) => entry.reason === reason).reduce((n, entry) => n + Number(entry.cash_delta), 0);
  push('depot funding', depotCash('fund'), -(await sum(pool, "currency='cash' AND reason='depot:fund' AND character_id IS NOT NULL")), 0);
  push('depot withdrawals', -depotCash('withdraw'), await sum(pool, "currency='cash' AND reason='depot:withdraw' AND character_id IS NOT NULL"), 0);
  push('depot sales', depotCash('sale'), -(await sum(pool, "currency='cash' AND reason='depot:buy'")) + await sum(pool, "currency='cash' AND reason='depot:take'"), 0);
  push('franchise royalty conservation', -depotCash('royalty_expense'), depotCash('royalty_income'), 0);
  const royaltyEntries = depotJournal.filter(j => j.franchise_license_id || j.source_journal_id || ['royalty_expense', 'royalty_income'].includes(j.reason));
  let royaltyFaults = 0;
  const royaltySources = new Map();
  for (const j of royaltyEntries) {
    if (!j.franchise_license_id || !j.source_journal_id || !['royalty_expense', 'royalty_income'].includes(j.reason)) royaltyFaults++;
    const sourceLicenses = royaltySources.get(j.source_journal_id) || new Set();
    sourceLicenses.add(j.franchise_license_id); royaltySources.set(j.source_journal_id, sourceLicenses);
    if (!franchiseLicenses.some(l => l.id === j.franchise_license_id)) royaltyFaults++;
  }
  royaltyFaults += [...royaltySources.values()].filter(ids => ids.size !== 1).length;
  for (const license of franchiseLicenses) {
    const entries = royaltyEntries.filter(j => j.franchise_license_id === license.id);
    let earned = 0, paid = 0;
    for (const sourceId of new Set(entries.map(j => j.source_journal_id))) {
      const pair = entries.filter(j => j.source_journal_id === sourceId);
      const debit = pair.find(j => j.reason === 'royalty_expense'), credit = pair.find(j => j.reason === 'royalty_income');
      const sale = depotJournal.find(j => j.id === sourceId);
      if (pair.length !== 2 || !debit || !credit || !sale || sale.reason !== 'sale' || sale.depot_id !== license.operator_depot_id
          || !sale.customer_character || Number(sale.cash_delta) <= 0 || Number(sale.stock_delta) >= 0
          || debit.depot_id !== license.operator_depot_id || credit.depot_id !== license.recipient_depot_id
          || Number(credit.cash_delta) < 0 || Number(debit.cash_delta) !== -Number(credit.cash_delta)
          || Number(debit.expense) !== Number(credit.cash_delta) || Number(credit.expense) !== 0
          || pair.some(j => Number(j.stock_delta) !== 0 || Number(j.cost_delta) !== 0)) royaltyFaults++;
      if (sale?.reason === 'sale') earned += Number(sale.cash_delta);
      if (credit) paid += Number(credit.cash_delta);
    }
    if (!depots.some(d => d.id === license.operator_depot_id && d.owner_character === license.operator_character)
        || !depots.some(d => d.id === license.recipient_depot_id && d.owner_character === license.licensor_character)) royaltyFaults++;
    push(`franchise paid:${license.id}`, Number(license.paid), paid, 0);
    push(`franchise earned:${license.id}`, Number(license.earned_net), earned, 0);
    const expected = Number(BigInt(earned) * BigInt(license.royalty_bps) / 10000n);
    push(`franchise rounding:${license.id}`, paid, Math.min(Number(license.royalty_cap), expected), 0);
  }
  push('franchise royalty provenance', royaltyFaults, 0, 0);
  push('depot procurement', -depotCash('restock_escrow'), -(await sum(pool, "currency='cash' AND reason='market:order' AND character_id IS NULL AND (counterparty IS NULL OR counterparty NOT IN (SELECT id FROM buyer_cooperatives))")), 0);
  push('depot refunds', depotCash('restock_refund'), await sum(pool, "currency='cash' AND reason='market:refund' AND character_id IS NULL AND (counterparty IS NULL OR counterparty NOT IN (SELECT id FROM buyer_cooperatives))"), 0);
  push('depot listing fees', -depotCash('restock_fee'), -(await sum(pool, "currency='cash' AND reason='market:list' AND character_id IS NULL AND (counterparty IS NULL OR counterparty NOT IN (SELECT id FROM buyer_cooperatives))")), 0);
  push('depot death burn', -depotCash('death'), -(await sum(pool, "currency='cash' AND reason='depot:death'")), 0);
  push('warehouse rent ledger', depotCash('warehouse_rent'), -(await sum(pool, "currency='cash' AND reason='warehouse:rent'")), 0);
  push('warehouse journal ownership', depotJournal.filter(j => j.lease_id ? !warehouseLeases.some(l =>
    l.id === j.lease_id && l.depot_id === j.depot_id && l.tenant_character === j.customer_character)
    : Number(j.lease_stock_delta) !== 0 || j.lease_stock_after !== null || j.lease_sequence !== null).length, 0, 0);
  const warehousePayments = (await pool.query("SELECT character_id,counterparty,amount FROM transactions WHERE currency='cash' AND reason='warehouse:rent'")).rows;
  const rentalPairs = new Map();
  for (const row of depotJournal.filter(j => j.reason === 'warehouse_rent')) {
    const key = JSON.stringify([row.customer_character, row.depot_id]);
    const pair = rentalPairs.get(key) || { receipts: 0, debits: 0 };
    pair.receipts += Number(row.cash_delta); rentalPairs.set(key, pair);
  }
  for (const row of warehousePayments) {
    const key = JSON.stringify([row.character_id, row.counterparty]);
    const pair = rentalPairs.get(key) || { receipts: 0, debits: 0 };
    pair.debits -= Number(row.amount); rentalPairs.set(key, pair);
  }
  for (const [key, pair] of rentalPairs) push(`warehouse rent pairing:${key}`, pair.receipts, pair.debits, 0);
  for (const lease of warehouseLeases) {
    const entries = depotJournal.filter(j => j.lease_id === lease.id).sort((a, b) => Number(a.lease_sequence) - Number(b.lease_sequence));
    const rent = entries.filter(j => j.reason === 'warehouse_rent');
    push(`warehouse rent event:${lease.id}`, rent.length, 1, 0);
    push(`warehouse rent terms:${lease.id}`, rent.reduce((n, j) => n + Number(j.cash_delta), 0), Number(lease.fee_cash), 0);
    push(`warehouse custody:${lease.id}`, Number(lease.held_qty), entries.reduce((n, j) => n + Number(j.lease_stock_delta), 0), 0);
    push(`warehouse landlord:${lease.id}`, depots.some(d => d.id === lease.depot_id && d.owner_character === lease.landlord_character) ? 0 : 1, 0, 0);
    let held = 0, discontinuities = 0;
    for (const [index, entry] of entries.entries()) {
      held += Number(entry.lease_stock_delta);
      if (Number(entry.lease_sequence) !== index + 1 || held < 0 || held > Number(lease.units)
          || (Number(entry.lease_stock_delta) !== 0 && entry.lease_stock_after === null)
          || (entry.lease_stock_after !== null && Number(entry.lease_stock_after) !== held)
          || (index === 0 && entry.reason !== 'warehouse_rent')) discontinuities++;
    }
    push(`warehouse custody sequence:${lease.id}`, discontinuities, 0, 0);
  }
  const policyRows = (await pool.query('SELECT id,spent,max_spend FROM business_operating_policies')).rows;
  const policyJournal = (await pool.query("SELECT policy_id,cash_delta FROM business_depot_journal WHERE policy_id IS NOT NULL AND reason IN ('restock_escrow','restock_fee')")).rows;
  for (const policy of policyRows) {
    push(`operating policy spend:${policy.id}`, Number(policy.spent), -policyJournal.filter((j) => j.policy_id === policy.id)
      .reduce((n, j) => n + Number(j.cash_delta), 0), 0);
    push(`operating policy budget:${policy.id}`, Math.max(0, Number(policy.spent) - Number(policy.max_spend)), 0, 0);
  }

  const coverageEscrow = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM logistics_coverage_policies');
  push('logistics coverage escrow', coverageEscrow, -(await sum(pool, "currency='cash' AND reason LIKE 'coverage:%'")), 0);
  push('logistics coverage bindings', await logisticsCoverageFaults(pool), 0, 0);
  const employment = await employmentCashInvariant(pool);
  push('game employment escrow', employment.actual, employment.expected, 0);
  push('game employment loot ledger', employment.lootedCash, employment.lootedCash - employment.lootDelta, 0);
  const workflows = await runCompanyWorkflowInvariants(pool);
  push('company workflow provenance', workflows.issues.length, 0, 0, { issues: workflows.issues });
  const premises = await commercialPremisesInvariant(pool);
  push(premises.name, premises.defects.length, 0, 0, { defects: premises.defects });
  const bankPortfolios = await runCompanyBankPortfolioInvariants(pool);
  push('company bank portfolio authority and lifetime budget', bankPortfolios.issues.length, 0, 0, { issues: bankPortfolios.issues });
  const hubs = await logisticsHubInvariant(pool);
  push(hubs.name, hubs.defects.length, 0, 0, { defects: hubs.defects });
  const cooperatives = await runBuyerCooperativeInvariants(pool);
  const cooperativeFunding = -(await sum(pool, "currency='cash' AND character_id IS NOT NULL AND reason IN ('buyer_cooperative:fund','buyer_cooperative:refund')"));
  const cooperativeMarket = await sum(pool, "currency='cash' AND character_id IS NULL AND reason IN ('market:order','market:list','market:refund') AND counterparty IN (SELECT id FROM buyer_cooperatives)");
  const cooperativeDeath = await sum(pool, "currency='cash' AND character_id IS NULL AND reason IN ('buyer_cooperative:death_cash','buyer_cooperative:loot_cash')");
  push('buyer cooperative cash custody', cooperatives.cashEscrow, cooperativeFunding + cooperativeMarket + cooperativeDeath, 0);
  const cooperativeCapturedGin = await one(pool, "SELECT COALESCE(SUM(gin_delta),0) s FROM buyer_cooperative_journal WHERE kind='settle'");
  const cooperativeClaimedGin = await sum(pool, "currency='gin' AND reason='buyer_cooperative:claim'");
  const cooperativeDeathGin = await sum(pool, "currency='gin' AND reason='buyer_cooperative:death_gin'");
  push('buyer cooperative GIN custody', cooperatives.ginEscrow, cooperativeCapturedGin - cooperativeClaimedGin + cooperativeDeathGin, 0);
  push('buyer cooperative settlement provenance', cooperatives.issues.length, 0, 0, { issues: cooperatives.issues });
  push('strategy license transfers', 0, await sum(pool, "currency='cash' AND reason LIKE 'strategy:%'"), 0);
  const equipmentIssues = await collectItemConditionIssues(pool);
  push('physical equipment condition provenance', equipmentIssues.length, 0, 0, { issues: equipmentIssues });
  const courierReserve = await one(pool, 'SELECT COALESCE(SUM(reserved_cash),0) s FROM multi_hop_couriers');
  const courierNet = await sum(pool, "currency='cash' AND reason IN ('multi_hop_courier:reserve','multi_hop_courier:fee','multi_hop_courier:refund')");
  push('multi-hop courier reserved fees', courierReserve, -courierNet, 0);
  const courierIssues = await collectMultiHopCourierIssues(pool);
  push('multi-hop courier custody and fee source', courierIssues.length, 0, 0, { issues: courierIssues });
  const vault = await customerVaultAccounting(pool);
  push('customer vault reserved custody', vault.reserve, -vault.ledgerDelta, 0);
  push('customer vault canonical funding', vault.issues.length, 0, 0, { issues: vault.issues });
  const rentalDeposits = await one(pool, 'SELECT COALESCE(SUM(deposit_remaining),0) s FROM equipment_rental_leases');
  const rentalFunding = -(await sum(pool, "currency='cash' AND reason IN ('equipment_rental:deposit','equipment_rental:deposit_refund')"));
  const rentalBurn = await sum(pool, "currency='cash' AND reason='equipment_rental:deposit_burn'");
  push('equipment rental deposit custody', rentalDeposits, rentalFunding + rentalBurn, 0);
  push('equipment rental rent transfers', 0, await sum(pool, "currency='cash' AND reason IN ('equipment_rental:rent_pay','equipment_rental:rent_receive')"), 0);
  const rentalIssues = await collectEquipmentRentalIssues(pool);
  push('equipment rental physical title', rentalIssues.length, 0, 0, { issues: rentalIssues });
  push('equipment maintenance transfers', 0, await sum(pool, "currency='cash' AND reason IN ('maintenance:pay','maintenance:receive')"), 0);
  const equipmentInsuranceEscrow = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM equipment_insurance_policies');
  const equipmentInsuranceReserve = -(await sum(pool, "currency='cash' AND reason='equipment_insurance:reserve'"));
  const equipmentInsurancePaid = await sum(pool, "currency='cash' AND reason IN ('equipment_insurance:claim','equipment_insurance:refund')");
  const equipmentInsuranceBurned = await sum(pool, "currency='cash' AND reason IN ('equipment_insurance:burn','death:equipment_insurance')");
  push('equipment insurance reserved cash', equipmentInsuranceEscrow, equipmentInsuranceReserve - equipmentInsurancePaid + equipmentInsuranceBurned, 0);
  push('equipment insurance premium transfers', 0, await sum(pool, "currency='cash' AND reason IN ('equipment_insurance:premium_pay','equipment_insurance:premium_receive')"), 0);
  const equipmentInsuranceIssues = await collectEquipmentInsuranceIssues(pool);
  push('equipment insurance original loss bindings', equipmentInsuranceIssues.length, 0, 0, { issues: equipmentInsuranceIssues });
  const barterIssues = await collectAtomicBarterIssues(pool);
  push('atomic barter canonical two-item bindings', barterIssues.length, 0, 0, { issues: barterIssues });
  const relocationIssues=await collectBusinessRelocationIssues(pool);
  push('business relocation history',relocationIssues.length,0,0,{issues:relocationIssues});
  const crossDockIssues = await collectCrossDockIssues(pool);
  push('cross docking canonical source and handoff history', crossDockIssues.length, 0, 0, {issues:crossDockIssues});
  const productionSlotIssues = await collectProductionSlotIssues(pool);
  push('production slot canonical reservation history', productionSlotIssues.length, 0, 0, {issues:productionSlotIssues});
  const floorIssues=await (await import('./workshopfloor.js')).collectWorkshopFloorIssues(pool);
  push('workshop floor source and allocation history',floorIssues.length,0,0,{issues:floorIssues});
  const saleAttributionReserve = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM sale_attribution_campaigns');
  const saleAttributionNet = await sum(pool, "currency='cash' AND reason IN ('sale_attribution:reserve','sale_attribution:commission','sale_attribution:refund')");
  push('sale attribution merchant cash reserve', saleAttributionReserve, -saleAttributionNet, 0);
  const saleAttributionIssues = await collectSaleAttributionIssues(pool);
  push('sale attribution completed sale and consent bindings', saleAttributionIssues.length, 0, 0, {issues:saleAttributionIssues});
  const loyaltyIssues = await collectMerchantLoyaltyIssues(pool);
  push('merchant loyalty original purchase bindings', loyaltyIssues.length, 0, 0, {issues:loyaltyIssues});
  const basketIssues = await collectShoppingBasketIssues(pool);
  push('shopping basket canonical sale bindings', basketIssues.length, 0, 0, {issues:basketIssues});
  const eventReserve = await one(pool, 'SELECT COALESCE(SUM(remaining_cash),0) s FROM event_markets');
  const eventNet = await sum(pool, "currency='cash' AND reason IN ('event_market:reserve','event_market:reward','event_market:refund')");
  push('player funded event reserves', eventReserve, -eventNet, 0);
  const eventIssues = await collectEventMarketIssues(pool);
  push('player funded event history', eventIssues.length, 0, 0, {issues:eventIssues});
  const merchantReturnReserve = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM merchant_return_rights');
  const merchantReturnNet = await sum(pool, "currency='cash' AND reason IN ('merchant_return:reserve','merchant_return:payout','merchant_return:refund')");
  push('merchant return escrow', merchantReturnReserve, -merchantReturnNet, 0);
  const merchantReturnIssues = await collectMerchantReturnIssues(pool);
  push('merchant return canonical books', merchantReturnIssues.length, 0, 0, {issues:merchantReturnIssues});
  const recoveryIssues=await (await import('./equipmentrecoveryhistory.js')).collectEquipmentRecoveryIssues(pool);
  push('equipment recovery consumed UID and material history',recoveryIssues.length,0,0,{issues:recoveryIssues});
  const {manufacturingLicenseAccounting}=await import('./manufacturinglicensesinvariants.js');
  const manufacturingLicenseBooks=await manufacturingLicenseAccounting(pool);
  push('manufacturing license canonical royalty history',manufacturingLicenseBooks.issues.length+Math.abs(manufacturingLicenseBooks.royaltyNet),0,0,{issues:manufacturingLicenseBooks.issues});
  const pickingIssues = await collectPickingPackingIssues(pool);
  const pickingNet = await sum(pool, "currency='cash' AND reason IN ('picking_packing:pay','picking_packing:receive')");
  push('picking packing paid custody books', pickingIssues.length + Math.abs(pickingNet), 0, 0, { issues: pickingIssues, net: pickingNet });
  const layawayReserve = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM customer_layaways');
  const layawayNet = await sum(pool, "currency='cash' AND reason IN ('customer_layaway:reserve','customer_layaway:proceeds','customer_layaway:refund')");
  push('customer layaway reserved cash', layawayReserve, -layawayNet, 0);
  const layawayIssues = await collectCustomerLayawayIssues(pool);
  push('customer layaway source history', layawayIssues.length, 0, 0);
  const commissionReserve = await one(pool, 'SELECT COALESCE(SUM(fee_remaining),0) s FROM commissioned_crafting_contracts');
  const commissionNet = await sum(pool, "currency='cash' AND reason IN ('commissioned_crafting:reserve','commissioned_crafting:fee','commissioned_crafting:refund')");
  push('commissioned crafting reserved fee', commissionReserve, -commissionNet, 0);
  const commissionIssues = await collectCommissionedCraftingIssues(pool);
  push('commissioned crafting canonical sources', commissionIssues.length, 0, 0, { issues: commissionIssues });
  const freightIssues = await collectFreightHistoryIssues(pool);
  push('freight metadata history bindings', freightIssues.length, 0, 0, { issues: freightIssues });
  const mobileShopIssues = await collectMobileShopIssues(pool);
  push('mobile shop canonical source/history', mobileShopIssues.length, 0, 0, { issues: mobileShopIssues });
  const consignmentIssues = await collectConsignmentIssues(pool);
  const consignmentNet = await sum(pool, "currency='cash' AND reason IN ('consignment:purchase','consignment:proceeds','consignment:host_fee')");
  push('consignment sale books', consignmentIssues.length + Math.abs(consignmentNet), 0, 0, { issues: consignmentIssues, net: consignmentNet });
  const territoryIssues = await collectTerritoryEconomicsIssues(pool);
  push('territory economics source and tribute bindings', territoryIssues.length, 0, 0, { issues: territoryIssues });
  const subscriptionEscrow = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM service_subscriptions');
  const subscriptionFunding = -(await sum(pool, "currency='cash' AND reason IN ('subscription:reserve','subscription:release','subscription:refund')"));
  const subscriptionBurn = await sum(pool, "currency='cash' AND reason='death:subscription'");
  push('service subscription cash custody', subscriptionEscrow, subscriptionFunding + subscriptionBurn, 0);
  const subscriptionIssues = await collectServiceSubscriptionIssues(pool);
  push('service subscription repair bindings', subscriptionIssues.length, 0, 0, { issues: subscriptionIssues });
  const trainingEscrow = await one(pool, 'SELECT COALESCE(SUM(escrow_cash),0) s FROM worker_training_courses');
  const trainingFunding = -(await sum(pool, "currency='cash' AND reason IN ('worker_training:reserve','worker_training:wage','worker_training:refund')"));
  const trainingBurn = await sum(pool, "currency='cash' AND reason='death:worker_training'");
  push('worker training cash custody', trainingEscrow, trainingFunding + trainingBurn, 0);
  const trainingIssues = await collectWorkerTrainingIssues(pool);
  push('worker training canonical source', trainingIssues.length, 0, 0, { issues: trainingIssues });
  push('partnership capital transfers', 0, await sum(pool, "currency='cash' AND reason IN ('business_partnership:fund:pay','business_partnership:fund:receive')"), 0);
  push('partnership profit transfers', 0, await sum(pool, "currency='cash' AND reason IN ('business_partnership:profit:pay','business_partnership:profit:receive')"), 0);
  const intelligenceBooks = await economicIntelligenceTransferBooks(pool);
  push('economic intelligence transfers', 0, await sum(pool, "currency='cash' AND reason IN ('economic_intelligence:pay','economic_intelligence:receive')"), 0);
  push('economic intelligence paired provenance', intelligenceBooks.status === 'reconciled' ? 0 : 1, 0, 0, { source: intelligenceBooks });
  const labIssues = await collectStrategyLaboratoryIssues(pool);
  push('strategy laboratory canonical observations', labIssues.length, 0, 0, { issues: labIssues });
  push('company acquisition transfers', 0, await sum(pool, "currency='cash' AND reason IN ('company_acquisition:pay','company_acquisition:receive')"), 0);
  const restructuringIssues = await collectCompanyRestructuringIssues(pool);
  push('company restructuring canonical receipt books', restructuringIssues.length, 0, 0, { issues: restructuringIssues });
  const commercialHistoryIssues = await collectCommercialHistoryIssues(pool);
  push('commercial original source histories', commercialHistoryIssues.length, 0, 0, { issues: commercialHistoryIssues });
  const middleIssues = await collectMiddleFiveIssues(pool);
  push('company middle five source bindings', middleIssues.length, 0, 0, { issues: middleIssues });
  push('strategy license bindings', await strategyLicenseFaults(pool), 0, 0);
  push('company succession bindings', await companySuccessionFaults(pool), 0, 0);
  push('strategy league bindings', await strategyLeagueFaults(pool), 0, 0);

  // (f4) LOAN ESCROW (loan sharking): an OPEN offer holds the principal in escrow (the bounty-escrow
  // twin). escrow == offered − taken (escrow → borrower) − refunded (cancel/expiry) − deathBurned.
  // repay/collect are transfers (character rows, in check (a)); the vig is the only value that LEAVES
  // (a NULL-character sink → the pool, the market-take precedent).
  const loanEscrow = await one(pool, "SELECT COALESCE(SUM(principal),0) s FROM loans WHERE status='open'");
  const loanOffered = -(await sum(pool, "currency='cash' AND reason='loan:offer'"));
  const loanTaken = await sum(pool, "currency='cash' AND reason='loan:take'");
  const loanRefunded = await sum(pool, "currency='cash' AND reason='loan:refund'");
  const loanDeath = -(await sum(pool, "currency='cash' AND reason='loan:death'"));
  // audit (loot-proof vault): a fire-kill loots CASH_LOOT_RATE of the dead lender's OPEN escrow — the
  // killer's matching +row is a `whack:loot` credit (in check (a)); this NULL-char `loan:loot` row is
  // the escrow-side outflow (the rest of the escrow burns as loan:death). The market:loot precedent.
  const loanLoot = -(await sum(pool, "currency='cash' AND reason='loan:loot'"));
  push('loan escrow', loanEscrow, loanOffered - loanTaken - loanRefunded - loanDeath - loanLoot);

  // Advances add no cash bucket. Verify their consent/receipt binding to the
  // canonical debt; loan escrow and character cash still reconcile all value.
  const financeRequests = (await pool.query('SELECT * FROM delivery_loan_requests')).rows;
  const financeLoans = (await pool.query('SELECT * FROM loans')).rows;
  const financeCommitments = (await pool.query('SELECT * FROM delivery_commitments')).rows;
  let financeFaults = 0;
  for (const request of financeRequests) {
    try {
      const terms = deliveryFinanceTerms(request.terms), quote = request.quote;
      const loan = financeLoans.find(row => row.id === request.loan_id);
      const commitment = financeCommitments.find(row => row.id === request.commitment_id);
      const owed = loanOwed(terms.principal, terms.rate), gross = quote.quantity * quote.unitPrice;
      if (quote.eligible !== true || quote.good !== 'gin' || !Number.isSafeInteger(quote.quantity) || quote.quantity < 1 || quote.quantity > 40
          || !Number.isSafeInteger(quote.unitPrice) || quote.unitPrice < 50 || quote.unitPrice > 1000000
          || !Number.isSafeInteger(quote.takeBps) || quote.takeBps < 0 || quote.takeBps > 10000
          || quote.gross !== gross || quote.take !== Math.ceil(gross * quote.takeBps / 10000)
          || quote.fullSettlementNet !== gross - quote.take || quote.fullSettlementNet < owed
          || quote.owed !== owed || quote.vig !== loanVig(owed)
          || quote.projectedLenderReceipt !== owed - loanVig(owed)
          || quote.projectedCashRemainder !== quote.fullSettlementNet - owed) throw new Error('quote');
      if (terms.supplierId !== request.supplier_character || terms.lenderId !== request.requested_lender_character
          || terms.commitmentId !== request.commitment_id || quote.supplierId !== terms.supplierId
          || quote.lenderId !== terms.lenderId || quote.commitmentId !== terms.commitmentId
          || quote.buyerId !== request.buyer_character || quote.orderId !== request.order_id
          || quote.principal !== terms.principal || quote.rate !== terms.rate || quote.hours !== terms.hours
          || quote.fundsReserved !== false || quote.guaranteedIncome !== false) throw new Error('binding');
      if (commitment && (commitment.order_id !== request.order_id || commitment.supplier_character !== request.supplier_character
          || commitment.buyer_character !== request.buyer_character || Number(commitment.quantity) !== quote.quantity
          || Number(commitment.unit_price) !== quote.unitPrice || Number(commitment.take_bps) !== quote.takeBps)) throw new Error('commitment');
      if (loan && (Number(loan.principal) !== terms.principal || Number(loan.rate) !== terms.rate
          || Number(loan.hours) !== terms.hours || Number(loan.collateral_min) !== 0 || Number(loan.collateral_omr) !== 0
          || loan.collateral_car || (loan.status === 'open' && loan.offered_to !== request.supplier_character)
          || (loan.borrower_character && loan.borrower_character !== request.supplier_character))) throw new Error('debt');
      if (loan && ((request.state === 'offered' && loan.status === 'active')
          || (request.state === 'active' && loan.status === 'open')
          || (request.state === 'closed' && ['open', 'active'].includes(loan.status)))) throw new Error('state');
      if (request.state === 'settled') {
        const { delivery, repayment } = request.settlement || {}, owed = loanOwed(terms.principal, terms.rate);
        if (!delivery || !repayment || delivery.delivered !== quote.quantity || delivery.earned !== quote.fullSettlementNet
            || delivery.earned < owed || repayment.paid !== owed || repayment.vig !== loanVig(owed)
            || repayment.toLender !== owed - loanVig(owed) || (loan && loan.status !== 'repaid')
            || (commitment && (commitment.status !== 'delivered' || Number(commitment.remaining) !== 0))) throw new Error('receipt');
      }
    } catch { financeFaults++; }
  }
  push('delivery finance bindings', financeFaults, 0, 0);

  // (f4b) Drop 5 (B) — THE $OMR PLEDGE ESCROW: active pledged $OMR == pledged in − returned − seized
  // − death-looted. Every pledge row is a single-leg transfer (the auction:bid shape): loan:pledge is
  // the borrower's negative debit into the row, the three exits are positive credits out of it
  // (return → borrower, seize → lender, loot → the killer's fire-kill cut). Exact-reason matches on
  // purpose — the cash-side loan:* reasons above must never leak in (currency scopes them anyway).
  const omrPledged = await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM loans WHERE status='active'")
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM collateral_loan_requests WHERE status='open'");
  const plIn = -(await sum(pool, "currency='omr' AND reason='loan:pledge'"));
  const plBack = await sum(pool, "currency='omr' AND reason='loan:pledge:return'");
  const plSeized = await sum(pool, "currency='omr' AND reason='loan:seize:omr'");
  const plLooted = await sum(pool, "currency='omr' AND reason='loan:pledge:loot'");
  push('loan omr pledge escrow', omrPledged, plIn - plBack - plSeized - plLooted, 0.001);

  // THE COMMUNITY DROP (G-3) — every `drop:claim` mint must be matched by a CLAIMED allocation row:
  // the dataset is the authority on what a wallet was owed, so a credit with no claimed row behind
  // it (or a claimed row whose credit never landed) trips the sweep. Zero-$OMR whitelist-only rows
  // claim without a ledger row and sum identically on both sides.
  const dropMinted = await sum(pool, "currency='omr' AND reason='drop:claim'");
  const dropClaimed = await one(pool, 'SELECT COALESCE(SUM(omr),0) s FROM drop_allocations WHERE claimed');
  push('drop claims ledgered', dropMinted, dropClaimed, 0.001);

  // (f4b) THE FAVOR ESCROW (Street Life step two) — the market-escrow twin. A player's posted pay
  // sits in the row, not a pocket, so the open pot must equal what was posted minus everything that
  // has left it: the runner's net, the house take carved from the pay (never minted on top), the
  // refunds (cancel/expiry) and — because parked liquid is never a loot-proof vault — a dead
  // poster's escrow split into the killer's cut (`favor:loot`, matched by a `whack:loot` credit in
  // check (a)) and the burn.
  const favorEscrow = await one(pool, "SELECT COALESCE(SUM(pay),0) s FROM favors WHERE status='open'");
  const fvPosted = -(await sum(pool, "currency='cash' AND reason='favor:post'"));
  const fvPaid = await sum(pool, "currency='cash' AND reason='favor:pay'");
  const fvTakes = -(await sum(pool, "currency='cash' AND reason='favor:take'"));
  const fvRefunded = await sum(pool, "currency='cash' AND reason='favor:refund'");
  const fvDeath = -(await sum(pool, "currency='cash' AND reason='favor:death'"));
  const fvLoot = -(await sum(pool, "currency='cash' AND reason='favor:loot'"));
  push('favor escrow', favorEscrow, fvPosted - fvPaid - fvTakes - fvRefunded - fvDeath - fvLoot);

  // Wave 7 §10.4 escrow checks: blood-money feud truces, municipal cash concessions, front B2B supply orders, convoy escorts, and port rendezvous handoffs.
  const feudEscrow = await one(pool, 'SELECT COALESCE(SUM(tribute_cash),0) s FROM feud_tribute_escrow');
  const feudPosted = -(await sum(pool, "currency='cash' AND reason='feud:escrow'"));
  const feudPaid = await sum(pool, "currency='cash' AND reason='feud:pay'");
  const feudTakes = -(await sum(pool, "currency='cash' AND reason='feud:take'"));
  const feudRefunded = await sum(pool, "currency='cash' AND reason='feud:refund'");
  const feudForfeited = -(await sum(pool, "currency='cash' AND reason='feud:forfeit'"));
  push('feud peace escrow', feudEscrow, feudPosted - feudPaid - feudTakes - feudRefunded - feudForfeited);

  const concEscrow = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM cash_auction_bids');
  const concBid = -(await sum(pool, "currency='cash' AND reason='concession:bid'"));
  const concRefund = await sum(pool, "currency='cash' AND reason='concession:refund'");
  const concWin = -(await sum(pool, "currency='cash' AND reason='concession:win'"));
  push('concession auction escrow', concEscrow, concBid - concRefund - concWin);

  const b2bEscrow = await one(pool, "SELECT COALESCE(SUM(price),0) s FROM business_b2b_orders WHERE status='open'");
  const b2bPosted = -(await sum(pool, "currency='cash' AND reason='b2b:post'"));
  const b2bPaid = await sum(pool, "currency='cash' AND reason='b2b:pay'");
  const b2bTakes = -(await sum(pool, "currency='cash' AND reason='b2b:take'"));
  const b2bRefunded = await sum(pool, "currency='cash' AND reason='b2b:refund'");
  push('b2b order escrow', b2bEscrow, b2bPosted - b2bPaid - b2bTakes - b2bRefunded);

  const ceEscrow = await one(pool, 'SELECT COALESCE(SUM(escort_reward),0) s FROM convoy_contracts');
  const cePosted = -(await sum(pool, "currency='cash' AND reason='convoy:escort:post'"));
  const cePaid = await sum(pool, "currency='cash' AND reason='convoy:escort:pay'");
  const ceTakes = -(await sum(pool, "currency='cash' AND reason='convoy:escort:take'"));
  const ceRefunded = await sum(pool, "currency='cash' AND reason='convoy:escort:refund'");
  const ceDeath = -(await sum(pool, "currency='cash' AND reason='convoy:escort:death'"));
  push('convoy escort escrow', ceEscrow, cePosted - cePaid - ceTakes - ceRefunded - ceDeath);

  const prEscrow = await one(pool, 'SELECT COALESCE(SUM(fee),0) s FROM port_rendezvous_offers');
  const prPosted = -(await sum(pool, "currency='cash' AND reason='port:rendezvous:escrow'"));
  const prPaid = await sum(pool, "currency='cash' AND reason='port:rendezvous:pay'");
  const prTakes = -(await sum(pool, "currency='cash' AND reason='port:rendezvous:take'"));
  const prRefunded = await sum(pool, "currency='cash' AND reason='port:rendezvous:refund'");
  const prDeath = -(await sum(pool, "currency='cash' AND reason='port:rendezvous:death'"));
  push('port rendezvous escrow', prEscrow, prPosted - prPaid - prTakes - prRefunded - prDeath);

  const intelForecasts = await intelForecastAccounting(pool);
  push('intel forecast escrow', intelForecasts.escrow, intelForecasts.expected, 0);
  push('intel forecast receipts', intelForecasts.invalid, 0, 0);

  // (f4c) THE TURF CONTEST ESCROW (the strategy package's sealed bid) — the market-escrow shape on
  // the family side. Every open stake sits in district_bids, not a treasury, so the open pot must
  // equal what was staked minus everything that has left it: the losers' kept share going home
  // ('turf:claim:refund') and everything that burns — the winner's whole stake (it becomes the
  // garrison) plus each loser's forfeited CONTEST_LOSS_BPS ('turf:claim:burn'). A family that
  // dissolves mid-contest burns its whole stake, which is the same term.
  const contestEscrow = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM district_bids');
  const claimStaked = -(await sum(pool, "currency='cash' AND reason='turf:claim'"));
  const claimHome = await sum(pool, "currency='cash' AND reason='turf:claim:refund'");
  const claimBurn = -(await sum(pool, "currency='cash' AND reason='turf:claim:burn'"));
  push('turf contest escrow', contestEscrow, claimStaked - claimHome - claimBurn);

  // (f4b) THE LOAN HOUSE (step 5 — the backed NPC lender): the window's pool == funded (mod, from the
  // confiscation pool) + the vig share + repayments + seizures − principal lent. Every flow is a
  // ledgered `loan:house:*` row; the house lends only what the pool holds (full-reserve — a dead
  // borrower's shortfall is eaten by the pool, bounded by what sinks already funded, NEVER a mint).
  const housePool = await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM loan_house');
  const houseFund = await sum(pool, "currency='cash' AND reason='loan:house:fund'");
  const houseVig = await sum(pool, "currency='cash' AND reason='loan:house:vig'");
  const houseRepay = -(await sum(pool, "currency='cash' AND reason='loan:house:repay'"));
  const houseSeize = -(await sum(pool, "currency='cash' AND reason='loan:house:seize'"));
  const houseTake = await sum(pool, "currency='cash' AND reason='loan:house:take'");
  push('loan house pool', housePool, houseFund + houseVig + houseRepay + houseSeize - houseTake);

  // (f6) BOXING BET ESCROW (the Fight Circuit step three — THE MAIN EVENT): CASH bets on a booked card sit
  // in escrow (the bounty/market/loan-escrow twin). escrow == posted ('boxing:bet') − winner payouts
  // ('boxing:bet:win': stake back + pro-rata cut) − refunds ('boxing:bet:refund': one-sided book / cancel)
  // − the winning manager's promoter purse ('boxing:purse:main') − the house vig (NULL 'boxing:bet:take':
  // half street tax + half burn) − dead-bettor burns (NULL 'boxing:bet:death'). recruit/train/fee/purse
  // (exhibition) and the PvP 'boxing:bout' transfer are check-(a) rows, NOT escrow — the exact-reason
  // matches below keep them out.
  const boxEscrow = await one(pool,
    "SELECT COALESCE(SUM(b.amount),0) s FROM boxing_bets b JOIN boxing_bouts o ON o.id=b.bout_id WHERE o.status='booked'");
  const boxPosted = -(await sum(pool, "currency='cash' AND reason='boxing:bet'"));
  const boxWins = await sum(pool, "currency='cash' AND reason='boxing:bet:win'");
  const boxRefunds = await sum(pool, "currency='cash' AND reason='boxing:bet:refund'");
  const boxPurse = await sum(pool, "currency='cash' AND reason='boxing:purse:main'");
  const boxTake = -(await sum(pool, "currency='cash' AND reason='boxing:bet:take'"));
  const boxDeath = -(await sum(pool, "currency='cash' AND reason='boxing:bet:death'"));
  push('boxing bet escrow', boxEscrow, boxPosted - boxWins - boxRefunds - boxPurse - boxTake - boxDeath);

  // (f5) THE DEN'S BOOK (econ pass — the mint-on-top fix): the house's realized-profit accumulator
  // and its tip-outs each mirror the ledger EXACTLY. profit == PvE stakes − PvE payouts; distributed
  // == street cuts (NULL `casino:take` rows) + rakeback. The profit CAP itself (distributions never
  // exceed profit net of open 600:1/dog-odds liability) is enforced at pay time (denAvailable) and
  // regression-tested — a later jackpot can legitimately drive lifetime profit below what was
  // already tipped out, so the cap is not an end-state identity; these two are.
  const denRow = (await pool.query('SELECT profit, distributed FROM den_volume WHERE id=1')).rows[0];
  if (denRow) {
    const denBets = -(await sum(pool, "currency='cash' AND reason LIKE 'casino:bet:%'"));
    const denWins = await sum(pool, "currency='cash' AND reason LIKE 'casino:win:%'");
    push('den profit', Number(denRow.profit), denBets - denWins);
    const denTakes = -(await sum(pool, "currency='cash' AND reason='casino:take'"));
    const denRake = await sum(pool, "currency='cash' AND reason='casino:rakeback'");
    push('den distributions', Number(denRow.distributed), denTakes + denRake);
  }

  // (f6) THE POKER TOURNAMENT escrow (the boxing-bet-escrow twin, den step four): the pool held on
  // OPEN tournaments == buy-ins posted − prizes won − the house take (NULL 'casino:tourney:take':
  // half street tax + half burn) − refunds (a short field) − dead-entrant burns (NULL
  // 'casino:tourney:death'). These exact-reason matches sit UNDER the 'casino:bet:%'/'casino:win:%'
  // den-profit LIKE patterns, so a tournament's buyin/win never touch the PvE house book.
  const trEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM poker_tournaments WHERE status='open'");
  const trPosted = -(await sum(pool, "currency='cash' AND reason='casino:tourney:buyin'"));
  const trWins = await sum(pool, "currency='cash' AND reason='casino:tourney:win'");
  const trRefunds = await sum(pool, "currency='cash' AND reason='casino:tourney:refund'");
  const trTake = -(await sum(pool, "currency='cash' AND reason='casino:tourney:take'"));
  const trDeath = -(await sum(pool, "currency='cash' AND reason='casino:tourney:death'"));
  push('poker tourney escrow', trEscrow, trPosted - trWins - trRefunds - trTake - trDeath);

  // RING POKER ESCROW (casino step five): THE TABLE IS AN ESCROW — cash crosses the boundary only
  // at sit (in), leave (out), the rake (out, half → street tax / half burns), and a dead player's
  // stack burn (out). Pots pay seat STACKS internally, so Σ stacks + Σ live pots reconciles exactly.
  const ringEscrow = await one(pool, 'SELECT COALESCE(SUM(stack),0) s FROM poker_ring_seats')
    + await one(pool, 'SELECT COALESCE(SUM(pot),0) s FROM poker_tables');
  const ringSit = -(await sum(pool, "currency='cash' AND reason='casino:ring:sit'"));
  const ringLeave = await sum(pool, "currency='cash' AND reason='casino:ring:leave'");
  const ringTake = -(await sum(pool, "currency='cash' AND reason='casino:ring:take'"));
  const ringDeath = -(await sum(pool, "currency='cash' AND reason='casino:ring:death'"));
  push('ring poker escrow', ringEscrow, ringSit - ringLeave - ringTake - ringDeath);

  // (f7) THE GRAND PRIX escrow (the poker-tourney twin, street-races step three): the pool held on OPEN
  // grand prix == buy-ins posted − prizes won − refunds (a short grid) − the house take (NULL
  // 'race:gp:take': half street tax + half burn) − dead-entrant burns (NULL 'race:gp:death'). All ride
  // the 'race:' cash vocabulary; a pure competitive REDISTRIBUTION (no new faucet — unlike the PvE purse).
  const gpEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM grand_prix WHERE status='open'");
  const gpPosted = -(await sum(pool, "currency='cash' AND reason='race:gp:buyin'"));
  const gpWins = await sum(pool, "currency='cash' AND reason='race:gp:win'");
  const gpRefunds = await sum(pool, "currency='cash' AND reason='race:gp:refund'");
  const gpTake = -(await sum(pool, "currency='cash' AND reason='race:gp:take'"));
  const gpDeath = -(await sum(pool, "currency='cash' AND reason='race:gp:death'"));
  push('grand prix escrow', gpEscrow, gpPosted - gpWins - gpRefunds - gpTake - gpDeath);

  // (f8) THE STAKES escrow (the grand-prix twin, Stable step two): the pool held on OPEN stakes races ==
  // buy-ins posted − prizes won − refunds − the house take (NULL 'stable:stakes:take') − dead-entrant
  // burns (NULL 'stable:stakes:death'). All ride the 'stable:' cash vocabulary; a pure REDISTRIBUTION.
  const skEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM stakes_races WHERE status='open'");
  const skPosted = -(await sum(pool, "currency='cash' AND reason='stable:stakes:buyin'"));
  const skWins = await sum(pool, "currency='cash' AND reason='stable:stakes:win'");
  const skRefunds = await sum(pool, "currency='cash' AND reason='stable:stakes:refund'");
  const skTake = -(await sum(pool, "currency='cash' AND reason='stable:stakes:take'"));
  const skDeath = -(await sum(pool, "currency='cash' AND reason='stable:stakes:death'"));
  push('stakes escrow', skEscrow, skPosted - skWins - skRefunds - skTake - skDeath);

  // (f9) THE FUTURITY escrow (the boxing-bet-escrow twin, Track step four): the parimutuel BET pool held
  // on OPEN futurities == posted ('casino:futurity:bet') − winner payouts ('casino:futurity:win': stake
  // back + pro-rata cut) − refunds ('casino:futurity:refund': a scratched runner / one-sided book /
  // scrapped card) − the winning owner's promoter purse ('casino:futurity:purse') − the house vig (NULL
  // 'casino:futurity:take': half street tax + half burn) − dead-bettor burns (NULL 'casino:futurity:death').
  // The nomination fee ('casino:futurity:nom', a char'd sink → the buyback) is NOT escrow — a check-(a) row.
  // These exact-reason matches sit UNDER the den-book 'casino:bet:%'/'casino:win:%' LIKE patterns, so a
  // futurity never touches the PvE house book.
  const fuEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM futurities WHERE status='open'");
  const fuPosted = -(await sum(pool, "currency='cash' AND reason='casino:futurity:bet'"));
  const fuWins = await sum(pool, "currency='cash' AND reason='casino:futurity:win'");
  const fuRefunds = await sum(pool, "currency='cash' AND reason='casino:futurity:refund'");
  const fuPurse = await sum(pool, "currency='cash' AND reason='casino:futurity:purse'");
  const fuTake = -(await sum(pool, "currency='cash' AND reason='casino:futurity:take'"));
  const fuDeath = -(await sum(pool, "currency='cash' AND reason='casino:futurity:death'"));
  push('futurity escrow', fuEscrow, fuPosted - fuWins - fuRefunds - fuPurse - fuTake - fuDeath);

  // (f10) AGENT ACQUISITION — cash is a bounded faucet, not an escrow. Its authorization therefore
  // lives in explicit campaign/epoch budgets: every paid claim must match both the budget counters
  // and one dedicated ledger credit, and the worst-case configured claims must fit the reserve/cap.
  const acquisitionBudgets = (await pool.query('SELECT * FROM agent_acquisition_budgets')).rows;
  const acquisitionClaims = (await pool.query(
    `SELECT c.*, recruiter.agent_flag recruiter_agent, recruit.agent_flag recruit_agent
       FROM agent_referral_claims c
       LEFT JOIN account_persistent recruiter ON recruiter.account_id=c.recruiter_account
       LEFT JOIN account_persistent recruit ON recruit.account_id=c.recruit_account`,
  )).rows;
  const acquisitionIssues = [];
  for (const budget of acquisitionBudgets) {
    const paidClaims = acquisitionClaims.filter((claim) => claim.budget_id === budget.id && claim.state === 'paid');
    const claimAmount = paidClaims.reduce((total, claim) => total + Number(claim.amount), 0);
    const liabilityCap = Number(budget.liability_cap);
    const reserved = Number(budget.reserved);
    const paid = Number(budget.paid);
    const maxRecruits = Number(budget.max_recruits);
    const qualifiedCount = paidClaims.filter((claim) => claim.milestone === 'qualified_activation').length;
    const retainedCount = paidClaims.filter((claim) => claim.milestone === 'retained_collaborator').length;
    const worstCase = (Number(budget.qualified_cash) + Number(budget.retained_cash)) * maxRecruits;
    if (![liabilityCap, reserved, paid, maxRecruits, worstCase].every(Number.isSafeInteger)
      || liabilityCap < 1 || reserved < 1 || reserved > liabilityCap
      || paid < 0 || paid > reserved || claimAmount !== paid
      || qualifiedCount !== Number(budget.qualified_claims_paid)
      || retainedCount !== Number(budget.retained_claims_paid)
      || qualifiedCount > maxRecruits || retainedCount > maxRecruits || worstCase > reserved) {
      acquisitionIssues.push(`budget:${budget.id}`);
    }
  }
  for (const claim of acquisitionClaims) {
    const budgetExists = claim.budget_id == null
      || acquisitionBudgets.some((budget) => budget.id === claim.budget_id);
    if (!['held', 'paid'].includes(claim.state)
      || !claim.recruiter_agent || claim.recruit_agent
      || (claim.state === 'held' && Number(claim.amount) !== 0)
      || (claim.state === 'paid' && (Number(claim.amount) < 1 || !claim.budget_id))
      || !budgetExists) {
      acquisitionIssues.push(`claim:${claim.recruit_account}:${claim.milestone}`);
    }
  }
  push('agent acquisition budget accounting', acquisitionIssues.length, 0, 0, { issues: acquisitionIssues });
  const paidAgentClaims = acquisitionClaims
    .filter((claim) => claim.state === 'paid')
    .reduce((total, claim) => total + Number(claim.amount), 0);
  const agentReferralLedger = await sum(
    pool,
    "currency='cash' AND reason IN ('referral:agent_qualified','referral:agent_retained')",
  );
  push('agent referral claim ledger', paidAgentClaims, agentReferralLedger, 0);

  const openRetainerEscrow = await one(
    pool,
    "SELECT COALESCE(SUM(reward), 0) s FROM agent_retainers WHERE status IN ('open', 'accepted')",
  );
  const retainerEscrowLedger = -(await sum(
    pool,
    "currency='cash' AND reason IN ('syndicate:retainer:post','syndicate:retainer:pay','syndicate:retainer:cancel')",
  ));
  push('agent retainer escrow', openRetainerEscrow, retainerEscrowLedger, 0);

  // PHASE 1 WORLD-GRAPH INVENTORY. These are deliberately ledger identities, not row-shape
  // assertions. The schema prevents negative stacks and duplicate item IDs; this reconciles the
  // live custody rows against the append-only mutation history so a direct write, missing event, or
  // one-way escrow transition is loud even when every individual row still satisfies its CHECKs.
  const stackRows = (await pool.query(
    `SELECT owner_scope,owner_id,template_id,quality,SUM(quantity) quantity
       FROM item_stacks GROUP BY owner_scope,owner_id,template_id,quality`,
  )).rows;
  const stackEvents = (await pool.query(
    `SELECT event_kind,template_id,quality,quantity_delta,
            from_owner_scope,from_owner_id,to_owner_scope,to_owner_id
       FROM item_events WHERE event_kind IN ('stack_granted','stack_consumed')`,
  )).rows;
  // Opaque ids and template ids may themselves contain colons, so a delimited string is not a
  // collision-free ledger key. JSON's tuple encoding preserves all four identity boundaries.
  const stackKey = (scope, id, template, quality) => JSON.stringify([
    scope, id, template, quality,
  ]);
  const heldStacks = new Map(stackRows.map((row) => [
    stackKey(row.owner_scope, row.owner_id, row.template_id, row.quality), Number(row.quantity),
  ]));
  const eventStacks = new Map();
  for (const event of stackEvents) {
    const grant = event.event_kind === 'stack_granted';
    const key = stackKey(
      grant ? event.to_owner_scope : event.from_owner_scope,
      grant ? event.to_owner_id : event.from_owner_id,
      event.template_id,
      event.quality,
    );
    eventStacks.set(key, (eventStacks.get(key) || 0) + Number(event.quantity_delta));
  }
  const stackIssues = [...new Set([...heldStacks.keys(), ...eventStacks.keys()])]
    .filter((key) => (heldStacks.get(key) || 0) !== (eventStacks.get(key) || 0))
    .sort();
  push('world graph stack conservation', stackIssues.length, 0, 0, { issues: stackIssues });

  const itemRows = (await pool.query(
    `SELECT id,template_id,owner_scope,owner_id,state,consumed_at,definition_hash,provenance_class
       FROM item_instances ORDER BY id`,
  )).rows;
  const uniqueEvents = (await pool.query(
    `SELECT sequence,item_id,event_kind,provenance_kind,template_id,quality,
             from_owner_scope,from_owner_id,to_owner_scope,to_owner_id,reason
       FROM item_events WHERE item_id IS NOT NULL AND event_branch='legacy' ORDER BY sequence`,
  )).rows;
  const custodyRows = (await pool.query(
    `SELECT item_id,owner_scope,operation_id,item_state,depositor_scope,depositor_id
       FROM operation_escrow ORDER BY item_id`,
  )).rows;
  const eventsByItem = new Map();
  for (const event of uniqueEvents) {
    if (!eventsByItem.has(event.item_id)) eventsByItem.set(event.item_id, []);
    eventsByItem.get(event.item_id).push(event);
  }
  // The normalized oracle owns observation attachments; legacy replay below must still prove
  // each historical endpoint. Reuse this snapshot's single custody read/index in both checks.
  const lotAudit = await collectLotChecks(pool, custodyRows);
  const custodyByItem = lotAudit.custodyByItem;
  const itemById = new Map(itemRows.map((row) => [row.id, row]));
  const homeStorageRows = (await pool.query(`SELECT s.*,r.owner_account_id AS room_owner_account
    FROM city_home_storage_items s LEFT JOIN city_home_rooms r
      ON r.home_key=s.home_key AND r.authority_token=s.authority_token ORDER BY s.item_id`)).rows;
  const homeStorageByItem = new Map(homeStorageRows.map(row => [row.item_id, row]));
  const itemIssues = [];
  const creationKinds = new Set(['crafted', 'salvaged', 'awarded', 'imported']);
  const escrowKinds = new Set(['used_in_mystery', 'used_in_operation']);
  const eventOwner = (event, side) => ({
    scope: event[`${side}_owner_scope`], id: event[`${side}_owner_id`],
  });
  const sameOwner = (left, right) => Boolean(left && right
    && left.scope === right.scope && left.id === right.id);
  const emptyOwner = (owner) => owner.scope == null && owner.id == null;
  const liveOwner = (owner) => ['character', 'account'].includes(owner.scope)
    && typeof owner.id === 'string' && owner.id.length > 0;
  for (const item of itemRows) {
    if (item.definition_hash !== null && item.provenance_class !== 'migration_origin') continue;
    const migrated = item.definition_hash !== null;
    const boundary = migrated ? lotAudit.observations.get(item.id) : null;
    if (migrated && !boundary) itemIssues.push(`${item.id}:observation_boundary`);
    const history = eventsByItem.get(item.id) || [];
    const created = history.filter(({ event_kind: kind }) => kind === 'created');
    const custody = migrated ? boundary?.snapshot.state === 'escrowed' ? {
      owner_scope: 'operation', operation_id: boundary.snapshot.custody.id, item_state: 'escrowed',
      depositor_scope: boundary.snapshot.depositor.scope, depositor_id: boundary.snapshot.depositor.id,
    } : null : custodyByItem.get(item.id);
    if (created.length !== 1 || history[0]?.event_kind !== 'created') {
      itemIssues.push(`${item.id}:creation_order`);
    }

    // Replay every event as a state machine. Checking only creation + latest lets a forged middle
    // transfer disappear under a later valid-looking event, which is precisely the history an NFT
    // provenance digest would trust. Invalid transitions do not advance the derived state, making
    // every later from-owner claim prove continuity from the last valid event.
    let derivedState = 'absent';
    let derivedOwner = null;
    let escrow = null;
    let homeStorage = null;
    let terminal = false;
    for (let index = 0; index < history.length; index++) {
      const event = history[index];
      const from = eventOwner(event, 'from');
      const to = eventOwner(event, 'to');
      const issue = (kind) => itemIssues.push(`${item.id}:${kind}:${event.sequence}`);
      if (migrated) {
        const sequence = itemEventSequence(event.sequence);
        if (sequence === null || !boundary || sequence >= boundary.sequence) issue('observation_order');
      }
      if (event.template_id !== item.template_id) issue('template_chain');
      if (event.quality !== 'standard') issue('unique_quality');
      if (terminal) {
        issue('post_consume');
        continue;
      }
      switch (event.event_kind) {
        case 'created':
          if (index !== 0 || derivedState !== 'absent' || !emptyOwner(from)
            || !liveOwner(to) || !creationKinds.has(event.provenance_kind)) {
            issue('invalid_created');
            break;
          }
          derivedState = 'active';
          derivedOwner = to;
          break;
        case 'stored':
        case 'retrieved': {
          let location;
          try { location = JSON.parse(event.reason); } catch { /* reported below */ }
          const validLocation = location?.kind === 'home_storage' && typeof location.homeKey === 'string'
            && location.homeKey.length > 0 && typeof location.authorityToken === 'string' && location.authorityToken.length > 0;
          const storing = event.event_kind === 'stored';
          if (!validLocation || derivedState !== (storing ? 'active' : 'stored') || derivedOwner?.scope !== 'account'
            || !sameOwner(from, derivedOwner) || !sameOwner(to, derivedOwner) || event.provenance_kind !== 'modified'
            || (!storing && (homeStorage?.homeKey !== location.homeKey || homeStorage?.authorityToken !== location.authorityToken))) {
            issue('invalid_home_storage'); break;
          }
          derivedState = storing ? 'stored' : 'active';
          homeStorage = storing ? { homeKey: location.homeKey, authorityToken: location.authorityToken } : null;
          break;
        }
        case 'transferred':
          if (derivedState !== 'active' || !sameOwner(from, derivedOwner)
            || !liveOwner(to) || sameOwner(from, to)
            || event.provenance_kind !== 'transferred') {
            issue('invalid_transfer');
            break;
          }
          derivedOwner = to;
          break;
        case 'escrowed':
          if (derivedState !== 'active' || !sameOwner(from, derivedOwner)
            || to.scope !== 'operation' || typeof to.id !== 'string' || !to.id
            || !escrowKinds.has(event.provenance_kind)) {
            issue('invalid_escrow');
            break;
          }
          derivedState = 'escrowed';
          derivedOwner = to;
          escrow = { operationId: to.id, depositor: from };
          break;
        case 'escrow_relayed':
          if (derivedState !== 'escrowed' || !escrow || !sameOwner(from, derivedOwner)
            || from.scope !== 'operation' || from.id !== escrow.operationId
            || to.scope !== 'operation' || typeof to.id !== 'string' || !to.id || sameOwner(from, to)
            || event.provenance_kind !== 'used_in_mystery') {
            issue('invalid_escrow_relay');
            break;
          }
          derivedOwner = to;
          escrow = { operationId: to.id, depositor: escrow.depositor };
          break;
        case 'released':
          if (derivedState !== 'escrowed' || !escrow
            || !sameOwner(from, derivedOwner) || from.scope !== 'operation'
            || from.id !== escrow.operationId || !sameOwner(to, escrow.depositor)
            || event.provenance_kind !== 'transferred') {
            issue('invalid_release');
            break;
          }
          derivedState = 'active';
          derivedOwner = to;
          escrow = null;
          break;
        case 'consumed':
          if (!['active', 'escrowed'].includes(derivedState)
            || !sameOwner(from, derivedOwner) || !emptyOwner(to)
            || event.provenance_kind !== 'consumed') {
            issue('invalid_consume');
            break;
          }
          derivedState = 'consumed';
          terminal = true;
          escrow = null;
          break;
        default:
          issue('unknown_event');
      }
    }

    // Missing/invalid observation evidence is already loud; it must never fall back to
    // comparing the legacy endpoint with a plausible mutable current row.
    if (migrated && !boundary) continue;
    const compared = migrated ? { state: boundary.snapshot.state,
      owner_scope: boundary.snapshot.owner.scope, owner_id: boundary.snapshot.owner.id,
      consumed_at: boundary.snapshot.consumedAt } : item;
    if (derivedState !== compared.state
      || !sameOwner(derivedOwner, { scope: compared.owner_scope, id: compared.owner_id })) {
      itemIssues.push(`${item.id}:final_state`);
    }
    if ((derivedState === 'consumed') !== (compared.consumed_at != null)) {
      itemIssues.push(`${item.id}:consumed_time`);
    }
    if (derivedState === 'escrowed') {
      if (!escrow || !custody || custody.owner_scope !== 'operation'
        || custody.item_state !== 'escrowed' || custody.operation_id !== escrow.operationId
        || custody.depositor_scope !== escrow.depositor.scope
        || custody.depositor_id !== escrow.depositor.id) {
        itemIssues.push(`${item.id}:current_escrow`);
      }
    } else if (custody) itemIssues.push(`${item.id}:stale_escrow`);
    const stored = homeStorageByItem.get(item.id);
    if (derivedState === 'stored') {
      if (!stored || stored.owner_scope !== 'account' || stored.owner_id !== derivedOwner?.id || stored.item_state !== 'stored'
        || stored.room_owner_account !== derivedOwner?.id || stored.home_key !== homeStorage?.homeKey
        || stored.authority_token !== homeStorage?.authorityToken || item.definition_hash !== null) {
        itemIssues.push(`${item.id}:current_home_storage`);
      }
    } else if (stored) itemIssues.push(`${item.id}:stale_home_storage`);
  }
  for (const custody of custodyRows) {
    if (!itemById.has(custody.item_id)) itemIssues.push(`${custody.item_id}:orphan_escrow`);
  }
  for (const [itemId] of eventsByItem) {
    if (!itemById.has(itemId)) itemIssues.push(`${itemId}:orphan_event`);
  }
  for (const stored of homeStorageRows) if (!itemById.has(stored.item_id)) itemIssues.push(`${stored.item_id}:orphan_home_storage`);
  push('world graph unique custody and provenance', itemIssues.length, 0, 0,
    { issues: [...new Set(itemIssues)].sort() });

  const { worldKernelInvariants } = await import('./world-kernel-invariants.js');
  const worldState = await worldKernelInvariants(pool);
  push('world graph object transitions', worldState.issues.length, 0, 0, { issues: worldState.issues });
  const { familyOperationInvariants } = await import('./coordination/operation-invariants.js');
  const collective = await familyOperationInvariants(pool);
  push('family operation history', collective.historyIssues.length, 0, 0, { issues: collective.historyIssues });
  push('family operation custody', collective.custodyIssues.length, 0, 0, { issues: collective.custodyIssues });
  push('family operation capital', collective.capitalIssues.length, 0, 0, { issues: collective.capitalIssues });

  // The only Phase 1 cash movement is the exact $300 hardening sink. A completed craft guard is the
  // exactly-once logical action; its matching cash row is the value audit. Mystery and operation
  // mutations have no currency adapter, and any OMR row using their/crafting vocabulary is a hard
  // boundary violation rather than a new mint category.
  const craftGuards = (await pool.query(
    `SELECT idempotency_key,result_json FROM item_mutation_guards
      WHERE mutation_kind='craft' AND result_json IS NOT NULL`,
  )).rows;
  const hardeningGuards = craftGuards.filter((row) => {
    try {
      const result = typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json;
      return result?.recipe?.recipeId === PHASE1_HARDENING_RECIPE_ID;
    } catch { return false; }
  }).length;
  const hardeningSink = -(await sum(pool,
    "currency='cash' AND reason='craft:recipe:hardened_steel'"));
  push('world graph hardening cash sink', hardeningSink,
    hardeningGuards * PHASE1_HARDENING_CASH_COST, 0);
  const graphCurrencyRows = (await pool.query(
    `SELECT currency,amount,reason FROM transactions
      WHERE reason LIKE 'craft:recipe:%'
         OR reason LIKE 'mystery:%'
         OR reason LIKE 'operation:%'`,
  )).rows;
  const graphCurrencyIssues = graphCurrencyRows.filter((row) => (
    row.currency !== 'cash'
      || row.reason !== PHASE1_HARDENING_CASH_REASON
      || Number(row.amount) !== -PHASE1_HARDENING_CASH_COST
  )).map((row) => `${row.currency}:${row.reason}:${row.amount}`);
  push('world graph currency boundary', graphCurrencyIssues.length, 0, 0,
    { issues: graphCurrencyIssues.sort() });

  // (g) UNKNOWN REASONS — any row outside the vocabulary is an unenumerated faucet/sink
  const unknown = [];
  for (const [cur, prefixes] of Object.entries(KNOWN_REASONS)) {
    const rows = (await pool.query('SELECT DISTINCT reason FROM transactions WHERE currency=$1', [cur])).rows;
    for (const r of rows)
      if (!(r.reason.startsWith('customer_vault:') ? cur === 'cash' && ['customer_vault:reserve','customer_vault:fee_pay','customer_vault:fee_receive','customer_vault:withdraw','customer_vault:estate_refund'].includes(r.reason) : prefixes.some((p) => knownReasonMatches(r.reason, p)))) unknown.push(`${cur}:${r.reason}`);
  }
  push('reason vocabulary', unknown.length, 0, 0, { unknown });

  checks.push(...await collectDefinitionChecks(pool, activationPolicy));
  checks.push(...lotAudit.checks);
  const ok = checks.every((c) => c.ok);
  return { ok, checks }; // alerting is done by the runLedgerInvariants snapshot wrapper (on the pool)
}

// Runs only inside the enclosing Phase 2 -> item read collection. This oracle derives balances
// independently from normalized history, including physical split legs but excluding them as sources.
function itemEventSequence(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) return null;
  const sequence = BigInt(value);
  return sequence <= 9223372036854775807n ? sequence : null;
}

async function collectLotChecks(pool, custody) {
  const lots = (await pool.query('SELECT * FROM item_lots ORDER BY lot_id')).rows;
  const uniques = (await pool.query('SELECT * FROM item_instances WHERE definition_hash IS NOT NULL ORDER BY id')).rows;
  const inputs = (await pool.query('SELECT * FROM item_mutation_inputs ORDER BY mutation_id,input_ordinal')).rows;
  const outputs = (await pool.query('SELECT * FROM item_mutation_outputs ORDER BY mutation_id,output_ordinal')).rows;
  const events = (await pool.query("SELECT * FROM item_events WHERE event_branch<>'legacy' ORDER BY sequence")).rows;
  const guards = (await pool.query('SELECT * FROM item_mutation_guards WHERE mutation_id IS NOT NULL')).rows;
  const issues = { definition: [], quantity: [], custody: [], parity: [], conservation: [] };
  const custodyByItem = new Map(), observations = new Map();
  for (const claim of custody) {
    if (custodyByItem.has(claim.item_id)) issues.custody.push(claim.item_id);
    else custodyByItem.set(claim.item_id, claim);
  }
  const equal = (a, b) => { try { return canonicalBytes(a).equals(canonicalBytes(b)); } catch { return false; } };
  const owner = (row) => ({ scope: row.owner_scope, id: row.owner_id });
  const depositor = (row) => row?.depositor_scope == null ? null : { scope: row.depositor_scope, id: row.depositor_id };
  const keyOf = (row) => row.lot_id ? `lot:${row.lot_id}` : `unique:${row.item_id ?? row.id}`;
  const bySubject = new Map([...lots, ...uniques].map((row) => [keyOf(row), row]));
  const byEvent = new Map(events.map((row) => [row.id, row]));
  const byGuard = new Map(), duplicateGuards = new Set();
  for (const guard of guards) {
    if (byGuard.has(guard.mutation_id)) duplicateGuards.add(guard.mutation_id);
    else byGuard.set(guard.mutation_id, guard);
  }
  const byInput = new Map(inputs.map((row) => [`${row.mutation_id}:${row.input_ordinal}`, row]));
  const history = new Map(), incoming = new Map(), outgoing = new Map(), creations = new Map(), splitChildren = new Map();
  const group = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  for (const event of events) group(history, keyOf(event), event);
  for (const row of inputs) group(incoming, row.event_id, row);
  for (const row of outputs) {
    group(outgoing, row.event_id, row);
    if (['grant', 'split', 'migration_origin'].includes(row.transition_kind)) group(creations, keyOf(row), row);
    if (row.transition_kind === 'split') group(splitChildren, `${row.mutation_id}:${row.source_input_ordinal}`, row);
  }
  const physical = new Map(), sources = new Map(), sinks = new Map(), observedBalances = new Map(), definitions = new Map();
  const add = (map, key, n) => map.set(key, (map.get(key) || 0) + n);
  const bucket = (row) => JSON.stringify([row.definition_hash, row.quality_band, row.quality_state_digest]);
  const immutable = [['logicalItemId', 'logical_item_id'], ['definitionHash', 'definition_hash'],
    ['qualityBand', 'quality_band'], ['qualityStateDigest', 'quality_state_digest'], ['tradePolicyHash', 'trade_policy_hash'],
    ['provenanceClass', 'provenance_class'], ['provenanceDigest', 'provenance_digest']];
  const lotImmutable = [['binding', 'binding'], ['transferRestriction', 'transfer_restriction'], ['seasonId', 'season_id'],
    ['runId', 'run_id'], ['sourceCapId', 'source_cap_id'], ['provenanceCoalescingClass', 'provenance_coalescing_class']];
  const parse = (row) => { try {
    const value = JSON.parse(row.snapshot_json);
    if (canonicalBytes(value).toString('utf8') !== row.snapshot_json) issues.parity.push(row.id ?? row.event_id);
    return value;
  } catch { issues.parity.push(row.id ?? row.event_id); return null; } };
  const instant = (value) => {
    if (typeof value !== 'string' && !(value instanceof Date)) return null;
    const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  };
  const uuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  const liveOwner = (value) => value && ['account', 'character'].includes(value.scope)
    && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200
    && equal(value, { scope: value.scope, id: value.id });
  function observationBoundary(row, created) {
    const all = history.get(keyOf(row)) ?? [];
    const origins = all.filter(event => event.event_branch === 'observation' || event.event_kind === 'migration_origin');
    const event = origins.length === 1 ? origins[0] : null, output = created.length === 1 ? created[0] : null;
    const guard = event && byGuard.get(event.mutation_id), snapshot = event && parse(event);
    const sequence = event && itemEventSequence(event.sequence), quantity = snapshot?.state === 'consumed' ? 0 : 1;
    const fields = ['id', 'logicalItemId', 'definitionHash', 'owner', 'state', 'custody', 'qualityBand',
      'qualityStateDigest', 'tradePolicyHash', 'conditionSummary', 'exportPolicy', 'mutationId', 'outputOrdinal',
      'createdAt', 'updatedAt', 'consumedAt', 'provenanceClass', 'provenanceDigest'];
    const coherentState = snapshot?.state === 'active'
      ? liveOwner(snapshot.owner) && equal(snapshot.custody, { state: 'direct', scope: null, id: null }) && snapshot.depositor == null
      : snapshot?.state === 'escrowed'
        ? snapshot.owner?.scope === 'operation' && typeof snapshot.owner.id === 'string' && snapshot.owner.id.length > 0
          && snapshot.owner.id.length <= 200 && equal(snapshot.owner, { scope: 'operation', id: snapshot.owner.id })
          && equal(snapshot.custody, { state: 'escrowed', scope: 'operation', id: snapshot.owner.id }) && liveOwner(snapshot.depositor)
        : snapshot?.state === 'consumed' && (liveOwner(snapshot.owner) || (snapshot.owner?.scope === 'operation'
          && typeof snapshot.owner.id === 'string' && snapshot.owner.id.length > 0 && snapshot.owner.id.length <= 200
          && equal(snapshot.owner, { scope: 'operation', id: snapshot.owner.id })))
          && snapshot.custody === null && snapshot.depositor == null;
    if (!event || !output || !snapshot || Array.isArray(snapshot) || !coherentState || sequence === null
      || fields.some(field => !Object.hasOwn(snapshot, field))
      || Object.keys(snapshot).some(field => !fields.includes(field) && field !== 'depositor')
      || !uuid(row.mutation_id) || !uuid(event.id) || !Number.isSafeInteger(row.output_ordinal) || row.output_ordinal < 0
      || snapshot.id !== row.id || snapshot.mutationId !== row.mutation_id || snapshot.outputOrdinal !== row.output_ordinal
      || immutable.some(([field, column]) => snapshot[field] !== row[column])
      || snapshot.qualityBand !== 'standard' || snapshot.qualityStateDigest !== null
      || snapshot.conditionSummary !== null || snapshot.conditionSummary !== row.condition_summary
      || snapshot.exportPolicy !== 'ineligible' || snapshot.exportPolicy !== row.export_policy
      || instant(snapshot.createdAt) === null || snapshot.createdAt !== instant(row.created_at)
      || instant(snapshot.updatedAt) === null || snapshot.updatedAt !== instant(snapshot.updatedAt)
      || (snapshot.state === 'consumed' ? row.state !== 'consumed' || instant(snapshot.consumedAt) === null
        || snapshot.consumedAt !== instant(row.consumed_at) : snapshot.consumedAt !== null)
      || event.item_id !== row.id || event.lot_id !== null || event.template_id !== row.template_id
      || event.definition_hash !== row.definition_hash || event.mutation_id !== row.mutation_id || event.event_ordinal !== row.output_ordinal
      || event.event_branch !== 'observation' || event.event_kind !== 'migration_origin' || event.provenance_kind !== null
      || event.quality !== 'standard' || event.quantity_delta !== 0 || event.quantity_before !== quantity || event.quantity_after !== quantity
      || output.item_id !== row.id || output.lot_id !== null || output.event_id !== event.id
      || output.definition_hash !== row.definition_hash || output.mutation_id !== row.mutation_id || output.output_ordinal !== row.output_ordinal
      || output.event_branch !== 'observation' || output.transition_kind !== 'migration_origin' || output.quantity !== 0
      || output.attachment_quantity !== 1 || output.attachment_mutation_id !== row.mutation_id || output.attachment_output_ordinal !== row.output_ordinal
      || output.source_input_ordinal !== null || output.source_transition_kind !== null
      || output.snapshot_json !== event.snapshot_json || canonicalBytes(snapshot).toString('utf8') !== event.snapshot_json
      || (incoming.get(event.id)?.length ?? 0) !== 0 || outgoing.get(event.id)?.length !== 1
      || duplicateGuards.has(row.mutation_id) || instant(guard?.completed_at) === null
      || !guard?.result_json || guard.idempotency_key !== event.idempotency_key
      || all.some(other => other !== event && (itemEventSequence(other.sequence) === null || itemEventSequence(other.sequence) <= sequence))) {
      issues.parity.push(row.id); return null;
    }
    return { snapshot, sequence, eventId: event.id };
  }
  for (const [key, row] of bySubject) {
    const unique = !row.lot_id, id = row.lot_id ?? row.id, created = creations.get(key) ?? [];
    const liveCustody = unique ? custodyByItem.get(id) : row;
    if (unique && row.provenance_class === 'migration_origin') {
      const boundary = observationBoundary(row, created);
      if (boundary) observations.set(id, boundary);
    }
    let definition = definitions.get(row.definition_hash);
    if (!definition) {
      try { definition = await definitionByHash(pool, row.definition_hash); definitions.set(row.definition_hash, definition); }
      catch (error) {
        if (!['definition_not_found', 'content_registry_corrupt'].includes(error.code)) throw error;
        issues.definition.push(id);
      }
    }
    const currentQuantity = unique ? row.state === 'consumed' ? 0 : 1 : row.remaining_quantity;
    const originalQuantity = unique ? 1 : row.original_quantity;
    const anyQuality = row.quality_band !== null || row.quality_state_digest !== null;
    if (definition && (!['material', 'item'].includes(definition.kind) || definition.stackable !== !unique
      || definition.logicalItemId !== row.logical_item_id || definition.tradePolicyHash !== row.trade_policy_hash
      || (definition.qualityMode === 'none' && anyQuality) || (['fixed', 'bounded'].includes(definition.qualityMode) && !anyQuality)
      || (row.owner_scope === 'operation' ? !definition.ownerScopes.includes('project') : !definition.ownerScopes.includes(row.owner_scope)))) issues.definition.push(id);
    if (!Number.isSafeInteger(originalQuantity) || originalQuantity < 1 || originalQuantity > (definition?.maximumLotQuantity ?? 1000000)
      || !Number.isSafeInteger(currentQuantity) || currentQuantity < 0 || currentQuantity > originalQuantity) issues.quantity.push(id);
    add(physical, bucket(row), currentQuantity);
    if (created.length !== 1 || created[0]?.mutation_id !== row.mutation_id || created[0]?.output_ordinal !== row.output_ordinal
      || created[0]?.quantity !== (row.provenance_class === 'migration_origin' ? 0 : originalQuantity)) issues.parity.push(id);
    const original = created.length ? parse(created[0]) : null;
    if (original) {
      for (const [field, column] of [...immutable, ...(unique ? [] : lotImmutable)]) {
        if (original[field] !== row[column]) issues.parity.push(id);
      }
      if (!unique) for (const [field, column] of [['expiresAt', 'expires_at'], ['ageBasisAt', 'age_basis_at']]) {
        if (original[field] !== (row[column] == null ? null : new Date(row[column]).toISOString())) issues.parity.push(id);
      }
      if (!unique && (original.sourceInputOrdinal !== row.source_input_ordinal
        || original.sourceInputOrdinal !== created[0].source_input_ordinal)) issues.parity.push(id);
    }
    let derived = null, heldDepositor = null, quantity = 0;
    for (const event of history.get(key) ?? []) {
      const snapshot = parse(event); if (!snapshot) continue;
      if (snapshot.identity) {
        for (const [field, column] of [...immutable.slice(0, 5), ...(unique ? [] : lotImmutable)]) {
          if (snapshot.identity[field] !== row[column]) issues.parity.push(event.id);
        }
        if (!unique) for (const [field, column] of [['expiresAt', 'expires_at'], ['ageBasisAt', 'age_basis_at']]) {
          if (snapshot.identity[field] !== (row[column] == null ? null : new Date(row[column]).toISOString())) issues.parity.push(event.id);
        }
      }
      const creation = ['lot_granted', 'lot_split_output', 'unique_granted'].includes(event.event_kind);
      const move = ['lot_escrowed', 'lot_released', 'unique_escrowed', 'unique_released', 'unique_transferred'].includes(event.event_kind);
      const normalizedInput = incoming.get(event.id)?.[0];
      if (event.event_branch === 'observation') {
        // An attachment observes an existing legacy instance; it never grants it again.
        // Legacy replay separately proves this strictly linked observation's historical state.
        if (!unique || derived || observations.get(id)?.eventId !== event.id) {
          issues.parity.push(event.id); continue;
        }
        quantity = event.quantity_after;
        derived = { owner: snapshot.owner, custody: snapshot.custody, uniqueState: snapshot.state, remainingQuantity: quantity };
        heldDepositor = snapshot.depositor ?? null;
        add(observedBalances, bucket(row), quantity);
      } else if (creation) {
        if (derived || event.quantity_before !== 0 || event.quantity_after !== originalQuantity) issues.parity.push(event.id);
        quantity = originalQuantity;
        derived = { owner: snapshot.owner, custody: snapshot.custody, uniqueState: unique ? snapshot.state : null, remainingQuantity: quantity };
        heldDepositor = snapshot.depositor ?? null;
        if (event.event_kind !== 'lot_split_output') add(sources, bucket(row), quantity);
      } else if (['lot_consumed', 'lot_split_debit'].includes(event.event_kind)) {
        if (!derived || quantity < 1 || event.quantity_before !== quantity || snapshot.beforeQuantity !== quantity
          || !equal(snapshot.identity?.owner, derived.owner) || !equal(snapshot.identity?.custody, derived.custody)
          || !equal(snapshot.depositor ?? null, heldDepositor)) issues.parity.push(event.id);
        quantity -= normalizedInput?.removed_quantity ?? 0;
        derived = { ...derived, remainingQuantity: quantity, custody: quantity ? derived?.custody : null };
        if (!quantity) heldDepositor = null;
        if (event.event_kind === 'lot_consumed') add(sinks, bucket(row), normalizedInput?.removed_quantity ?? 0);
      } else {
        if (!derived || quantity < 1 || !equal(snapshot.before, derived) || !equal(snapshot.beforeDepositor, heldDepositor)) issues.parity.push(event.id);
        const kind = normalizedInput?.transition_kind;
        let expectedOwner = derived?.owner, expectedCustody = derived?.custody, expectedDepositor = heldDepositor;
        const previousCustody = derived?.custody?.state;
        if (kind === 'escrow') {
          if (previousCustody !== 'direct' || !['account', 'character'].includes(derived?.owner?.scope)
            || snapshot.after?.owner?.scope !== 'operation') issues.custody.push(event.id);
          expectedOwner = snapshot.after?.owner;
          expectedCustody = { state: 'escrowed', scope: 'operation', id: expectedOwner?.id };
          expectedDepositor = derived?.owner;
        } else if (kind === 'release') {
          if (previousCustody !== 'escrowed' || !heldDepositor) issues.custody.push(event.id);
          expectedOwner = heldDepositor; expectedCustody = { state: 'direct', scope: null, id: null }; expectedDepositor = null;
        } else if (kind === 'transfer_unique') {
          if (!unique || previousCustody !== 'direct' || definition?.tradePolicy.mode !== 'ordinary'
            || definition?.tradePolicy.transferable !== true || equal(snapshot.after?.owner, derived?.owner)
            || !definition?.ownerScopes.includes(snapshot.after?.owner?.scope)) issues.custody.push(event.id);
          expectedOwner = snapshot.after?.owner;
        } else if (['consume_unique', 'consume_escrow_lot'].includes(kind)) {
          if ((kind === 'consume_unique') !== unique || (kind === 'consume_escrow_lot' && previousCustody !== 'escrowed')) issues.custody.push(event.id);
          quantity = 0; expectedCustody = null; expectedDepositor = null;
          add(sinks, bucket(row), normalizedInput?.removed_quantity ?? 0);
        } else issues.parity.push(event.id);
        const expected = { owner: expectedOwner, custody: expectedCustody,
          uniqueState: unique ? quantity ? expectedCustody?.state === 'escrowed' ? 'escrowed' : 'active' : 'consumed' : null,
          remainingQuantity: quantity };
        if (!equal(snapshot.after, expected) || !equal(snapshot.afterDepositor, expectedDepositor)
          || snapshot.movedQuantity !== (move ? quantity : 0) || snapshot.removedQuantity !== (move ? 0 : event.quantity_before)) issues.parity.push(event.id);
        derived = expected; heldDepositor = expectedDepositor;
      }
      if (quantity < 0 || event.quantity_after !== quantity) issues.quantity.push(event.id);
    }
    if (quantity !== currentQuantity) issues.conservation.push(id);
    const currentState = { owner: owner(row), custody: currentQuantity === 0 ? null
      : row.owner_scope === 'operation' ? { state: 'escrowed', scope: 'operation', id: row.owner_id }
        : { state: 'direct', scope: null, id: null }, uniqueState: unique ? row.state : null, remainingQuantity: currentQuantity };
    if (!equal(derived, currentState) || !equal(heldDepositor, depositor(liveCustody))) issues.custody.push(id);
    if (unique ? (row.state === 'escrowed') !== Boolean(liveCustody) || (row.state === 'consumed') !== Boolean(row.consumed_at)
      || (liveCustody && (liveCustody.owner_scope !== 'operation' || liveCustody.operation_id !== row.owner_id || liveCustody.item_state !== 'escrowed'))
      : (currentQuantity === 0 ? row.state !== 'exhausted' || row.custody_state !== null || row.custody_scope !== null || row.custody_id !== null
        : row.custody_state !== currentState.custody.state || row.custody_scope !== currentState.custody.scope || row.custody_id !== currentState.custody.id
          || row.state !== (row.custody_state === 'escrowed' ? 'escrowed' : 'active'))) issues.custody.push(id);
  }
  const outputKeys = new Set();
  for (const row of [...inputs, ...outputs]) {
    const event = byEvent.get(row.event_id), subject = bySubject.get(keyOf(row)), ordinal = row.input_ordinal ?? row.output_ordinal;
    if (!subject || !event || event.mutation_id !== row.mutation_id || event.event_ordinal !== ordinal
      || event.definition_hash !== row.definition_hash || event.event_branch !== row.event_branch
      || event.lot_id !== row.lot_id || event.item_id !== row.item_id || event.snapshot_json !== row.snapshot_json
      || subject.mutation_id !== row.attachment_mutation_id || subject.output_ordinal !== row.attachment_output_ordinal
      || (subject.original_quantity ?? 1) !== row.attachment_quantity) issues.parity.push(row.event_id);
    if (row.output_ordinal !== undefined) {
      const key = `${row.mutation_id}:${row.output_ordinal}`;
      if (outputKeys.has(key)) issues.parity.push(key); outputKeys.add(key);
      if (row.transition_kind === 'split') {
        const source = byInput.get(`${row.mutation_id}:${row.source_input_ordinal}`), parent = source && bySubject.get(keyOf(source));
        const childSnapshot = parse(row), sourceSnapshot = source && parse(source);
        const parentCreation = parent && creations.get(keyOf(parent))?.[0];
        const parentSnapshot = parentCreation && parse(parentCreation);
        // Inheritance is historical: a later release may legitimately change current custody.
        const inherited = [...immutable.slice(0, 5), ...lotImmutable].map(([field]) => field)
          .concat(['expiresAt', 'ageBasisAt', 'owner', 'custody']);
        if (!source || source.transition_kind !== 'split' || source.removed_quantity !== row.quantity
          || row.source_input_ordinal >= row.output_ordinal || !parent || parent.definition_hash !== subject?.definition_hash
          || subject?.source_input_ordinal !== row.source_input_ordinal || childSnapshot?.sourceInputOrdinal !== row.source_input_ordinal
          || inherited.some((field) => !equal(childSnapshot?.[field], sourceSnapshot?.identity?.[field]))
          || !equal(childSnapshot?.depositor ?? null, sourceSnapshot?.depositor ?? null)
          || ['provenanceClass', 'provenanceDigest'].some((field) => !equal(childSnapshot?.[field], parentSnapshot?.[field]))) issues.parity.push(key);
      }
    } else {
      if (row.quantity_before - row.removed_quantity !== row.quantity_after || row.quantity_after < 0) issues.quantity.push(row.event_id);
      if (row.transition_kind === 'split' && splitChildren.get(`${row.mutation_id}:${row.input_ordinal}`)?.length !== 1) issues.parity.push(row.event_id);
    }
  }
  for (const event of events) {
    const guard = byGuard.get(event.mutation_id), ins = incoming.get(event.id) ?? [], outs = outgoing.get(event.id) ?? [];
    const creation = ['lot_granted', 'lot_split_output', 'unique_granted', 'migration_origin'].includes(event.event_kind);
    const move = ['lot_escrowed', 'lot_released', 'unique_escrowed', 'unique_released', 'unique_transferred'].includes(event.event_kind);
    const transitionKind = { lot_granted: 'grant', lot_split_output: 'split', unique_granted: 'grant',
      migration_origin: 'migration_origin', lot_consumed: 'consume', lot_split_debit: 'split',
      lot_escrowed: 'escrow', lot_released: 'release', lot_escrow_consumed: 'consume_escrow_lot',
      unique_escrowed: 'escrow', unique_released: 'release', unique_transferred: 'transfer_unique', unique_consumed: 'consume_unique' }[event.event_kind];
    if (!guard?.completed_at || !guard.result_json || guard.idempotency_key !== event.idempotency_key
      || ins.length !== (creation ? 0 : 1) || outs.length !== (creation || move ? 1 : 0)
      || [...ins, ...outs].some((io) => io.transition_kind !== transitionKind)
      || ins.some((io) => io.quantity_before !== event.quantity_before || io.quantity_after !== event.quantity_after
        || -io.removed_quantity !== event.quantity_delta)
      || outs.some((io) => io.quantity !== (event.event_branch === 'observation' ? 0 : event.quantity_after))) issues.parity.push(event.id);
  }
  const qualityBucketIssue = 'quality_bucket'; // A diagnostic label, not a top-level graph Check.
  for (const key of new Set([...physical.keys(), ...sources.keys(), ...sinks.keys()])) {
    if ((physical.get(key) || 0) !== (observedBalances.get(key) || 0) + (sources.get(key) || 0) - (sinks.get(key) || 0)) issues.conservation.push(qualityBucketIssue);
  }
  const checks = [['definition', 'item lot definition integrity'], ['quantity', 'item lot quantity integrity'],
    ['custody', 'item lot custody integrity'], ['parity', 'item lot lineage parity'], ['conservation', 'item lot conservation']]
    .map(([key, name]) => ({ name, lhs: issues[key].length, rhs: 0, drift: issues[key].length,
      ok: issues[key].length === 0, issues: [...new Set(issues[key])].slice(0, 25) }));
  return { checks, observations, custodyByItem };
}

// Alerting: a telemetry row always; a webhook when INVARIANT_WEBHOOK_URL is set. Exported + `kind`-tagged
// (red-team R6 A) so the worker can route the real-VALUE invariants (Vig extraction≤reserve, Bond
// anti-Ponzi) through the SAME founder alarm as the in-game §10.4 sweep — they had no automated alert.
export async function alertDrift(pool, failed, kind = 'ledger', retryDelaysMs = [1000, 4000]) {
  // preserve the original ledger telemetry event name (dashboards/ops key on it); tag vig/bond distinctly
  const event = kind === 'ledger' ? 'invariant_drift' : `${kind}_invariant_drift`;
  await pool.query('INSERT INTO telemetry (id, event, props) VALUES ($1,$2,$3)',
    [crypto.randomUUID(), event, JSON.stringify(failed)]);
  console.error(`🚨 ${kind === 'ledger' ? '§10.4 LEDGER' : kind.toUpperCase()} INVARIANT DRIFT:`, JSON.stringify(failed));
  let webhook = 'not_configured';
  if (process.env.INVARIANT_WEBHOOK_URL) {
    webhook = 'failed';
    // RETRIED, with backoff (bulletproof pass, 2026-08-21). This is the single most important
    // outbound POST in the app — the alarm the whole invariant machinery exists to deliver — and it
    // was one transient Discord 502 away from being lost: the telemetry row and the console line
    // survive, but the thing a HUMAN sees does not, and the whole 2026-07-25 incident class is that
    // a line in a log nobody reads is not an alarm. Three attempts, 1s then 4s apart, still
    // swallowed at the end (an alarm must never take the worker's tick down with it — the safe()
    // argument, one layer in). `retryDelaysMs` is a parameter ONLY so the test can drive the retry
    // path without sleeping through real backoff (the getDaily `day` precedent); production callers
    // never pass it.
    const attempts = retryDelaysMs.length + 1;
    for (let i = 0; i < attempts; i++) {
      try {
        // `text` is what Slack incoming webhooks require; `content` is what Discord requires. Both REJECT
        // a body carrying neither (400) — and this function swallows that, so the original payload of
        // `{alert, failed}` alone meant the two services the deploy docs recommend would silently deliver
        // NOTHING: configured, no visible error, no alerts. The structured fields are kept alongside for
        // anything custom. test/hardening.js asserts both keys are present, since a missing one fails
        // exactly where nobody is looking.
        // AbortSignal.timeout (the verify.js pattern): a HUNG webhook endpoint would otherwise hold this
        // await for undici's ~300s default header timeout — and this runs inside worker sweeps, so one
        // hung endpoint stalls the whole tick behind an alarm that was supposed to be best-effort.
        const res = await fetch(process.env.INVARIANT_WEBHOOK_URL, { method: 'POST',
          headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ alert: `${kind}_invariant_drift`, failed, text: webhookText(kind, failed), content: webhookText(kind, failed) }) });
        // fetch does NOT throw on an HTTP error status — a Discord 502 or a Slack 429 comes back as a
        // resolved response with ok=false, which is precisely the transient failure this loop exists
        // for. A non-retryable 400 gets retried too (twice, ~5s total): telling the codes apart buys
        // nothing worth the branch, and the payload-shape 400s have their own regression above.
        if (res && res.ok === false && i < attempts - 1) { await new Promise((r) => setTimeout(r, retryDelaysMs[i])); continue; }
        if (res && res.ok === false) console.error(`invariant webhook failed after ${attempts} attempts`, `HTTP ${res.status}`);
        else webhook = 'delivered';
        break;
      } catch (e) {
        if (i === attempts - 1) console.error(`invariant webhook failed after ${attempts} attempts`, e.message);
        else await new Promise((r) => setTimeout(r, retryDelaysMs[i]));
      }
    }
  }
  // Existing callers remain best-effort. Monitors with durable episode suppression can distinguish
  // a locally recorded alert from exhausted external delivery and retry on their next sample.
  return { recorded: true, webhook };
}

// One human-readable line per failed check, clamped under Discord's 2,000-char message limit. Every alert
// shape passed to alertDrift carries a `name`; the ledger ones add lhs/rhs/drift, so those are named
// explicitly and anything else falls back to its own JSON rather than printing "[object Object]".
export function webhookText(kind, failed = []) {
  // A drill must not read like an emergency. Without this the test alert arrives as "🚨 OMERTÀ — test
  // invariant drift", which is exactly the message someone would panic at — and the point of the drill
  // is to learn what a REAL one looks like, so it has to be unmistakably distinguishable from one.
  // AND A RECOVERY MUST NOT READ LIKE AN EMERGENCY, which is the same argument one line up — and the
  // reason it is needed at all: every watchdog here latches per EPISODE, so an operator who restarts
  // a dark worker cannot tell whether it worked unless the all-clear reaches the channel the alarm
  // came from. Announcing recovery to the console alone (which is what the archiver and oracle
  // watchdogs do today) is the alarm-into-nothing shape one level down.
  //
  // Decided by the PAYLOAD rather than by a new `kind`, so the telemetry event stays one name per
  // subsystem and a dashboard keyed on it still sees both edges of an episode. That is safe because
  // every caller reporting a FAILURE either filters `!c.ok` or ships objects carrying no `ok` at all,
  // so an all-ok list is only ever something deliberately constructed as an all-clear. An EMPTY list
  // is not a recovery: `[].every()` is true, and an alert with nothing in it is a bug, not good news.
  const arr = Array.isArray(failed) ? failed : [failed];
  const recovered = arr.length > 0 && arr.every((f) => f && typeof f === 'object' && f.ok === true);
  const head = recovered ? `✅ OMERTÀ — ${kind === 'ledger' ? '§10.4 ledger' : kind} RECOVERED`
    : kind === 'test' ? '✅ OMERTÀ — alert test. This is a DRILL: alerting works, nothing is wrong.'
      : kind === 'backup' ? '🚨 OMERTÀ — BACKUPS ARE NOT RUNNING'
        : `🚨 OMERTÀ — ${kind === 'ledger' ? '§10.4 ledger' : kind} invariant drift`;
  const lines = arr.map((f) => {
    if (!f || typeof f !== 'object') return `• ${String(f)}`;
    if (f.drift !== undefined) return `• ${f.name}: drift ${f.drift} (balances ${f.lhs} vs ledger ${f.rhs})`;
    if (Array.isArray(f.mismatches)) {
      const details = f.mismatches.map((m) => `  • ${m.what}: on-chain ${m.onchain} vs backend ${m.backend}`);
      return [`• ${f.name || 'check'}`, ...details, ...(f.note ? [`  ${f.note}`] : [])].join('\n');
    }
    const rest = Object.entries(f).filter(([k]) => k !== 'name')
      .map(([k, v]) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
    return `• ${f.name || 'check'}${rest ? `: ${rest}` : ''}`;
  });
  const body = `${head}\n${lines.join('\n')}`;
  return body.length > 1900 ? `${body.slice(0, 1880)}\n… (truncated)` : body;
}
