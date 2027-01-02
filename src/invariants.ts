import type { DbPool, DomainValue, Queryable } from './types.ts';
// §10.4 — Ledger & item-custody invariants. Value transfers, it is never minted without an enumerated faucet.
import crypto from 'node:crypto';
import { withSavepoint } from './db.ts';
import { DESK, DESK_RECYCLE_REASON } from './rules.ts';

export const KNOWN_REASONS = {
  cash: [
    'crime:', 'racket:income', 'racket:upgrade', 'racket:overhead', 'bank:interest', 'bank:', 'heal', 'checkin', 'travel', 'heist', 'heist:',
    'melt:tithe', 'fence', 'repair', 'craft:', 'goods:', 'racket:buy:', 'racket:retire:', 'asset:', 'swap:', 'gun:buy:',
    'ammo:buy', 'gang:found', 'gang:tribute', 'gang:war', 'gang:dissolved', 'turf:seize:', 'turf:claim', 'turf:claim:', 'jump:',
    'bounty:', 'bust:reward', 'whack:chop', 'whack:loot', 'death:', 'exchange:', 'crew:sales', 'deal:', 'makings:',
    'lab:', 'crew:hire', 'crew:wages', 'crew:objective', 'crew:bringone', 'laylow', 'kitchen:', 'mission:', 'daily:', 'onboard:',
    'social:', 'referral:', 'syndicate:', 'firstblood:', 'mod:confiscate', 'npchit:', 'safehouse', 'window:',
    'gang:contract', 'gang:contract:', 'bodyguard:', 'territory:', 'business:', 'path:', 'casino:', 'convoy:', 'market:',
    'underworld:', 'law:', 'world:', 'pen:', 'loan:', 'speakeasy:', 'boxing:', 'race:', 'port:', 'stable:', 'family:',
    'sov:', 'campaign:', 'npc:', 'dynasty:', 'soldier:', 'secret:', 'intel:', 'megaproject:', 'duel:', 'clue:', 'hustle:',
    'career:', 'shipment:', 'mentor:', 'streak:', 'primetime:', 'corner:', 'deed:', 'contact:', 'favor:', 'commission:',
    'feud:', 'concession:', 'b2b:', 'vault:', 'hotloot:', 'cash_auction:',
    'respec:', 'protection:', 'sabotage:', 'lobby:', 'war_book:', 'directive:', 'season:',
    'bond:', 'diner:', 'collection:', 'estate:', 'vanity:', 'foundation:',
  ],
  omr: [
    'swap:', 'stake:reward', 'gear:mint:', 'vest:', 'lab:', 'cleanpapers', 'path:', 'mission:',
    'daily:all', 'referral:', 'family:weekly', 'gang:dissolved', 'withdraw:omr', 'vanity:', 'intel:', 'respec', 'respec:skills',
    'gang:tribute', 'whack:loot', 'plex:', 'prize:omr', 'law:jury', 'law:envelope', 'foundation:', 'rwa:', 'estate:', 'auction:',
    'dividend:', 'emission:', 'tax:', 'megaproject:', 'kitchen:', 'bond:', 'business:spec', 'death:duty', 'loan:',
    'window:', 'yield:', 'desk:', 'made:', 'rarity:', 'brokers:', 'deed:upgrade', 'drop:', 'omr:deposit',
  ],
  cb: ['crime:', 'craft:', 'gun:buy:', 'jump:', 'death:', 'exchange:', 'onboard:', 'cook:', 'port:', 'business:', 'social:'],
  ammo: ['melt', 'melt:tithe', 'craft:ammo', 'ammo:buy', 'jump', 'jump:', 'fire', 'death:', 'exchange:', 'gang:dissolved', 'convoy:', 'world:', 'port:', 'contract:', 'family:', 'business:torch', 'territory:'],
};

const knownReasonMatches = (reason: DomainValue, namespace: DomainValue) =>
  namespace.endsWith(':') ? reason.startsWith(namespace) : reason === namespace;

const burnSql = () => "currency='omr' AND ("
  + [...DESK.SINK_REASONS, DESK_RECYCLE_REASON]
    .map((p: DomainValue) => (p.endsWith('%') ? `reason LIKE '${p}'` : `reason='${p}'`)).join(' OR ') + ')';

const one = async (pool: DbPool, q: DomainValue) => Number((await pool.query(q)).rows[0].s);

export async function runLedgerInvariants(pool: DbPool, { alert = true }: DomainValue = {}) {
  const client = await pool.connect();
  let res: DomainValue;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    res = await collectLedgerChecks(client);
    await client.query('COMMIT');
  } catch (e: DomainValue) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw e;
  } finally {
    client.release();
  }
  if (alert && !res.ok) await alertDrift(pool, res.checks.filter((c: DomainValue) => !c.ok));
  return res;
}

const SCALE_18 = 10n ** 18n;

function parseDecimal18(raw: DomainValue): bigint {
  const s = String(raw ?? '0').trim();
  if (!s || s === '0') return 0n;
  const neg = s.startsWith('-');
  const clean = neg || s.startsWith('+') ? s.slice(1) : s;
  const [intPart = '0', fracPart = ''] = clean.split('.');
  const paddedFrac = (fracPart + '000000000000000000').slice(0, 18);
  const val = BigInt(intPart || '0') * SCALE_18 + BigInt(paddedFrac || '0');
  return neg ? -val : val;
}

type TxGroup = {
  currency: string;
  reason: string;
  hasChar: boolean;
  totalScaled18: bigint;
  recentScaled18: bigint;
  cnt: number;
};

function matchOrTerm(reason: string, term: string): boolean | null {
  const t = term.trim();
  let m = /^reason='([^']+)'$/.exec(t);
  if (m) return reason === m[1];
  m = /^reason LIKE '([^'%]+)%'$/.exec(t);
  if (m) return reason.startsWith(m[1]);
  return null;
}

function evalTxWhere(txGroups: TxGroup[], where: string): number | null {
  let rest = where.trim();
  const curMatch = /^currency='([^']+)'(?:\s+AND\s+([\s\S]+))?$/.exec(rest);
  if (!curMatch) return null;
  const currency = curMatch[1];
  rest = (curMatch[2] || '').trim();

  let recent = false;
  const recentSuffix = "AND at >= now() - interval '1 day'";
  if (rest.endsWith(recentSuffix)) {
    recent = true;
    rest = rest.slice(0, -recentSuffix.length).trim();
  }

  let hasChar: boolean | undefined;
  if (rest === 'character_id IS NOT NULL') {
    hasChar = true;
    rest = '';
  } else if (rest.endsWith('AND character_id IS NULL')) {
    hasChar = false;
    rest = rest.slice(0, -'AND character_id IS NULL'.length).trim();
  } else if (rest.endsWith('AND character_id IS NOT NULL')) {
    hasChar = true;
    rest = rest.slice(0, -'AND character_id IS NOT NULL'.length).trim();
  }

  let pred: ((reason: string) => boolean) | null = null;
  if (!rest) {
    pred = () => true;
  } else {
    let m = /^reason='([^']+)'$/.exec(rest);
    if (m) {
      const target = m[1];
      pred = (r) => r === target;
    } else if ((m = /^reason LIKE '([^'%]+)%'$/.exec(rest))) {
      const prefix = m[1];
      pred = (r) => r.startsWith(prefix);
    } else if ((m = /^reason LIKE '([^'%]+)%' AND reason <> '([^']+)'$/.exec(rest))) {
      const prefix = m[1];
      const excl = m[2];
      pred = (r) => r.startsWith(prefix) && r !== excl;
    } else if ((m = /^reason IN \(([^)]+)\)$/.exec(rest))) {
      const items = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
      const set = new Set(items);
      pred = (r) => set.has(r);
    } else if ((m = /^\(([\s\S]+)\)$/.exec(rest))) {
      const parts = m[1].split(/\s+OR\s+/);
      const matchers: ((r: string) => boolean)[] = [];
      for (const p of parts) {
        const probe = matchOrTerm('__probe__', p);
        if (probe === null) return null;
        matchers.push((r) => Boolean(matchOrTerm(r, p)));
      }
      pred = (r) => matchers.some((fn) => fn(r));
    }
  }
  if (!pred) return null;

  let accScaled18 = 0n;
  for (const g of txGroups) {
    if (g.currency !== currency) continue;
    if (hasChar !== undefined && g.hasChar !== hasChar) continue;
    if (!pred(g.reason)) continue;
    accScaled18 += recent ? g.recentScaled18 : g.totalScaled18;
  }
  return Number(accScaled18 / SCALE_18) + Number(accScaled18 % SCALE_18) / 1e18;
}

async function collectLedgerChecks(pool: DomainValue) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, lhs: DomainValue, rhs: DomainValue, tolerance = 0, extra: DomainValue = {}) => {
    const roundedLhs = Math.round(lhs * 1e6) / 1e6 || 0;
    const roundedRhs = Math.round(rhs * 1e6) / 1e6 || 0;
    const drift = Math.round((lhs - rhs) * 1e6) / 1e6 || 0;
    checks.push({ name, lhs: roundedLhs, rhs: roundedRhs, drift, ok: Math.abs(drift) <= tolerance, ...extra });
  };

  // Single-pass transactions aggregation: replaces ~173 separate SUM/COUNT/DISTINCT scans per check run.
  const txGroups: TxGroup[] = (await pool.query(
    `SELECT currency,
            reason,
            (character_id IS NOT NULL) AS has_char,
            COALESCE(SUM(amount), 0)::text AS total_sum,
            COALESCE(SUM(CASE WHEN at >= now() - interval '1 day' THEN amount ELSE 0 END), 0)::text AS recent_sum,
            COUNT(*) AS cnt
       FROM transactions
      GROUP BY currency, reason, (character_id IS NOT NULL)`,
  )).rows.map((r: DomainValue) => ({
    currency: String(r.currency || ''),
    reason: String(r.reason || ''),
    hasChar: Boolean(r.has_char),
    totalScaled18: parseDecimal18(r.total_sum),
    recentScaled18: parseDecimal18(r.recent_sum),
    cnt: Number(r.cnt || 0),
  }));
  const sum = async (db: DbPool, where: DomainValue) => {
    const fast = evalTxWhere(txGroups, String(where));
    if (fast !== null) return fast;
    return Number((await db.query(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE ${where}`)).rows[0].s);
  };

  const charWealth = await one(pool, 'SELECT COALESCE(SUM(cash+bank),0) s FROM characters');
  const charCount = await one(pool, 'SELECT COUNT(*) s FROM characters');
  const charLedger = await sum(pool, "currency='cash' AND character_id IS NOT NULL");
  push('character cash', charWealth, 500 * charCount + charLedger);

  const treasuries = await one(pool, 'SELECT COALESCE(SUM(treasury),0) s FROM gangs');
  const tributeIn = -(await sum(pool, "currency='cash' AND reason='gang:tribute'"));
  const titheIn = await sum(pool, "currency='cash' AND reason='melt:tithe'");
  const warOut = -(await sum(pool, "currency='cash' AND reason='gang:war'"));
  const seizeOut = -(await sum(pool, "currency='cash' AND reason LIKE 'turf:seize:%'"));
  const claimOut = -(await sum(pool, "currency='cash' AND reason='turf:claim'"));
  const claimRefund = await sum(pool, "currency='cash' AND reason='turf:claim:refund'");
  const dissolvedCash = -(await sum(pool, "currency='cash' AND reason='gang:dissolved'"));
  const contractOut = -(await sum(pool, "currency='cash' AND reason LIKE 'gang:contract%'"));
  const treasuryRefunds = await sum(pool, "currency='cash' AND reason='bounty:refund' AND character_id IS NULL");
  const proposalOut = -(await sum(pool, "currency='cash' AND reason='commission:proposal'"));
  const proposalRefund = await sum(pool, "currency='cash' AND reason='commission:refund'");
  const territoryIncome = await sum(pool, "currency='cash' AND reason='territory:income'");
  const territoryOut = -(await sum(pool, "currency='cash' AND reason IN ('territory:establish','territory:upkeep','territory:raid','territory:fortify','territory:payroll')"));
  const territorySkirmishOut = -(await sum(pool, "currency='cash' AND reason='territory:skirmish' AND character_id IS NULL"));
  const commissionStipendOut = -(await sum(pool, "currency='cash' AND reason='commission:stipend'"));
  const sovOut = -(await sum(pool, "currency='cash' AND reason LIKE 'sov:%' AND reason <> 'sov:income'"));
  const sovIncomeIn = await sum(pool, "currency='cash' AND reason='sov:income'");
  const territoryMuscleIn = await sum(pool, "currency='cash' AND reason='territory:muscle'");
  const fixOut = -(await sum(pool, "currency='cash' AND reason='casino:fix'"));
  const tollIn = -(await sum(pool, "currency='cash' AND reason='convoy:toll'"));
  const portTollIn = -(await sum(pool, "currency='cash' AND reason='port:toll'"));
  const worldTributeIn = await sum(pool, "currency='cash' AND reason='world:tribute'");
  const worldInvadeOut = -(await sum(pool, "currency='cash' AND reason='world:invade'"));
  const worldReinforceOut = -(await sum(pool, "currency='cash' AND reason='world:reinforce'"));
  const familyTributeIn = await sum(pool, "currency='cash' AND reason='family:tribute'");
  const familyStipendOut = -(await sum(pool, "currency='cash' AND reason='family:stipend'"));
  const protectionIn = -(await sum(pool, "currency='cash' AND reason='protection:pad'"));
  const megaTreasuryOut = -(await sum(pool, "currency='cash' AND reason='megaproject:treasury'"));
  const sabotageGangOut = -(await sum(pool, "currency='cash' AND reason='sabotage:gang:post'"));
  const sabotageGangRefund = await sum(pool, "currency='cash' AND reason='sabotage:gang:refund'");
  const lobbyGangOut = -(await sum(pool, "currency='cash' AND reason='lobby:gang:post'"));
  const lobbyGangRefund = await sum(pool, "currency='cash' AND reason='lobby:gang:refund'");
  const lobbyGangWin = await sum(pool, "currency='cash' AND reason='lobby:gang:pay'");
  const seasonCharterOut = -(await sum(pool, "currency='cash' AND reason='season:charter'"));
  const vanityGangCashOut = -(await sum(pool, "currency='cash' AND reason='vanity:gang:seal'"));
  const foundationCashOut = -(await sum(pool, "currency='cash' AND reason='foundation:tier'"));
  const warBookPurseIn = await sum(pool, "currency='cash' AND reason='war_book:purse'");
  const bondIn = -(await sum(pool, "currency='cash' AND reason='bond:buy'"));
  const bondOut = await sum(pool, "currency='cash' AND reason='bond:redeem'");
  push('gang treasuries', treasuries,
    tributeIn + titheIn + territoryIncome + territoryMuscleIn + tollIn + portTollIn + worldTributeIn + sovIncomeIn + familyTributeIn
    + protectionIn + lobbyGangWin + warBookPurseIn + bondIn - bondOut
    - warOut - seizeOut - dissolvedCash - contractOut - territoryOut - territorySkirmishOut - sovOut - fixOut - worldInvadeOut - worldReinforceOut - familyStipendOut
    - megaTreasuryOut - sabotageGangOut + sabotageGangRefund - lobbyGangOut + lobbyGangRefund - seasonCharterOut - commissionStipendOut
    - vanityGangCashOut - foundationCashOut
    + treasuryRefunds - proposalOut + proposalRefund - claimOut + claimRefund);

  const commissionEscrow = await one(pool, "SELECT COALESCE(SUM(deposit),0) s FROM commission_proposals WHERE status='open'");
  const commissionForfeited = -(await sum(pool, "currency='cash' AND reason='commission:forfeit'"));
  push('commission escrow', commissionEscrow, proposalOut - proposalRefund - commissionForfeited);

  const escrow = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM bounties');
  const posted = -(await sum(pool, "currency='cash' AND reason='bounty:post'"));
  const gangPosted = -(await sum(pool, "currency='cash' AND reason='gang:contract'"));
  const wantedPosted = -(await sum(pool, "currency='cash' AND reason='bounty:wanted'"));
  const claimed = await sum(pool, "currency='cash' AND reason='bounty:claim'");
  const refunded = await sum(pool, "currency='cash' AND reason='bounty:refund'");
  const wantedRefunded = await sum(pool, "currency='cash' AND reason='bounty:wanted:refund'");
  const deadBounties = -(await sum(pool, "currency='cash' AND reason='death:bounty'"));
  push('bounty escrow', escrow, posted + gangPosted + wantedPosted - claimed - refunded - wantedRefunded - deadBounties);

  const auctionEscrow = await one(pool, "SELECT COALESCE(SUM(current_bid),0) s FROM auctions WHERE status='live'")
    + await one(pool, "SELECT COALESCE(SUM(current_bid),0) s FROM auction_consignments WHERE status='live'");
  const omrBuckets = await one(pool, 'SELECT COALESCE(SUM(omr+staked+unbonding),0) s FROM account_persistent')
    + await one(pool, 'SELECT COALESCE(SUM(omr_reserve),0) s FROM amm_pool')
    + await one(pool, 'SELECT COALESCE(SUM(fund),0) s FROM street_tax')
    + await one(pool, 'SELECT COALESCE(SUM(omr_reserve),0) s FROM gangs')
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM stake_pool')
    + await one(pool, 'SELECT COALESCE(SUM(omr),0) s FROM dev_fund')
    + await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM rwa_dividend_pool')
    + await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM rwa_family_dividend_pool')
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM family_yield_pool')
    + await one(pool, 'SELECT COALESCE(SUM(balance),0) s FROM desk_inventory')
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM loans WHERE status='active'")
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM collateral_loan_requests WHERE status='open'")
    + auctionEscrow;
  const omrMints = await sum(pool, "currency='omr' AND (reason LIKE 'mission:%' OR reason='prize:omr' OR reason LIKE 'emission:%' OR reason='desk:buyback' OR reason='yield:buyback' OR reason='drop:claim' OR reason='omr:deposit')");
  const omrBurns = -(await sum(pool, burnSql()));
  push('$OMR conservation', omrBuckets, 20000 + omrMints - omrBurns, 0.001);

  const freshEmission = await sum(pool, "currency='omr' AND reason LIKE 'emission:%' AND at >= now() - interval '1 day'");
  const lifetimeEmission = await sum(pool, "currency='omr' AND reason LIKE 'emission:%'");
  push('emission faucet retired', freshEmission, 0, 0.001, { lifetimeEmission, since: 'v3 step 1' });

  const freshPlexMint = await sum(pool, "currency='omr' AND reason='plex:mint' AND at >= now() - interval '1 day'");
  const lifetimePlex = await sum(pool, "currency='omr' AND reason LIKE 'plex:%'");
  push('plex mint retired', freshPlexMint, 0, 0.001, { lifetimePlex, since: 'the mint is ETH only; respawn + Store SKUs are payable in earned $OMR' });

  const freshPortfolio = await sum(pool, "currency='omr' AND reason IN ('rwa:invest','rwa:dynasty','dividend:fund','dividend:omr') AND at >= now() - interval '1 day'");
  push('portfolio retired', freshPortfolio, 0, 0.001, { since: 'D11 2026-08-05' });

  const desk = (await pool.query('SELECT balance, lifetime_in, lifetime_sold, lifetime_bought FROM desk_inventory WHERE id=1')).rows[0]
    || { balance: 0, lifetime_in: 0, lifetime_sold: 0, lifetime_bought: 0 };
  push('desk inventory backed', Number(desk.balance),
    Number(desk.lifetime_in) + Number(desk.lifetime_bought) - Number(desk.lifetime_sold), 0.001,
    { lifetimeIn: Number(desk.lifetime_in), lifetimeSold: Number(desk.lifetime_sold), lifetimeBought: Number(desk.lifetime_bought) });
  const recycled = await sum(pool, "currency='omr' AND reason='desk:recycle'");
  push('desk inventory ledgered', Number(desk.lifetime_in), recycled, 0.001, { recycled });
  const sold = await sum(pool, "currency='omr' AND reason='desk:sale'");
  push('desk sales ledgered', Number(desk.lifetime_sold), sold, 0.001, { sold });

  const depositedBooked = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM omr_deposits WHERE real AND account_id IS NOT NULL');
  const depositedLedger = await sum(pool, "currency='omr' AND reason='omr:deposit'");
  push('omr deposits backed', depositedBooked, depositedLedger, 0.001, { depositedBooked, depositedLedger });

  const aucBids = -(await sum(pool, "currency='omr' AND reason='auction:bid'"));
  const aucRefunds = await sum(pool, "currency='omr' AND reason='auction:refund'");
  const aucWins = -(await sum(pool, "currency='omr' AND reason='auction:win'"));
  const aucConsign = await sum(pool, "currency='omr' AND reason='auction:consign'");
  const aucTake = -(await sum(pool, "currency='omr' AND reason='auction:take'"));
  push('auction escrow', auctionEscrow, aucBids - aucRefunds - aucWins - aucConsign - aucTake, 0.001);

  const cashAuctionEscrow = await withSavepoint(
    pool,
    'inv_cash_auctions',
    () => one(pool, "SELECT COALESCE(SUM(current_bid),0) s FROM cash_auctions WHERE status='live'"),
    0,
  );
  const cashAucBids = -(await sum(pool, "currency='cash' AND reason='cash_auction:bid'"));
  const cashAucRefunds = await sum(pool, "currency='cash' AND reason='cash_auction:refund'");
  const cashAucWins = -(await sum(pool, "currency='cash' AND reason='cash_auction:win'"));
  push('cash auction escrow', cashAuctionEscrow, cashAucBids - cashAucRefunds - cashAucWins);

  const carsHeld = await one(pool, 'SELECT COUNT(*) s FROM cars');
  const boosts = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='gta' AND outcome='success'");
  const melts = txGroups.reduce((n, g) => n + (g.currency === 'ammo' && g.reason === 'melt' && g.hasChar ? g.cnt : 0), 0);
  const fences = txGroups.reduce((n, g) => n + (g.reason === 'fence' ? g.cnt : 0), 0);
  const deaths = (await pool.query("SELECT props FROM telemetry WHERE event='death'")).rows;
  const parseProps = (raw: DomainValue) => {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)) || {}; } catch { return {}; }
  };
  const deathCars = deaths.reduce((a: DomainValue, r: DomainValue) => a + Number(parseProps(r.props).cars || 0), 0);
  const npcCarGrants = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='npc:car' AND outcome='grant'");
  const npcCarRetires = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='npc:car' AND outcome='retire'");
  const salvageCarSinks = await one(pool, "SELECT COUNT(*) s FROM rng_audit WHERE action='worldgraph:salvage' AND outcome='salvage'");
  const reimportedCars = await one(pool, "SELECT COALESCE(SUM(amount),0) s FROM nft_reimports WHERE kind='car' AND status='applied'");
  const cp = await withSavepoint(
    pool,
    'inv_car_checkpoint',
    async () => (await pool.query(
      "SELECT baseline_drift, reason FROM invariant_checkpoints WHERE name='car conservation'",
    )).rows[0] as { baseline_drift?: number | string; reason?: string } | undefined,
    undefined,
  );
  const carCheckpointDrift = cp ? Number(cp.baseline_drift || 0) : 0;
  const carCheckpointReason: string | null = cp?.reason ? String(cp.reason) : null;
  const rawCarRhs = boosts + npcCarGrants + reimportedCars - melts - fences - deathCars - npcCarRetires - salvageCarSinks;
  const rawCarDrift = carsHeld - rawCarRhs;
  const historicalPruneSuspected = (melts + fences > boosts + npcCarGrants + reimportedCars + Math.max(0, carCheckpointDrift))
    || (npcCarRetires > npcCarGrants + Math.max(0, carCheckpointDrift));
  push(
    'car conservation',
    carsHeld,
    rawCarRhs + carCheckpointDrift,
    0,
    {
      boosts,
      npcCarGrants,
      melts,
      fences,
      deathCars,
      npcCarRetires,
      salvageCarSinks,
      reimportedCars,
      rawDrift: rawCarDrift,
      ...(historicalPruneSuspected ? { historicalPruneSuspected: true } : {}),
      ...(carCheckpointReason ? { checkpointDrift: carCheckpointDrift, checkpointReason: carCheckpointReason } : {}),
    },
  );

  for (const cur of ['cb', 'ammo']) {
    const held = await one(pool, `SELECT COALESCE(SUM(${cur}),0) s FROM characters`);
    const inEscrow = await one(pool, `SELECT COALESCE(SUM(qty),0) s FROM listings WHERE item_kind='${cur}'`);
    const banked = cur === 'ammo' ? await one(pool, 'SELECT COALESCE(SUM(ammo_bank),0) s FROM gangs') : 0;
    const ledgered = await sum(pool, `currency='${cur}'`);
    const start = cur === 'ammo' ? 25 * charCount : 0;
    push(`${cur} conservation`, held + inEscrow + banked, start + ledgered);
  }

  const insurancePool = await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM convoy_insurance');
  const premiumsIn = -(await sum(pool, "currency='cash' AND reason='convoy:insure'"));
  const payoutsOut = await sum(pool, "currency='cash' AND reason='convoy:payout'");
  push('convoy insurance pool', insurancePool, premiumsIn - payoutsOut);

  const bidEscrow = await one(pool, "SELECT COALESCE(SUM(bid),0) s FROM market_listings WHERE status='live' AND bidder IS NOT NULL");
  const orderRows = (await pool.query("SELECT qty, price FROM market_listings WHERE status='live' AND kind='order'")).rows;
  const orderEscrow = orderRows.reduce((a: DomainValue, r: DomainValue) => a + Number(r.qty) * Number(r.price), 0);
  const mPosted = -(await sum(pool, "currency='cash' AND reason IN ('market:bid','market:order')"));
  const mRefunded = await sum(pool, "currency='cash' AND reason='market:refund'");
  const mSales = await sum(pool, "currency='cash' AND reason IN ('market:sale','market:fill')");
  const mTakes = -(await sum(pool, "currency='cash' AND reason='market:take'"));
  const mDead = -(await sum(pool, "currency='cash' AND reason='market:death'"));
  const mLoot = -(await sum(pool, "currency='cash' AND reason='market:loot'"));
  push('market escrow', bidEscrow + orderEscrow, mPosted - mRefunded - mSales - mTakes - mDead - mLoot);

  const wgOrderEscrow = await one(pool, "SELECT COALESCE(SUM(escrow_remaining),0) s FROM wg_material_orders WHERE status='open'");
  const wgPosted = -(await sum(pool, "currency='cash' AND reason='market:wg:order'"));
  const wgFilled = await sum(pool, "currency='cash' AND reason='market:wg:fill'");
  const wgTakes = -(await sum(pool, "currency='cash' AND reason='market:wg:take'"));
  const wgRefunded = await sum(pool, "currency='cash' AND reason='market:wg:refund'");
  const wgDead = -(await sum(pool, "currency='cash' AND reason='market:wg:death'"));
  push('wg material order escrow', wgOrderEscrow, wgPosted - wgFilled - wgTakes - wgRefunded - wgDead);

  const loanEscrow = await one(pool, "SELECT COALESCE(SUM(principal),0) s FROM loans WHERE status='open'");
  const loanOffered = -(await sum(pool, "currency='cash' AND reason='loan:offer'"));
  const loanTaken = await sum(pool, "currency='cash' AND reason='loan:take'");
  const loanRefunded = await sum(pool, "currency='cash' AND reason='loan:refund'");
  const loanDeath = -(await sum(pool, "currency='cash' AND reason='loan:death'"));
  const loanLoot = -(await sum(pool, "currency='cash' AND reason='loan:loot'"));
  push('loan escrow', loanEscrow, loanOffered - loanTaken - loanRefunded - loanDeath - loanLoot);

  const omrPledged = await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM loans WHERE status='active'")
    + await one(pool, "SELECT COALESCE(SUM(collateral_omr),0) s FROM collateral_loan_requests WHERE status='open'");
  const plIn = -(await sum(pool, "currency='omr' AND reason='loan:pledge'"));
  const plBack = await sum(pool, "currency='omr' AND reason='loan:pledge:return'");
  const plSeized = await sum(pool, "currency='omr' AND reason='loan:seize:omr'");
  const plLooted = await sum(pool, "currency='omr' AND reason='loan:pledge:loot'");
  push('loan omr pledge escrow', omrPledged, plIn - plBack - plSeized - plLooted, 0.001);

  const dropMinted = await sum(pool, "currency='omr' AND reason='drop:claim'");
  const dropClaimed = await one(pool, 'SELECT COALESCE(SUM(omr),0) s FROM drop_allocations WHERE claimed');
  push('drop claims ledgered', dropMinted, dropClaimed, 0.001);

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
  const concDeath = -(await sum(pool, "currency='cash' AND reason='concession:death'"));
  push('concession auction escrow', concEscrow, concBid - concRefund - concWin - concDeath);

  const b2bEscrow = await one(pool, "SELECT COALESCE(SUM(price),0) s FROM business_b2b_orders WHERE status='open'");
  const b2bPosted = -(await sum(pool, "currency='cash' AND reason='b2b:post'"));
  const b2bPaid = await sum(pool, "currency='cash' AND reason='b2b:pay'");
  const b2bTakes = -(await sum(pool, "currency='cash' AND reason='b2b:take'"));
  const b2bRefunded = await sum(pool, "currency='cash' AND reason='b2b:refund'");
  const b2bDeath = -(await sum(pool, "currency='cash' AND reason='b2b:death'"));
  push('b2b order escrow', b2bEscrow, b2bPosted - b2bPaid - b2bTakes - b2bRefunded - b2bDeath);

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

  // Wave 8 §10.4 escrow checks: bodyguard hazard escrows, infrastructure sabotage contracts, commission lobby pots, street deed buy offers, and parimutuel war/turf books.
  const bgEscrow = await one(pool, 'SELECT COALESCE(SUM(bonus),0) s FROM bodyguard_escrow');
  const bgPosted = -(await sum(pool, "currency='cash' AND reason='bodyguard:escrow:post'"));
  const bgPaid = await sum(pool, "currency='cash' AND reason='bodyguard:escrow:pay'");
  const bgTakes = -(await sum(pool, "currency='cash' AND reason='bodyguard:escrow:take'"));
  const bgRefunded = await sum(pool, "currency='cash' AND reason='bodyguard:escrow:refund'");
  const bgDeath = -(await sum(pool, "currency='cash' AND reason='bodyguard:escrow:death'"));
  push('bodyguard hazard escrow', bgEscrow, bgPosted - bgPaid - bgTakes - bgRefunded - bgDeath);

  const sabEscrow = await one(pool, "SELECT COALESCE(SUM(reward),0) s FROM sabotage_contracts WHERE status='open'");
  const sabPosted = -(await sum(pool, "currency='cash' AND reason IN ('sabotage:post','sabotage:gang:post')"));
  const sabPaid = await sum(pool, "currency='cash' AND reason='sabotage:pay'");
  const sabTakes = -(await sum(pool, "currency='cash' AND reason='sabotage:take'"));
  const sabRefunded = await sum(pool, "currency='cash' AND reason IN ('sabotage:refund','sabotage:gang:refund')");
  const sabDeath = -(await sum(pool, "currency='cash' AND reason='sabotage:death'"));
  push('sabotage contract escrow', sabEscrow, sabPosted - sabPaid - sabTakes - sabRefunded - sabDeath);

  const lobEscrow = await one(pool, "SELECT COALESCE(SUM(amount),0) s FROM commission_lobby_pots WHERE status='open'");
  const lobPosted = -(await sum(pool, "currency='cash' AND reason IN ('lobby:post','lobby:gang:post')"));
  const lobPaid = await sum(pool, "currency='cash' AND reason='lobby:gang:pay'");
  const lobTakes = -(await sum(pool, "currency='cash' AND reason='lobby:take'"));
  const lobRefunded = await sum(pool, "currency='cash' AND reason IN ('lobby:refund','lobby:gang:refund')");
  const lobDeath = -(await sum(pool, "currency='cash' AND reason='lobby:death'"));
  push('commission lobby escrow', lobEscrow, lobPosted - lobPaid - lobTakes - lobRefunded - lobDeath);

  const doEscrow = await one(pool, "SELECT COALESCE(SUM(amount),0) s FROM street_deed_offers WHERE status='open'");
  const doPosted = -(await sum(pool, "currency='cash' AND reason='deed:offer:post'"));
  const doPaid = await sum(pool, "currency='cash' AND reason='deed:offer:pay'");
  const doTakes = -(await sum(pool, "currency='cash' AND reason='deed:offer:take'"));
  const doRefunded = await sum(pool, "currency='cash' AND reason='deed:offer:refund'");
  const doDeath = -(await sum(pool, "currency='cash' AND reason='deed:offer:death'"));
  push('deed offer escrow', doEscrow, doPosted - doPaid - doTakes - doRefunded - doDeath);

  const wbEscrow = await one(pool, "SELECT COALESCE(SUM(b.amount),0) s FROM war_book_bets b JOIN war_book_pools p ON p.id=b.pool_id WHERE p.status='open'");
  const wbPosted = -(await sum(pool, "currency='cash' AND reason='war_book:bet'"));
  const wbWins = await sum(pool, "currency='cash' AND reason='war_book:win'");
  const wbPurse = await sum(pool, "currency='cash' AND reason='war_book:purse'");
  const wbRefunds = await sum(pool, "currency='cash' AND reason='war_book:refund'");
  const wbTakes = -(await sum(pool, "currency='cash' AND reason='war_book:take'"));
  const wbDeath = -(await sum(pool, "currency='cash' AND reason='war_book:death'"));
  push('war book escrow', wbEscrow, wbPosted - wbWins - wbPurse - wbRefunds - wbTakes - wbDeath);

  const contestEscrow = await one(pool, 'SELECT COALESCE(SUM(amount),0) s FROM district_bids');
  const claimStaked = -(await sum(pool, "currency='cash' AND reason='turf:claim'"));
  const claimHome = await sum(pool, "currency='cash' AND reason='turf:claim:refund'");
  const claimBurn = -(await sum(pool, "currency='cash' AND reason='turf:claim:burn'"));
  push('turf contest escrow', contestEscrow, claimStaked - claimHome - claimBurn);

  const housePool = await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM loan_house');
  const houseFund = await sum(pool, "currency='cash' AND reason='loan:house:fund'");
  const houseVig = await sum(pool, "currency='cash' AND reason='loan:house:vig'");
  const houseRepay = -(await sum(pool, "currency='cash' AND reason='loan:house:repay'"));
  const houseSeize = -(await sum(pool, "currency='cash' AND reason='loan:house:seize'"));
  const houseTake = await sum(pool, "currency='cash' AND reason='loan:house:take'");
  push('loan house pool', housePool, houseFund + houseVig + houseRepay + houseSeize - houseTake);

  const boxEscrow = await one(pool, "SELECT COALESCE(SUM(b.amount),0) s FROM boxing_bets b JOIN boxing_bouts o ON o.id=b.bout_id WHERE o.status='booked'");
  const boxPosted = -(await sum(pool, "currency='cash' AND reason='boxing:bet'"));
  const boxWins = await sum(pool, "currency='cash' AND reason='boxing:bet:win'");
  const boxRefunds = await sum(pool, "currency='cash' AND reason='boxing:bet:refund'");
  const boxPurse = await sum(pool, "currency='cash' AND reason='boxing:purse:main'");
  const boxChampWin = await sum(pool, "currency='cash' AND reason='boxing:win'");
  const boxTake = -(await sum(pool, "currency='cash' AND reason='boxing:bet:take'"));
  const boxDeath = -(await sum(pool, "currency='cash' AND reason='boxing:bet:death'"));
  push('boxing bet escrow', boxEscrow, boxPosted - boxWins - boxRefunds - boxPurse - boxChampWin - boxTake - boxDeath);

  const denRow = (await pool.query('SELECT profit, distributed FROM den_volume WHERE id=1')).rows[0];
  if (denRow) {
    const denBets = -(await sum(pool, "currency='cash' AND reason LIKE 'casino:bet:%'"));
    const denWins = await sum(pool, "currency='cash' AND reason LIKE 'casino:win:%'");
    push('den profit', Number(denRow.profit), denBets - denWins);
    const denTakes = -(await sum(pool, "currency='cash' AND reason='casino:take'"));
    const denRake = await sum(pool, "currency='cash' AND reason='casino:rakeback'");
    push('den distributions', Number(denRow.distributed), denTakes + denRake);
  }

  const trEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM poker_tournaments WHERE status='open'");
  const trPosted = -(await sum(pool, "currency='cash' AND reason='casino:tourney:buyin'"));
  const trWins = await sum(pool, "currency='cash' AND reason='casino:tourney:win'");
  const trRefunds = await sum(pool, "currency='cash' AND reason='casino:tourney:refund'");
  const trTake = -(await sum(pool, "currency='cash' AND reason='casino:tourney:take'"));
  const trDeath = -(await sum(pool, "currency='cash' AND reason='casino:tourney:death'"));
  push('poker tourney escrow', trEscrow, trPosted - trWins - trRefunds - trTake - trDeath);

  const ringEscrow = await one(pool, 'SELECT COALESCE(SUM(stack),0) s FROM poker_ring_seats')
    + await one(pool, 'SELECT COALESCE(SUM(pot),0) s FROM poker_tables');
  const ringSit = -(await sum(pool, "currency='cash' AND reason='casino:ring:sit'"));
  const ringLeave = await sum(pool, "currency='cash' AND reason='casino:ring:leave'");
  const ringTake = -(await sum(pool, "currency='cash' AND reason='casino:ring:take'"));
  const ringDeath = -(await sum(pool, "currency='cash' AND reason='casino:ring:death'"));
  push('ring poker escrow', ringEscrow, ringSit - ringLeave - ringTake - ringDeath);

  const gpEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM grand_prix WHERE status='open'");
  const gpPosted = -(await sum(pool, "currency='cash' AND reason='race:gp:buyin'"));
  const gpWins = await sum(pool, "currency='cash' AND reason='race:gp:win'");
  const gpRefunds = await sum(pool, "currency='cash' AND reason='race:gp:refund'");
  const gpTake = -(await sum(pool, "currency='cash' AND reason='race:gp:take'"));
  const gpDeath = -(await sum(pool, "currency='cash' AND reason='race:gp:death'"));
  push('grand prix escrow', gpEscrow, gpPosted - gpWins - gpRefunds - gpTake - gpDeath);

  const skEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM stakes_races WHERE status='open'");
  const skPosted = -(await sum(pool, "currency='cash' AND reason='stable:stakes:buyin'"));
  const skWins = await sum(pool, "currency='cash' AND reason='stable:stakes:win'");
  const skRefunds = await sum(pool, "currency='cash' AND reason='stable:stakes:refund'");
  const skTake = -(await sum(pool, "currency='cash' AND reason='stable:stakes:take'"));
  const skDeath = -(await sum(pool, "currency='cash' AND reason='stable:stakes:death'"));
  push('stakes escrow', skEscrow, skPosted - skWins - skRefunds - skTake - skDeath);

  const fuEscrow = await one(pool, "SELECT COALESCE(SUM(pool),0) s FROM futurities WHERE status='open'");
  const fuPosted = -(await sum(pool, "currency='cash' AND reason='casino:futurity:bet'"));
  const fuWins = await sum(pool, "currency='cash' AND reason='casino:futurity:win'");
  const fuRefunds = await sum(pool, "currency='cash' AND reason='casino:futurity:refund'");
  const fuPurse = await sum(pool, "currency='cash' AND reason='casino:futurity:purse'");
  const fuTake = -(await sum(pool, "currency='cash' AND reason='casino:futurity:take'"));
  const fuDeath = -(await sum(pool, "currency='cash' AND reason='casino:futurity:death'"));
  push('futurity escrow', fuEscrow, fuPosted - fuWins - fuRefunds - fuPurse - fuTake - fuDeath);

  const acquisitionBudgets = (await pool.query('SELECT * FROM agent_acquisition_budgets')).rows;
  const acquisitionClaims = (await pool.query(
    `SELECT c.*, recruiter.agent_flag recruiter_agent, recruit.agent_flag recruit_agent
       FROM agent_referral_claims c
       LEFT JOIN account_persistent recruiter ON recruiter.account_id=c.recruiter_account
       LEFT JOIN account_persistent recruit ON recruit.account_id=c.recruit_account`,
  )).rows;
  const acquisitionIssues: DomainValue[] = [];
  for (const budget of acquisitionBudgets) {
    const paidClaims = acquisitionClaims.filter((claim: DomainValue) => claim.budget_id === budget.id && claim.state === 'paid');
    const claimAmount = paidClaims.reduce((total: DomainValue, claim: DomainValue) => total + Number(claim.amount), 0);
    const liabilityCap = Number(budget.liability_cap);
    const reserved = Number(budget.reserved);
    const paid = Number(budget.paid);
    const maxRecruits = Number(budget.max_recruits);
    const qualifiedCount = paidClaims.filter((claim: DomainValue) => claim.milestone === 'qualified_activation').length;
    const retainedCount = paidClaims.filter((claim: DomainValue) => claim.milestone === 'retained_collaborator').length;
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
    const budgetExists = claim.budget_id == null || acquisitionBudgets.some((budget: DomainValue) => budget.id === claim.budget_id);
    const recruitWasAgent = claim.recruit_agent_at_claim === undefined ? Boolean(claim.recruit_agent) : Boolean(claim.recruit_agent_at_claim);
    if (!['held', 'paid'].includes(claim.state)
      || !claim.recruiter_agent || recruitWasAgent
      || (claim.state === 'held' && Number(claim.amount) !== 0)
      || (claim.state === 'paid' && (Number(claim.amount) < 1 || !claim.budget_id))
      || !budgetExists) {
      acquisitionIssues.push(`claim:${claim.recruit_account}:${claim.milestone}`);
    }
  }
  push('agent acquisition budget accounting', acquisitionIssues.length, 0, 0, { issues: acquisitionIssues });
  const paidAgentClaims = acquisitionClaims.filter((claim: DomainValue) => claim.state === 'paid').reduce((total: DomainValue, claim: DomainValue) => total + Number(claim.amount), 0);
  const agentReferralLedger = await sum(pool, "currency='cash' AND reason IN ('referral:agent_qualified','referral:agent_retained')");
  push('agent referral claim ledger', paidAgentClaims, agentReferralLedger, 0);

  const openRetainerEscrow = await one(pool, "SELECT COALESCE(SUM(reward), 0) s FROM agent_retainers WHERE status IN ('open', 'paused', 'accepted')");
  const retainerPosted = -(await sum(pool, "currency='cash' AND reason='syndicate:retainer:post'"));
  const retainerPaid = await sum(pool, "currency='cash' AND reason='syndicate:retainer:pay'");
  const retainerCancelled = await sum(pool, "currency='cash' AND reason='syndicate:retainer:cancel'");
  const retainerDeath = -(await sum(pool, "currency='cash' AND reason='syndicate:retainer:death'"));
  push('agent retainer escrow', openRetainerEscrow, retainerPosted - retainerPaid - retainerCancelled - retainerDeath, 0);

  // R2-H2-007: Syndicate tribute escrow & street_tax cash pool conservation checks.
  const synStats = await withSavepoint(
    pool,
    'inv_syndicate_tribute',
    async () => ({
      synPending: await one(pool, 'SELECT COALESCE(SUM(pending_cash),0) s FROM syndicate_tribute'),
      synLifetime: await one(pool, 'SELECT COALESCE(SUM(lifetime_cash),0) s FROM syndicate_tribute'),
      synInvalidRows: await one(pool, 'SELECT COUNT(*) s FROM syndicate_tribute WHERE pending_cash < 0 OR lifetime_cash < 0 OR pending_cash > lifetime_cash'),
    }),
    { synPending: 0, synLifetime: 0, synInvalidRows: 0 },
  );
  const { synPending, synLifetime, synInvalidRows } = synStats;
  const synAccrued = -(await sum(pool, "currency='cash' AND reason='syndicate:accrue'"));
  const synClaimed = await sum(pool, "currency='cash' AND reason='syndicate:rebate'");
  const synDeath = -(await sum(pool, "currency='cash' AND reason='syndicate:death'"));
  const synExpected = synAccrued > 0 ? (synAccrued - synClaimed - synDeath) : (synLifetime - synClaimed - synDeath);
  push('syndicate tribute escrow', synPending, synExpected, 0, {
    accrued: synAccrued,
    lifetimeCash: synLifetime,
    claimed: synClaimed,
    death: synDeath,
    invalidRows: synInvalidRows,
  });
  if (synInvalidRows > 0) checks[checks.length - 1].ok = false;

  const streetTaxPool = await one(pool, 'SELECT COALESCE(SUM(pool),0) s FROM street_tax');
  const streetTaxInvalid = !Number.isFinite(streetTaxPool) || streetTaxPool < 0;
  push('street_tax cash pool', streetTaxInvalid ? (Number.isFinite(streetTaxPool) ? streetTaxPool : -1) : 0, 0, 0, {
    pool: Number.isFinite(streetTaxPool) ? streetTaxPool : null,
  });

  const negativeStacks = await one(pool, 'SELECT COUNT(*) s FROM item_stacks WHERE quantity < 0');
  const stackRows = (await pool.query('SELECT owner_scope, owner_id, template_id, quality, quantity FROM item_stacks')).rows;
  const stackEventRows = (await pool.query(
    `SELECT COALESCE(to_owner_scope, from_owner_scope) AS owner_scope,
            COALESCE(to_owner_id, from_owner_id) AS owner_id,
            template_id, quality, quantity_delta, quantity_before, quantity_after, sequence
       FROM item_events
      WHERE event_kind IN ('stack_granted', 'stack_consumed')
      ORDER BY sequence ASC`,
  )).rows;
  const stackKey = (r: DomainValue) => `${r.owner_scope}|${r.owner_id}|${r.template_id}|${r.quality || 'standard'}`;
  const eventSummary = new Map<string, { firstBefore: number; netDelta: number; lastAfter: number }>();
  for (const ev of stackEventRows) {
    const k = stackKey(ev);
    const cur = eventSummary.get(k);
    const delta = Number(ev.quantity_delta || 0);
    const after = Number(ev.quantity_after || 0);
    if (!cur) eventSummary.set(k, { firstBefore: Number(ev.quantity_before || 0), netDelta: delta, lastAfter: after });
    else { cur.netDelta += delta; cur.lastAfter = after; }
  }
  const stackMap = new Map<string, number>();
  for (const s of stackRows) stackMap.set(stackKey(s), Number(s.quantity || 0));
  let stackEventMismatches = 0;
  for (const [k, ev] of eventSummary.entries()) {
    const held = stackMap.get(k) ?? 0;
    if (held !== ev.lastAfter || (ev.firstBefore === 0 && held !== ev.netDelta)) stackEventMismatches++;
  }
  for (const [k, qty] of stackMap.entries()) {
    if (qty > 0 && !eventSummary.has(k)) stackEventMismatches++;
  }
  const lockerStats = await withSavepoint(
    pool,
    'inv_gang_locker',
    async () => ({
      negativeLocker: await one(pool, 'SELECT COUNT(*) s FROM gang_material_locker WHERE qty < 0'),
      lockerOrphans: await one(
        pool,
        'SELECT COUNT(*) s FROM gang_material_locker l WHERE l.qty > 0 AND NOT EXISTS (SELECT 1 FROM gangs g WHERE g.id = l.gang_id)',
      ),
      lockerOverDonation: await one(
        pool,
        `SELECT COUNT(*) s FROM (
           SELECT l.gang_id,
                  SUM(l.qty) AS held,
                  COALESCE((SELECT SUM(d.total_units) FROM gang_material_donations d WHERE d.gang_id = l.gang_id), 0) AS donated
             FROM gang_material_locker l
            GROUP BY l.gang_id
         ) t WHERE held > donated`,
      ),
    }),
    { negativeLocker: 0, lockerOrphans: 0, lockerOverDonation: 0 },
  );
  const { negativeLocker, lockerOrphans, lockerOverDonation } = lockerStats;
  const itemStats = await withSavepoint(
    pool,
    'inv_item_instances',
    async () => {
      const negativeDurability = await one(pool, 'SELECT COUNT(*) s FROM item_durability_states WHERE remaining < 0');
      const escrowOrphans = await one(
        pool,
        `SELECT COUNT(*) s
           FROM operation_escrow oe
           LEFT JOIN item_instances ii ON ii.id = oe.item_id
          WHERE ii.id IS NULL OR ii.state <> 'escrowed' OR ii.owner_scope <> 'operation' OR ii.owner_id <> oe.operation_id`,
      );
      const unlinkedEscrowedItems = await one(
        pool,
        `SELECT COUNT(*) s
           FROM item_instances ii
          WHERE ii.state = 'escrowed'
            AND NOT EXISTS (SELECT 1 FROM operation_escrow oe WHERE oe.item_id = ii.id)
            AND NOT EXISTS (
              SELECT 1 FROM wg_tool_listings tl
               WHERE tl.item_id = ii.id
                 AND tl.status = 'open'
                 AND ii.owner_scope = 'operation'
                 AND ii.owner_id = ('market_tool:' || tl.id)
            )`,
      );
      const marketToolEscrowOrphans = await withSavepoint(
        pool,
        'inv_wg_tool_listings',
        () => one(
          pool,
          `SELECT COUNT(*) s
             FROM wg_tool_listings tl
             LEFT JOIN item_instances ii ON ii.id = tl.item_id
            WHERE tl.status = 'open'
              AND (ii.id IS NULL OR ii.state <> 'escrowed' OR ii.owner_scope <> 'operation' OR ii.owner_id <> ('market_tool:' || tl.id))`,
        ),
        0,
      );
      const itemInstanceBadOwner = await one(
        pool,
        `SELECT COUNT(*) s
           FROM item_instances ii
          WHERE ii.state = 'active' AND ii.owner_scope = 'character'
            AND NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = ii.owner_id AND c.alive)`,
      );
      return { negativeDurability, escrowOrphans, unlinkedEscrowedItems, marketToolEscrowOrphans, itemInstanceBadOwner };
    },
    { negativeDurability: 0, escrowOrphans: 0, unlinkedEscrowedItems: 0, marketToolEscrowOrphans: 0, itemInstanceBadOwner: 0 },
  );
  const { negativeDurability, escrowOrphans, unlinkedEscrowedItems, marketToolEscrowOrphans, itemInstanceBadOwner } = itemStats;
  const wgTotalIssues = negativeStacks + stackEventMismatches
    + negativeLocker + lockerOrphans + lockerOverDonation
    + negativeDurability + escrowOrphans + unlinkedEscrowedItems + marketToolEscrowOrphans + itemInstanceBadOwner;
  push('world graph stack conservation', wgTotalIssues, 0, 0, {
    negativeStacks,
    stackEventMismatches,
    negativeLocker,
    lockerOrphans,
    lockerOverDonation,
    negativeDurability,
    escrowOrphans,
    unlinkedEscrowedItems,
    marketToolEscrowOrphans,
    itemInstanceBadOwner,
  });

  const unknownSet = new Set<string>();
  for (const [cur, prefixes] of Object.entries(KNOWN_REASONS)) {
    for (const g of txGroups) {
      if (g.currency !== cur || !g.reason) continue;
      if (!prefixes.some((p: DomainValue) => knownReasonMatches(g.reason, p))) unknownSet.add(`${cur}:${g.reason}`);
    }
  }
  const unknown: DomainValue[] = [...unknownSet];
  push('reason vocabulary', unknown.length, 0, 0, { unknown });

  const ok = checks.every((c: DomainValue) => c.ok);
  return { ok, checks };
}

export async function alertDrift(pool: DbPool, failed: DomainValue, kind = 'ledger', retryDelaysMs = [1000, 4000]) {
  const event = kind === 'ledger' ? 'invariant_drift' : `${kind}_invariant_drift`;
  await pool.query('INSERT INTO telemetry (id, event, props) VALUES ($1,$2,$3)', [crypto.randomUUID(), event, JSON.stringify(failed)]);
  console.error(`🚨 ${kind === 'ledger' ? '§10.4 LEDGER' : kind.toUpperCase()} INVARIANT DRIFT:`, JSON.stringify(failed));
  let webhook = 'not_configured';
  if (process.env.INVARIANT_WEBHOOK_URL) {
    webhook = 'failed';
    const attempts = retryDelaysMs.length + 1;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(process.env.INVARIANT_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            alert: `${kind}_invariant_drift`,
            failed,
            text: webhookText(kind, failed),
            content: webhookText(kind, failed),
          }),
        });
        if (res && res.ok === false && i < attempts - 1) {
          await new Promise((r: DomainValue) => setTimeout(r, retryDelaysMs[i]));
          continue;
        }
        if (res && res.ok === false) console.error(`invariant webhook failed after ${attempts} attempts`, `HTTP ${res.status}`);
        else webhook = 'delivered';
        break;
      } catch (e: DomainValue) {
        if (i === attempts - 1) console.error(`invariant webhook failed after ${attempts} attempts`, e.message);
        else await new Promise((r: DomainValue) => setTimeout(r, retryDelaysMs[i]));
      }
    }
  }
  return { recorded: true, webhook };
}

export function webhookText(kind: DomainValue, failed: DomainValue = []) {
  const arr = Array.isArray(failed) ? failed : [failed];
  const recovered = arr.length > 0 && arr.every((f: DomainValue) => f && typeof f === 'object' && f.ok === true);
  const head = recovered ? `✅ OMERTÀ — ${kind === 'ledger' ? '§10.4 ledger' : kind} RECOVERED`
    : kind === 'test' ? '✅ OMERTÀ — alert test. This is a DRILL: alerting works, nothing is wrong.'
      : kind === 'backup' ? '🚨 OMERTÀ — BACKUPS ARE NOT RUNNING'
        : `🚨 OMERTÀ — ${kind === 'ledger' ? '§10.4 ledger' : kind} invariant drift`;
  const lines = arr.map((f: DomainValue) => {
    if (!f || typeof f !== 'object') return `• ${String(f)}`;
    if (f.drift !== undefined) return `• ${f.name}: drift ${f.drift} (balances ${f.lhs} vs ledger ${f.rhs})`;
    if (Array.isArray(f.mismatches)) {
      const details = f.mismatches.map((m: DomainValue) => `  • ${m.what}: on-chain ${m.onchain} vs backend ${m.backend}`);
      return [`• ${f.name || 'check'}`, ...details, ...(f.note ? [`  ${f.note}`] : [])].join('\n');
    }
    const rest = Object.entries(f).filter(([k]: DomainValue) => k !== 'name')
      .map(([k, v]: DomainValue) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
    return `• ${f.name || 'check'}${rest ? `: ${rest}` : ''}`;
  });
  const body = `${head}\n${lines.join('\n')}`;
  return body.length > 1900 ? `${body.slice(0, 1880)}\n… (truncated)` : body;
}

export async function validateInvariantCheckpoint(
  pool: DbPool,
  name: string,
  baselineDrift: number,
  opts: { force?: boolean; reason?: string; modActor?: string } = {},
): Promise<{ ok: boolean; rawDrift: number; error?: string }> {
  if (!Number.isSafeInteger(baselineDrift)) {
    return { ok: false, rawDrift: 0, error: 'baselineDrift must be a safe integer.' };
  }
  const inv = await runLedgerInvariants(pool, { alert: false });
  const check = (inv.checks || []).find((c: DomainValue) => c.name === name);
  if (!check) {
    return { ok: false, rawDrift: 0, error: `Unknown invariant check '${name}'.` };
  }
  const rawDrift = Number(check.rawDrift !== undefined ? check.rawDrift : check.drift);
  if (!opts.force && baselineDrift !== rawDrift) {
    return {
      ok: false,
      rawDrift,
      error: `baselineDrift (${baselineDrift}) must match observed rawDrift (${rawDrift}) unless force=true.`,
    };
  }
  await pool.query(
    'INSERT INTO telemetry (id, event, props) VALUES ($1,$2,$3)',
    [
      crypto.randomUUID(),
      'invariant_checkpoint_audit',
      JSON.stringify({
        name,
        baselineDrift,
        rawDrift,
        force: Boolean(opts.force),
        reason: String(opts.reason || ''),
        modActor: opts.modActor || null,
      }),
    ],
  );
  return { ok: true, rawDrift };
}
