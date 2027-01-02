import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// LOAN SHARKING — the Shylock (design omerta-loan-sharking-design.md). The game's first player-to-
import crypto from 'node:crypto';
import { GameError, assertNotBleeding, bumpMastery, ledger, notify, bus, track } from './game.ts';
import { LOAN, loanVig, loanOwed, paperTake, M3, EXCHANGE, carCollateralValue, levelOf, HONOR, jailed, hospitalized, safeHoused, witproActive, usd } from './rules.ts';
import { logCarCollect } from './collection.ts';
import { bumpHonor, sqlHonorDelta } from './honor.ts';
import { postBounty, refundPot } from './social/contracts.ts';

const uid = () => crypto.randomUUID();
const isWanted = (ch: CharacterRecord) => ch.wanted_until && new Date(ch.wanted_until) > new Date();
const SECURED_LOAN_MAX = Number((LOAN as DomainValue).SECURED_MAX || 25_000_000);
const MAX_OMR_COLLATERAL_LTV_MULT = 10;

function parseStrictInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

function parseStrictNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseOptionalNonNegInt(raw: unknown, fallback: number, errCode: string, errMsg: string): number {
  if (raw === undefined || raw === null) return fallback;
  const n = parseStrictInt(raw);
  if (n === null || n < 0) throw new GameError(errCode, errMsg);
  return n;
}

const welsherInheritedKey = (borrowerId: DomainValue, lenderId: DomainValue) =>
  `welsher_inherited:${String(borrowerId)}:${String(lenderId)}`;

async function isAgentAccount(client: PoolClientLike, accountId: DomainValue): Promise<boolean> {
  if (!accountId) return false;
  const r = (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  return Boolean(r?.agent_flag);
}

async function readInheritedWelsherAmount(client: PoolClientLike, borrowerId: DomainValue, lenderId: DomainValue): Promise<number> {
  const row = (await client.query(
    'SELECT props FROM telemetry WHERE id=$1',
    [welsherInheritedKey(borrowerId, lenderId)],
  )).rows[0];
  if (!row?.props) return 0;
  try {
    const parsed = typeof row.props === 'object' ? row.props : JSON.parse(String(row.props));
    return Math.max(0, Math.floor(Number(parsed?.inheritedAmount || 0)));
  } catch {
    return 0;
  }
}

async function setInheritedWelsherAmount(client: PoolClientLike, borrowerId: DomainValue, lenderId: DomainValue, amount: number): Promise<void> {
  const key = welsherInheritedKey(borrowerId, lenderId);
  const next = Math.max(0, Math.floor(Number(amount || 0)));
  if (next <= 0) {
    await client.query('DELETE FROM telemetry WHERE id=$1', [key]);
    return;
  }
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props, at)
     VALUES ($1, NULL, 'welsher_inherited', $2, now())
     ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
    [key, JSON.stringify({ borrowerId: String(borrowerId), lenderId: String(lenderId), inheritedAmount: next })],
  );
}

async function addInheritedWelsherAmount(client: PoolClientLike, borrowerId: DomainValue, lenderId: DomainValue, delta: number): Promise<void> {
  const d = Math.max(0, Math.floor(Number(delta || 0)));
  if (d <= 0) return;
  const cur = await readInheritedWelsherAmount(client, borrowerId, lenderId);
  await setInheritedWelsherAmount(client, borrowerId, lenderId, cur + d);
}

async function isCarOnActiveConvoy(client: PoolClientLike, carId: string): Promise<boolean> {
  return Boolean((await client.query(
    "SELECT 1 FROM convoy_contracts cc JOIN convoys c ON c.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND c.status IN ('loading','transit') LIMIT 1",
    [carId],
  )).rows[0]);
}

async function isCarInOpenGrandPrix(client: PoolClientLike, carId: string): Promise<boolean> {
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
  if (!st?.current) return false;
  const g = (await client.query("SELECT id FROM grand_prix WHERE id=$1 AND status='open'", [st.current])).rows[0];
  if (!g) return false;
  return Boolean((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`gp_car:${g.id}:${carId}`])).rows[0]);
}

async function postWantedBounty(client: PoolClientLike, targetId: DomainValue, h: DomainValue, callerCh: CharacterRecord | null = null) {
  const tgt = (await client.query('SELECT respect FROM characters WHERE id=$1', [targetId])).rows[0];
  if (!tgt || levelOf(Number(tgt.respect)) < LOAN.WANTED_MIN_LVL) return;
  const prePot = (await client.query("SELECT expires_at FROM bounties WHERE target_character=$1 AND kind='kill'", [targetId])).rows[0];
  if (prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000) {
    const skip = new Set<string>([String(targetId), ...(callerCh?.id ? [String(callerCh.id)] : [])]);
    const preFunders = (await client.query(
      "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind='kill' AND NOT funder_gang AND contributor <> 'HOUSE'",
      [targetId],
    )).rows.map((r: DomainValue) => String(r.contributor)).filter((id: string) => !skip.has(id)).sort();
    for (const id of preFunders) {
      await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
    }
    const preGangFunders = (await client.query(
      "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind='kill' AND funder_gang",
      [targetId],
    )).rows.map((r: DomainValue) => String(r.contributor)).sort();
    for (const id of preGangFunders) {
      await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
    }
  }
  const pot = (await client.query("SELECT amount, expires_at FROM bounties WHERE target_character=$1 AND kind='kill' FOR UPDATE", [targetId])).rows[0];
  const live = Boolean(pot && !(pot.expires_at && new Date(pot.expires_at) <= new Date()));
  if (pot && !live) {
    const { selfRefund } = await refundPot(client, targetId, 'kill', callerCh?.id || null);
    if (callerCh && selfRefund > 0) callerCh.cash = Number(callerCh.cash) + selfRefund;
  }
  const already = (await client.query("SELECT 1 FROM bounty_contributors WHERE target_character=$1 AND kind='kill' AND contributor='HOUSE'", [targetId])).rows[0];
  if (already) return; // already has a standing price on their head
  const bounty = LOAN.WANTED_BOUNTY;
  const poolRow = (await client.query('SELECT pool FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
  if (!poolRow || Number(poolRow.pool) < bounty) return; // never drive the confiscation pool negative
  const wantedExp = new Date(Date.now() + LOAN.WANTED_MS);
  if (live) { // ride a player's existing live kill pot — top it up, keep it live for the pursuit window
    const exp = pot.expires_at && new Date(pot.expires_at) > wantedExp ? new Date(pot.expires_at) : wantedExp;
    await client.query("UPDATE bounties SET amount=$2, expires_at=$3 WHERE target_character=$1 AND kind='kill'", [targetId, Number(pot.amount) + bounty, exp]);
  } else {
    await client.query("INSERT INTO bounties (target_character, kind, amount, posted_by, reason, expires_at) VALUES ($1,'kill',$2,'HOUSE',$3,$4)", [targetId, bounty, 'WANTED — welshed on a debt', wantedExp]);
  }
  await client.query("INSERT INTO bounty_contributors (target_character, kind, contributor, amount) VALUES ($1,'kill','HOUSE',$2)", [targetId, bounty]);
  await client.query('UPDATE street_tax SET pool = pool - $1 WHERE id=1', [bounty]);
  await h.ledger(client, { currency: 'cash', amount: -bounty, reason: 'bounty:wanted', counterparty: targetId });
}

export async function payVig(client: PoolClientLike, hLedger: DomainValue, vig: DomainValue) {
  const houseShare = Math.floor(vig * LOAN.HOUSE_VIG_BPS / 10000);
  const poolShare = vig - houseShare;
  if (poolShare > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [poolShare]);
    await hLedger(client, { currency: 'cash', amount: -poolShare, reason: 'loan:vig' });
  }
  if (houseShare > 0) {
    await client.query('UPDATE loan_house SET pool = pool + $1 WHERE id=1', [houseShare]);
    await hLedger(client, { currency: 'cash', amount: houseShare, reason: 'loan:house:vig' });
  }
}

function borrowerCreditGrade(repaid: number, defaulted: number, honor: number, welsher: boolean) {
  if (welsher || defaulted >= 2) return 'Welsher';
  if (defaulted === 1) return 'C';
  if (repaid >= 5 && honor >= 25) return 'AAA';
  if (repaid >= 2 && honor >= 0) return 'A';
  return 'B';
}

export async function loanBoard(pool: DomainValue, ch: DomainValue) {
  const boardRow = (await pool.query(
    `SELECT
       COALESCE((SELECT json_agg(t) FROM (
         SELECT borrower_character,
                COUNT(*) FILTER (WHERE status='repaid')::int AS repaid,
                COUNT(*) FILTER (WHERE status='collected')::int AS defaulted
           FROM loans
          WHERE status IN ('repaid','collected') AND borrower_character IS NOT NULL
          GROUP BY borrower_character
       ) t), '[]'::json) AS hist_rows,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT l.id, l.principal, l.rate, l.hours, l.collateral_min, l.collateral_omr, l.offered_to, c.name AS lender, l.lender_character
           FROM loans l JOIN characters c ON c.id = l.lender_character
          WHERE l.status='open' AND (l.offered_to IS NULL OR l.offered_to=$1 OR l.lender_character=$1)
          ORDER BY l.offered_at DESC LIMIT 50
       ) t), '[]'::json) AS offers,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT l.id, l.principal, l.rate, l.due_at, l.lender_character, l.borrower_character, l.collateral_car, l.collateral_omr, l.for_sale, l.inherited,
                lc.name AS lender, bc.name AS borrower
           FROM loans l JOIN characters lc ON lc.id=l.lender_character
           LEFT JOIN characters bc ON bc.id=l.borrower_character
          WHERE l.status='active' AND (l.lender_character=$1 OR l.borrower_character=$1)
       ) t), '[]'::json) AS active,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT l.id, l.principal, l.rate, l.due_at, l.for_sale, l.collateral_car, l.collateral_omr, l.lender_character, l.borrower_character, l.inherited,
                lc.name AS lender, bc.name AS borrower, bc.welsher AS borrower_welsher, bc.honor AS borrower_honor
           FROM loans l JOIN characters lc ON lc.id=l.lender_character
           JOIN characters bc ON bc.id=l.borrower_character
          WHERE l.status='active' AND l.for_sale IS NOT NULL ORDER BY l.for_sale ASC LIMIT 50
       ) t), '[]'::json) AS paper,
       (SELECT pool FROM loan_house WHERE id=1) AS house_pool,
       (SELECT row_to_json(t) FROM (
         SELECT id, principal, rate, due_at
           FROM loans
          WHERE borrower_character=$1 AND lender_character='HOUSE' AND status='active'
          LIMIT 1
       ) t) AS marker,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.*, cr.model_id, cr.trim_id, cr.dmg, bc.honor AS borrower_honor, bc.welsher AS borrower_welsher
           FROM collateral_loan_requests r
           LEFT JOIN cars cr ON cr.id = r.collateral_car_id
           LEFT JOIN characters bc ON bc.id = r.borrower_id
          WHERE r.status='open' AND (r.expires_at > now() OR r.borrower_id=$1)
          ORDER BY r.created_at DESC LIMIT 30
       ) t), '[]'::json) AS requests,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT DISTINCT ON (l.borrower_character)
                l.id AS loan_id, l.borrower_character, bc.name AS borrower,
                COALESCE(wd.amount, 0) AS shortfall, bc.welsher
           FROM loans l
           JOIN characters bc ON bc.id = l.borrower_character AND bc.alive
           LEFT JOIN welsher_debts wd ON wd.borrower_id = l.borrower_character AND wd.lender_id = l.lender_character
          WHERE l.status='collected' AND l.lender_character=$1
            AND (COALESCE(wd.amount, 0) > 0 OR bc.welsher)
          ORDER BY l.borrower_character, l.due_at DESC
          LIMIT 20
       ) t), '[]'::json) AS collected_defaulters`,
    [ch.id],
  )).rows[0] || {};
  const histRows = Array.isArray(boardRow.hist_rows) ? boardRow.hist_rows : [];
  const creditHist = new Map<string, { repaid: number; defaulted: number }>();
  for (const hr of histRows) {
    creditHist.set(String(hr.borrower_character), {
      repaid: Number(hr.repaid || 0),
      defaulted: Number(hr.defaulted || 0),
    });
  }
  const creditFor = (charId: DomainValue, honorVal: DomainValue, welsherVal: DomainValue) => {
    const rec = creditHist.get(String(charId || '')) || { repaid: 0, defaulted: 0 };
    const honor = Math.floor(Number(honorVal || 0));
    const welsher = Boolean(welsherVal);
    return {
      grade: borrowerCreditGrade(rec.repaid, rec.defaulted, honor, welsher),
      repaid: rec.repaid,
      defaulted: rec.defaulted,
      honor,
    };
  };
  const offers = (Array.isArray(boardRow.offers) ? boardRow.offers : [])
    .map((r: DomainValue) => ({ id: r.id, principal: Number(r.principal), rate: Number(r.rate), hours: r.hours,
      owed: loanOwed(r.principal, r.rate), lender: r.lender, mine: r.lender_character === ch.id,
      collateralMin: Number(r.collateral_min) || 0, collateralOmr: Number(r.collateral_omr) || 0,
      secured: Number(r.collateral_min) > 0 || Number(r.collateral_omr) > 0,
      directed: !!r.offered_to, forMe: r.offered_to === ch.id }));
  const active = (Array.isArray(boardRow.active) ? boardRow.active : [])
    .map((r: DomainValue) => ({ id: r.id, owed: loanOwed(r.principal, r.rate),
      role: r.lender_character === ch.id ? 'lender' : 'borrower',
      counterparty: r.lender_character === ch.id ? r.borrower : r.lender,
      collateral: !!r.collateral_car, pledgedOmr: Number(r.collateral_omr) || 0,
      forSale: r.for_sale != null ? Number(r.for_sale) : null,
      inherited: Boolean(r.inherited),
      dueSeconds: Math.ceil((new Date(r.due_at).getTime() - Date.now()) / 1000),
      overdue: new Date(r.due_at) <= new Date() }));
  const paper = (Array.isArray(boardRow.paper) ? boardRow.paper : [])
    .map((r: DomainValue) => {
      const overdue = new Date(r.due_at) <= new Date();
      return {
        id: r.id, price: Number(r.for_sale), owed: loanOwed(r.principal, r.rate),
        lender: r.lender, borrower: r.borrower, mine: r.lender_character === ch.id,
        borrowerMe: r.borrower_character === ch.id,
        collateral: !!r.collateral_car, pledgedOmr: Number(r.collateral_omr) || 0, borrowerWelsher: !!r.borrower_welsher,
        borrowerCredit: creditFor(r.borrower_character, r.borrower_honor, r.borrower_welsher),
        inherited: Boolean(r.inherited),
        distressed: overdue,
        dueSeconds: Math.ceil((new Date(r.due_at).getTime() - Date.now()) / 1000), overdue,
      };
    });
  const lvl = levelOf(Number(ch.respect));
  const houseCap = Math.min(LOAN.HOUSE_MAX, LOAN.HOUSE_MAX_PER_LVL * Math.max(lvl, 0));
  const marker = boardRow.marker || null;
  const house = {
    rate: LOAN.HOUSE_RATE, termHours: LOAN.HOUSE_TERM_H, min: LOAN.HOUSE_MIN, minLevel: LOAN.HOUSE_MIN_LVL,
    cap: houseCap, available: Math.min(houseCap, Math.floor(Number(boardRow.house_pool || 0))),
    eligible: lvl >= LOAN.HOUSE_MIN_LVL && !ch.welsher && !(Number(ch.welsher_debt || 0) > 0),
    yourMarker: marker ? { id: marker.id, owed: loanOwed(marker.principal, marker.rate),
      dueSeconds: Math.ceil((new Date(marker.due_at).getTime() - Date.now()) / 1000),
      overdue: new Date(marker.due_at) <= new Date() } : null,
  };
  const requests = (Array.isArray(boardRow.requests) ? boardRow.requests : []).map((r: DomainValue) => {
    const rate = Number(r.max_vig_bps) / 10000;
    const principal = Number(r.principal);
    return {
      id: r.id,
      borrowerId: r.borrower_id,
      borrower: r.borrower_name,
      borrowerCredit: creditFor(r.borrower_id, r.borrower_honor, r.borrower_welsher),
      mine: r.borrower_id === ch.id,
      district: r.district,
      principal,
      rate,
      owed: loanOwed(principal, rate),
      hours: Number(r.due_hours),
      collateralCarId: r.collateral_car_id || null,
      collateralCarVal: r.model_id ? carCollateralValue(r.model_id, r.trim_id, r.dmg) : 0,
      collateralOmr: Number(r.collateral_omr) || 0,
      expiresSeconds: Math.max(0, Math.ceil((new Date(r.expires_at).getTime() - Date.now()) / 1000)),
    };
  });
  const collectedDefaulters = (Array.isArray(boardRow.collected_defaulters) ? boardRow.collected_defaulters : [])
    .map((r: DomainValue) => ({
      loanId: r.loan_id,
      borrowerId: r.borrower_character,
      borrower: r.borrower,
      shortfall: Math.max(0, Math.floor(Number(r.shortfall || 0))),
      welsher: Boolean(r.welsher),
      minBounty: M3.BOUNTY_MIN,
      canPostBounty: true,
    }));
  return {
    offers,
    active,
    paper,
    requests,
    collectedDefaulters,
    house,
    welsherDebt: Math.max(0, Math.floor(Number(ch.welsher_debt || 0))),
    welsherLender: ch.welsher_lender || null,
    terms: {
      min: LOAN.MIN,
      max: LOAN.MAX,
      securedMax: SECURED_LOAN_MAX,
      rateMax: LOAN.RATE_MAX,
      termMaxHours: LOAN.TERM_MAX_H,
      vigBps: LOAN.VIG_BPS,
      paperTakeBps: LOAN.PAPER_TAKE_BPS,
      collateralOmrMax: LOAN.COLLATERAL_OMR_MAX,
    },
  };
}

export async function loanExactAvailability(pool: DomainValue, ch: CharacterRecord, acct: DomainValue = {}, owned: DomainValue = {}) {
  const maxCar = (owned.cars || []).filter((car: DomainValue) => !car.listed && !car.pledged && car.race_limit == null && !car.pink_slip)
    .reduce((best: DomainValue, car: DomainValue) => Math.max(best, carCollateralValue(car.model_id, car.trim_id, car.dmg)), 0);
  const canTakeOffer = !jailed(ch) && !safeHoused(ch) && !witproActive(ch) && !ch.welsher && !(Number(ch.welsher_debt || 0) > 0) && !!(await pool.query(
    `SELECT 1 FROM loans l
      WHERE l.status='open' AND l.lender_character <> $1
        AND (l.offered_to IS NULL OR l.offered_to=$1)
        AND l.collateral_min <= $2 AND l.collateral_omr <= $3
      LIMIT 1`, [ch.id, maxCar, Number(acct.omr || 0)])).rows[0];
  const canBuyPaper = !jailed(ch) && !safeHoused(ch) && !witproActive(ch) && !!(await pool.query(
    `SELECT 1 FROM loans l JOIN characters seller ON seller.id=l.lender_character AND seller.alive
      WHERE l.status='active' AND l.for_sale IS NOT NULL AND l.for_sale <= $2
        AND (l.due_at IS NULL OR l.due_at > now())
        AND l.lender_character <> $1 AND l.borrower_character <> $1
      LIMIT 1`, [ch.id, Number(ch.cash || 0)])).rows[0];
  return { canTakeOffer, canBuyPaper };
}

export function loanAvailability(ch: CharacterRecord, acct: DomainValue = {}, owned: DomainValue = {}, board: DomainValue = {}, { agent = false, exact = null }: DomainValue = {}) {
  const cash = Number(ch.cash || 0);
  const active = board.active || [];
  const hasBorrowerDebt = active.some((loan: DomainValue) => loan.role === 'borrower') || !!board.house?.yourMarker;
  const canRepay = active.some((loan: DomainValue) => loan.role === 'borrower' && cash >= Number(loan.owed || Infinity))
    || (!!board.house?.yourMarker && cash >= Number(board.house.yourMarker.owed || Infinity));
  const canLend = !jailed(ch) && !safeHoused(ch) && !witproActive(ch) && cash >= Number(board.terms?.min || LOAN.MIN);
  const collateralFits = (offer: DomainValue) => {
    if (Number(offer.collateralOmr || 0) > Number(acct.omr || 0)) return false;
    const minimum = Number(offer.collateralMin || 0);
    if (minimum <= 0) return true;
    return (owned.cars || []).some((car: DomainValue) => !car.listed && !car.pledged && car.race_limit == null && !car.pink_slip
      && carCollateralValue(car.model_id, car.trim_id, car.dmg) >= minimum);
  };
  const canTakeOffer = !jailed(ch) && !safeHoused(ch) && !witproActive(ch) && !ch.welsher && !(Number(ch.welsher_debt || 0) > 0) && !hasBorrowerDebt
    && (exact && Object.hasOwn(exact, 'canTakeOffer') ? !!exact.canTakeOffer
      : (board.offers || []).some((offer: DomainValue) => !offer.mine && (!offer.directed || offer.forMe) && collateralFits(offer)));
  const house = board.house || {};
  const canTakeHouse = !jailed(ch) && !safeHoused(ch) && !witproActive(ch) && !ch.welsher && !(Number(ch.welsher_debt || 0) > 0) && !hasBorrowerDebt && !!house.eligible
    && Number(house.available || 0) >= Number(house.min || LOAN.HOUSE_MIN);
  const canBuyPaper = !jailed(ch) && !safeHoused(ch) && !witproActive(ch)
    && (exact && Object.hasOwn(exact, 'canBuyPaper') ? !!exact.canBuyPaper
      : (board.paper || []).some((paper: DomainValue) => !paper.mine && !paper.borrowerMe && !paper.overdue
        && cash >= Number(paper.price || Infinity)));
  const canBorrow = canTakeHouse || canTakeOffer;
  const ready = canRepay || canLend || (!agent && (canBorrow || canBuyPaper));
  const policyOnly = agent && (canBorrow || canBuyPaper) && !canRepay && !canLend;
  return {
    ready, blocker: ready ? null : policyOnly ? 'policy'
      : (jailed(ch) || safeHoused(ch) || witproActive(ch)) ? 'status' : 'resource',
    canLend, canRepay, canBorrow, canTakeHouse, canTakeOffer, canBuyPaper,
  };
}

export async function takeHouseLoan(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No taking a loan from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No taking loans from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no taking markers under marshal cover.");
  if (ch.welsher || Number(ch.welsher_debt || 0) > 0) throw new GameError('welsher', 'The house knows your name. Nobody lends to a welsher — square up first.');
  const lvl = levelOf(Number(ch.respect));
  if (lvl < LOAN.HOUSE_MIN_LVL) throw new GameError('level', `The window opens at level ${LOAN.HOUSE_MIN_LVL}.`);
  const amt = parseStrictInt(amount);
  const cap = Math.min(LOAN.HOUSE_MAX, LOAN.HOUSE_MAX_PER_LVL * lvl);
  if (amt === null || !(amt >= LOAN.HOUSE_MIN && amt <= cap))
    throw new GameError('amount', `The window writes markers from ${usd(LOAN.HOUSE_MIN)} to ${usd(cap)} at your level.`);
  if ((await client.query("SELECT 1 FROM loans WHERE borrower_character=$1 AND status='active'", [ch.id])).rows[0])
    throw new GameError('maxed', 'One debt at a time — square what you owe first.');
  const preHouse = (await client.query('SELECT pool FROM loan_house WHERE id=1')).rows[0];
  let taxRow: DomainValue = null;
  if (Number(preHouse?.pool || 0) === 0) {
    const anyPrior = (await client.query("SELECT 1 FROM transactions WHERE reason LIKE 'loan:house:%' LIMIT 1")).rows[0];
    if (!anyPrior) taxRow = (await client.query('SELECT pool FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
  }
  let house = (await client.query('SELECT pool FROM loan_house WHERE id=1 FOR UPDATE')).rows[0];
  if (taxRow && Number(house?.pool || 0) === 0) {
    const anyPrior = (await client.query("SELECT 1 FROM transactions WHERE reason LIKE 'loan:house:%' LIMIT 1")).rows[0];
    if (!anyPrior) {
      const seed = Math.min(Math.floor(Number(taxRow?.pool || 0)), Number(EXCHANGE.LOAN_HOUSE_AUTO_CAP || 50000));
      if (seed >= amt) {
        await client.query('UPDATE street_tax SET pool = pool - $1 WHERE id=1', [seed]);
        await client.query('UPDATE loan_house SET pool = pool + $1 WHERE id=1', [seed]);
        await h.ledger(client, { currency: 'cash', amount: seed, reason: 'loan:house:fund' });
        house = { pool: seed };
      }
    }
  }
  if (!house || Number(house.pool) < amt)
    throw new GameError('pool', "The window can't cover that today — the house lends only what it holds.");
  await client.query('UPDATE loan_house SET pool = pool - $1 WHERE id=1', [amt]);
  ch.cash = Number(ch.cash) + amt;
  const id = uid();
  await client.query(
    `INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, due_at)
     VALUES ($1,'HOUSE',$2,$3,$4,$5,'active',$6)`,
    [id, ch.id, amt, LOAN.HOUSE_RATE, LOAN.HOUSE_TERM_H, new Date(Date.now() + LOAN.HOUSE_TERM_H * 3600000)]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: amt, reason: 'loan:house:take' });
  await track(client, ch.account_id, 'loan_house_take', { amount: amt });
  return { ok: true, id, principal: amt, rate: LOAN.HOUSE_RATE, house: true,
    owed: loanOwed(amt, LOAN.HOUSE_RATE), dueHours: LOAN.HOUSE_TERM_H };
}

export async function repayHouseLoan(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const loan = (await client.query(
    "SELECT * FROM loans WHERE borrower_character=$1 AND lender_character='HOUSE' AND status='active' FOR UPDATE", [ch.id])).rows[0];
  if (!loan) throw new GameError('no_loan', 'No marker at the window.');
  const owed = loanOwed(loan.principal, loan.rate);
  if (Number(ch.cash) < owed) throw new GameError('cash', `Squaring the marker takes ${usd(owed)} in pocket.`);
  ch.cash = Number(ch.cash) - owed;
  await bumpHonor(client, ch, HONOR.REPAY);
  await client.query('UPDATE loan_house SET pool = pool + $1 WHERE id=1', [owed]);
  await client.query("UPDATE loans SET status='repaid' WHERE id=$1", [loan.id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'loan:house:repay' });
  await track(client, ch.account_id, 'loan_house_repay', { paid: owed });
  return { ok: true, paid: owed, interest: owed - Number(loan.principal) };
}

export async function fundLoanHouse(db: DomainValue, amount: DomainValue) {
  const amt = parseStrictInt(amount);
  if (amt === null || !(amt > 0)) throw new GameError('amount', 'A real figure.');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const tax = (await client.query('SELECT pool FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (Number(tax.pool) < amt) throw new GameError('pool', "The confiscation pool can't cover that.");
    await client.query('UPDATE street_tax SET pool = pool - $1 WHERE id=1', [amt]);
    await client.query('UPDATE loan_house SET pool = pool + $1 WHERE id=1', [amt]);
    await ledger(client, { currency: 'cash', amount: amt, reason: 'loan:house:fund' });
    await client.query('COMMIT');
    return { ok: true, funded: amt };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function offerLoan(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No running your book from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before running your book.");
  if (safeHoused(ch)) throw new GameError('safe', 'No fronting money from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running your book under marshal cover.");
  const amount = parseStrictInt(body?.amount);
  const rawRate = parseStrictNumber(body?.rate);
  const vigBps = rawRate !== null ? Math.round(rawRate * 10000) : 0;
  const rate = vigBps / 10000;
  const hours = parseStrictInt(body?.hours);
  const collateralMin = parseOptionalNonNegInt(body?.collateral, 0, 'collateral', 'Collateral must be a non-negative whole dollar figure.');
  const collateralOmr = parseOptionalNonNegInt(body?.collateralOmr, 0, 'collateral_omr', 'A $OMR pledge must be a non-negative whole number.');
  const hasSecuredCar = collateralMin > 0;
  const isSecured = hasSecuredCar || collateralOmr > 0;
  const maxLoan = isSecured ? SECURED_LOAN_MAX : LOAN.MAX;
  const maxCollateral = Math.max(LOAN.COLLATERAL_MAX, isSecured && (amount ?? 0) > LOAN.MAX ? SECURED_LOAN_MAX : LOAN.COLLATERAL_MAX);
  if (amount === null || amount < LOAN.MIN || amount > maxLoan) throw new GameError('amount', `A loan is ${usd(LOAN.MIN)}–${usd(maxLoan)}.`);
  if (rawRate === null || vigBps < 1 || rate > LOAN.RATE_MAX || loanOwed(amount, rate) <= amount) {
    throw new GameError('rate', `The vig runs 0.01%–${Math.round(LOAN.RATE_MAX * 100)}% (and must accrue at least $1 interest).`);
  }
  if (hours === null || hours < LOAN.TERM_MIN_H || hours > LOAN.TERM_MAX_H) throw new GameError('hours', `Terms run ${LOAN.TERM_MIN_H}–${LOAN.TERM_MAX_H} hours.`);
  if (collateralMin > maxCollateral) throw new GameError('collateral', `Collateral tops out at ${usd(maxCollateral)}.`);
  if (collateralOmr > LOAN.COLLATERAL_OMR_MAX) throw new GameError('collateral_omr', `A $OMR pledge demand tops out at ${LOAN.COLLATERAL_OMR_MAX} $OMR.`);
  if (collateralOmr > 0 && collateralOmr * EXCHANGE.RATE > amount * MAX_OMR_COLLATERAL_LTV_MULT) {
    const maxOmrForPrincipal = Math.floor((amount * MAX_OMR_COLLATERAL_LTV_MULT) / EXCHANGE.RATE);
    throw new GameError('collateral_omr', `A $OMR pledge on a ${usd(amount)} loan tops out at ${maxOmrForPrincipal} $OMR (${MAX_OMR_COLLATERAL_LTV_MULT}× principal cap).`);
  }
  if (amount > LOAN.MAX) {
    const minCollat = Math.ceil(amount * 0.5);
    const collatVal = collateralMin + collateralOmr * EXCHANGE.RATE;
    if (collatVal < minCollat) {
      throw new GameError('collateral', `Loans above ${usd(LOAN.MAX)} require at least ${usd(minCollat)} in combined car and $OMR collateral.`);
    }
  }
  let offeredTo: DomainValue = null;
  if (body?.to) {
    if (body.to === ch.id) throw new GameError('own', "You can't lend to yourself.");
    const b = (await client.query('SELECT id, account_id FROM characters WHERE id=$1 AND alive', [body.to])).rows[0];
    if (!b) throw new GameError('no_borrower', 'No such borrower on the streets.');
    if (collateralOmr > 0) {
      const targetIsAgent = await isAgentAccount(client, b.account_id);
      if (Boolean(h.acct?.agent_flag) !== targetIsAgent) {
        throw new GameError('agent_collateral', 'Autonomous agents and human accounts cannot pledge $OMR collateral across cohorts.');
      }
    }
    offeredTo = b.id;
  }
  if (Number(ch.cash) < amount) throw new GameError('cash', 'You can’t front what you don’t have.');
  ch.cash = Number(ch.cash) - amount;
  const id = uid();
  await client.query('INSERT INTO loans (id, lender_character, principal, rate, hours, status, offered_to, collateral_min, collateral_omr) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [id, ch.id, amount, rate, hours, 'open', offeredTo, collateralMin, collateralOmr]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amount, reason: 'loan:offer' });
  if (offeredTo) await h.notify(client, offeredTo, 'loan_offered', { by: ch.name, principal: amount, rate, collateralMin, collateralOmr });
  await h.track(client, ch.account_id, 'loan_offer', { amount, directed: !!offeredTo });
  return { ok: true, id, principal: amount, owed: loanOwed(amount, rate), hours, directed: !!offeredTo, collateralMin, collateralOmr };
}

// Wave 7 — Collateralized Borrower Loan Requests: borrowers post a secured credit request pledging
// an unencumbered car and/or liquid $OMR upfront; any liquid lender can fund it in 1 click.
export async function requestCollateralLoan(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No posting loan requests from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No pledging collateral from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no pledging collateral under marshal cover.");
  if (ch.welsher || Number(ch.welsher_debt || 0) > 0) throw new GameError('welsher', 'Nobody funds a welsher — square your name first.');
  const rawPrincipal = body?.principal !== undefined ? body.principal : body?.amount;
  const principal = parseStrictInt(rawPrincipal);
  const rawRate = body?.rate != null
    ? parseStrictNumber(body.rate)
    : (() => {
        const bps = parseStrictInt(body?.maxVigBps);
        return bps !== null ? bps / 10000 : null;
      })();
  const maxVigBps = rawRate !== null ? Math.round(rawRate * 10000) : 0;
  const rate = maxVigBps / 10000;
  const rawHours = body?.hours !== undefined ? body.hours : body?.dueHours;
  const hours = rawHours === undefined || rawHours === null ? 48 : parseStrictInt(rawHours);
  const collateralOmr = parseOptionalNonNegInt(body?.collateralOmr, 0, 'collateral_omr', 'A $OMR pledge must be a non-negative whole number.');
  const rawCarId = body?.carId ?? body?.collateralCarId;
  const carId = rawCarId ? String(rawCarId) : null;
  const isSecured = Boolean(carId) || collateralOmr > 0;
  const maxLoan = isSecured ? SECURED_LOAN_MAX : LOAN.MAX;
  if (principal === null || principal < LOAN.MIN || principal > maxLoan) throw new GameError('amount', `A loan request runs ${usd(LOAN.MIN)}–${usd(maxLoan)}.`);
  if (rawRate === null || maxVigBps < 1 || rate > LOAN.RATE_MAX || loanOwed(principal, rate) <= principal) {
    throw new GameError('rate', `The vig runs 0.01%–${Math.round(LOAN.RATE_MAX * 100)}% (and must accrue at least $1 interest).`);
  }
  if (hours === null || hours < LOAN.TERM_MIN_H || hours > LOAN.TERM_MAX_H) throw new GameError('hours', `Terms run ${LOAN.TERM_MIN_H}–${LOAN.TERM_MAX_H} hours.`);
  if (collateralOmr > LOAN.COLLATERAL_OMR_MAX) throw new GameError('collateral_omr', `A $OMR pledge tops out at ${LOAN.COLLATERAL_OMR_MAX} $OMR.`);
  if (collateralOmr > 0 && collateralOmr * EXCHANGE.RATE > principal * MAX_OMR_COLLATERAL_LTV_MULT) {
    const maxOmrForPrincipal = Math.floor((principal * MAX_OMR_COLLATERAL_LTV_MULT) / EXCHANGE.RATE);
    throw new GameError('collateral_omr', `A $OMR pledge on a ${usd(principal)} loan request tops out at ${maxOmrForPrincipal} $OMR (${MAX_OMR_COLLATERAL_LTV_MULT}× principal cap).`);
  }
  if (!carId && collateralOmr <= 0) throw new GameError('collateral', 'Pledge a garage car or liquid $OMR to post a secured loan request.');
  const active = Number((await client.query("SELECT COUNT(*) n FROM loans WHERE borrower_character=$1 AND status='active'", [ch.id])).rows[0].n);
  if (active >= LOAN.MAX_ACTIVE) throw new GameError('maxed', 'Clear the debt you have before requesting another.');
  // Lazily expire & refund any of this borrower's own past-expiry open requests so they are never soft-locked waiting on sweepLoans.
  const expiredOwn = (await client.query(
    "SELECT * FROM collateral_loan_requests WHERE borrower_id=$1 AND status='open' AND expires_at <= now() ORDER BY id FOR UPDATE",
    [ch.id],
  )).rows;
  for (const rq of expiredOwn) {
    if (rq.collateral_car_id) {
      await client.query('UPDATE cars SET pledged=false WHERE id=$1', [rq.collateral_car_id]);
      const c = (h.owned.cars || []).find((x: DomainValue) => x.id === rq.collateral_car_id);
      if (c) c.pledged = false;
    }
    const pomr = Math.floor(Number(rq.collateral_omr) || 0);
    if (pomr > 0) {
      h.acct.omr = Number(h.acct.omr) + pomr;
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: ch.id });
    }
    await client.query("UPDATE collateral_loan_requests SET status='cancelled' WHERE id=$1", [rq.id]);
  }
  const openReq = Number((await client.query("SELECT COUNT(*) n FROM collateral_loan_requests WHERE borrower_id=$1 AND status='open'", [ch.id])).rows[0].n);
  if (openReq >= 1) throw new GameError('max_open', 'You already have an open collateralized loan request on the board.');

  let pledgedCar: DomainValue = null;
  let carVal = 0;
  if (carId) {
    const car = (h.owned.cars || []).find((c: DomainValue) => c.id === carId);
    if (!car) throw new GameError('no_car', 'Pledge a car from your garage.');
    if (car.listed) throw new GameError('listed', "That car's on the block — cancel the listing before pledging it.");
    if (car.pledged) throw new GameError('pledged', 'That car is already pledged.');
    if (car.race_limit != null || car.pink_slip) throw new GameError('race_reserved', "It's reserved on the race board — withdraw it first.");
    if (car.onchain_token_id) throw new GameError('extracted', 'Extracted cars cannot secure an in-city loan.');
    if (await isCarInOpenGrandPrix(client, String(car.id))) throw new GameError('gp_locked', 'That car is entered in an open Grand Prix — wait for the checkered flag before pledging it.');
    if (await isCarOnActiveConvoy(client, String(car.id))) throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
    const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hl?.heirloom_car_id === car.id) throw new GameError('heirloom', 'Heirloom vehicles cannot be pledged as loan collateral.');
    carVal = carCollateralValue(car.model_id, car.trim_id, car.dmg);
    const minVal = Math.ceil(principal * 0.5);
    if (carVal + collateralOmr * EXCHANGE.RATE < minVal) throw new GameError('collateral', `Car collateral must book at least ${usd(minVal)} — that car books at ${usd(carVal)}.`);
    pledgedCar = car.id;
  }
  if (principal > LOAN.MAX) {
    const minCollat = Math.ceil(principal * 0.5);
    const totalCollatVal = carVal + collateralOmr * EXCHANGE.RATE;
    if (totalCollatVal < minCollat) {
      throw new GameError('collateral', `Loans above ${usd(LOAN.MAX)} require at least ${usd(minCollat)} in combined car and $OMR collateral (you pledged ${usd(totalCollatVal)}).`);
    }
  }
  if (collateralOmr > 0) {
    if (Math.floor(Number(h.acct.omr)) < collateralOmr)
      throw new GameError('omr', `You need ${collateralOmr} liquid $OMR to pledge — you hold ${Math.floor(Number(h.acct.omr))}.`);
    h.acct.omr = Number(h.acct.omr) - collateralOmr;
    await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -collateralOmr, reason: 'loan:pledge', counterparty: ch.id });
  }
  if (pledgedCar) {
    await client.query('UPDATE cars SET pledged=true WHERE id=$1', [pledgedCar]);
    const c = (h.owned.cars || []).find((x: DomainValue) => x.id === pledgedCar);
    if (c) c.pledged = true;
  }
  const id = uid();
  const expiresAt = new Date(Date.now() + LOAN.OFFER_TTL_MS);
  await client.query(
    `INSERT INTO collateral_loan_requests
      (id, borrower_id, borrower_account, borrower_name, district, principal, max_vig_bps, due_hours, collateral_car_id, collateral_omr, status, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11)`,
    [id, ch.id, ch.account_id, ch.name, ch.loc, principal, maxVigBps, hours, pledgedCar, collateralOmr, expiresAt],
  );
  await h.track(client, ch.account_id, 'loan_request', { principal, collateralCar: !!pledgedCar, collateralOmr });
  return {
    ok: true,
    loanRequest: 'posted',
    id,
    principal,
    rate,
    owed: loanOwed(principal, rate),
    hours,
    collateralCarId: pledgedCar,
    collateralCarVal: carVal,
    collateralOmr,
  };
}
export const postCollateralRequest = requestCollateralLoan;

export async function fundLoanRequest(lender: CharacterRecord, borrower: CharacterRecord, requestId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(lender)) throw new GameError('jailed', 'No funding loans from a cell.');
  if (safeHoused(lender)) throw new GameError('safe', 'No fronting capital from a safehouse.');
  if (witproActive(lender)) throw new GameError('witpro', "You're in protective custody — no fronting capital under marshal cover.");
  if (lender.id === borrower.id) throw new GameError('own', "You can't fund your own loan request.");
  const reqRow = (await client.query('SELECT * FROM collateral_loan_requests WHERE id=$1 FOR UPDATE', [requestId])).rows[0];
  if (!reqRow || reqRow.status !== 'open' || new Date(reqRow.expires_at) <= new Date())
    throw new GameError('gone', 'That loan request is no longer open.');
  if (reqRow.borrower_id !== borrower.id) throw new GameError('gone', 'Borrower no longer matches request.');
  if (borrower.welsher || Number(borrower.welsher_debt || 0) > 0) throw new GameError('welsher', 'Borrower owes a welsher debt — square it first.');
  const active = Number((await client.query("SELECT COUNT(*) n FROM loans WHERE borrower_character=$1 AND status='active'", [borrower.id])).rows[0].n);
  if (active >= LOAN.MAX_ACTIVE) throw new GameError('maxed', 'Borrower already holds an active debt.');
  const principal = Math.floor(Number(reqRow.principal));
  if (Number(lender.cash) < principal) throw new GameError('cash', `Funding that request requires ${usd(principal)} in pocket.`);
  if (reqRow.collateral_car_id) {
    const carRow = (await client.query('SELECT id, character_id, pledged FROM cars WHERE id=$1 FOR UPDATE', [reqRow.collateral_car_id])).rows[0];
    if (!carRow || carRow.character_id !== borrower.id || !carRow.pledged)
      throw new GameError('collateral', 'Pledged car is no longer held by the borrower.');
  }
  const rate = Number(reqRow.max_vig_bps) / 10000;
  const hours = Number(reqRow.due_hours);
  const dueAt = new Date(Date.now() + hours * 3600 * 1000);
  const loanId = uid();
  const pledgeOmr = Math.floor(Number(reqRow.collateral_omr) || 0);
  if (pledgeOmr > 0) {
    const borrowerIsAgent = await isAgentAccount(client, borrower.account_id);
    if (Boolean(h.acct?.agent_flag) !== borrowerIsAgent) {
      throw new GameError('agent_collateral', 'Autonomous agents and human accounts cannot fund $OMR-collateralized loan requests across cohorts.');
    }
  }
  lender.cash = Number(lender.cash) - principal;
  borrower.cash = Number(borrower.cash) + principal;
  await client.query("UPDATE collateral_loan_requests SET status='funded' WHERE id=$1", [requestId]);
  await client.query(
    `INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, due_at, collateral_car, collateral_omr)
     VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,$9)`,
    [loanId, lender.id, borrower.id, principal, rate, hours, dueAt, reqRow.collateral_car_id || null, pledgeOmr],
  );
  await h.ledger(client, { characterId: lender.id, currency: 'cash', amount: -principal, reason: 'loan:offer', counterparty: borrower.id });
  await h.ledger(client, { characterId: borrower.id, currency: 'cash', amount: principal, reason: 'loan:take', counterparty: lender.id });
  await h.notify(client, borrower.id, 'loan_taken', { by: lender.name, principal, collateral: !!reqRow.collateral_car_id, pledgedOmr: pledgeOmr });
  await client.query('SAVEPOINT loan_fund_mastery');
  try {
    await bumpMastery(client, h, lender, 'commerce', 'loan_fund');
    await client.query('RELEASE SAVEPOINT loan_fund_mastery');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT loan_fund_mastery').catch(() => {});
  }
  await h.track(client, lender.account_id, 'loan_request_fund', { principal, collateral: !!reqRow.collateral_car_id, pledgedOmr: pledgeOmr });
  return {
    ok: true,
    loanRequest: 'funded',
    loanId,
    principal,
    owed: loanOwed(principal, rate),
    hours,
    borrower: borrower.name,
    collateral: !!reqRow.collateral_car_id,
    pledgedOmr: pledgeOmr,
  };
}

export async function cancelLoanRequest(ch: CharacterRecord, requestId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cancelling loan requests from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No cancelling loan requests from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no managing loan requests under marshal cover.");
  const reqRow = (await client.query('SELECT * FROM collateral_loan_requests WHERE id=$1 FOR UPDATE', [requestId])).rows[0];
  if (!reqRow) throw new GameError('no_request', 'No such loan request.');
  if (reqRow.borrower_id !== ch.id) throw new GameError('not_yours', 'Not your loan request.');
  if (reqRow.status !== 'open') throw new GameError('gone', 'That loan request is already settled.');
  await client.query("UPDATE collateral_loan_requests SET status='cancelled' WHERE id=$1", [requestId]);
  if (reqRow.collateral_car_id) {
    await client.query('UPDATE cars SET pledged=false WHERE id=$1', [reqRow.collateral_car_id]);
    const c = (h.owned.cars || []).find((x: DomainValue) => x.id === reqRow.collateral_car_id);
    if (c) c.pledged = false;
  }
  const pledgeOmr = Math.floor(Number(reqRow.collateral_omr) || 0);
  if (pledgeOmr > 0) {
    h.acct.omr = Number(h.acct.omr) + pledgeOmr;
    await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: pledgeOmr, reason: 'loan:pledge:return', counterparty: ch.id });
  }
  return { ok: true, loanRequest: 'cancelled', returnedOmr: pledgeOmr, releasedCar: !!reqRow.collateral_car_id };
}

// POST /v1/loans/:id/take — a borrower takes an open offer (escrow → borrower). step 2: a DIRECTED
// offer is takeable only by its named borrower; a SECURED offer requires pledging a car (carId) worth
// ≥ collateral_min — the car locks (`cars.pledged`) and is seized to the lender on default.
export async function takeLoan(ch: CharacterRecord, loanId: DomainValue, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No taking a loan from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No taking loans from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no borrowing under marshal cover.");
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.status !== 'open') throw new GameError('gone', 'That offer is off the table.');
  if (loan.lender_character === ch.id) throw new GameError('own', "You can't take your own money.");
  if (loan.lender_character && loan.lender_character !== 'HOUSE') {
    const lenderLive = (await client.query(
      `SELECT c.id
         FROM characters c
         LEFT JOIN accounts a ON a.id = c.account_id
        WHERE c.id=$1 AND c.alive AND COALESCE(a.status, 'active') <> 'banned'
        LIMIT 1`,
      [loan.lender_character],
    )).rows[0];
    if (!lenderLive) throw new GameError('gone', 'That offer is off the table.');
    await assertNotBleeding(client, loan.lender_character, "They're bleeding out — wait until the street settles.");
  }
  if (loan.offered_to && loan.offered_to !== ch.id) throw new GameError('directed', 'That offer is spoken for — it names another borrower.');
  if (ch.welsher || Number(ch.welsher_debt || 0) > 0) throw new GameError('welsher', 'Nobody lends to a welsher. Square your name first.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before borrowing on the street.");
  const active = Number((await client.query("SELECT COUNT(*) n FROM loans WHERE borrower_character=$1 AND status='active'", [ch.id])).rows[0].n);
  if (active >= LOAN.MAX_ACTIVE) throw new GameError('maxed', 'Clear the debt you have before taking another.');
  let pledgedCar: DomainValue = null;
  if (Number(loan.collateral_min) > 0) {
    const car = (h.owned.cars || []).find((c: DomainValue) => c.id === carId);
    if (!car) throw new GameError('no_car', 'That offer wants collateral — pledge a car from your garage.');
    if (car.listed) throw new GameError('listed', "That car's on the block — cancel the listing before pledging it.");
    if (car.pledged) throw new GameError('pledged', 'That car is already pledged against another debt.');
    if (car.race_limit != null || car.pink_slip) throw new GameError('race_reserved', "It's reserved on the race board — withdraw it first.");
    if (await isCarInOpenGrandPrix(client, String(car.id))) throw new GameError('gp_locked', 'That car is entered in an open Grand Prix — wait for the checkered flag before pledging it.');
    if (await isCarOnActiveConvoy(client, String(car.id))) throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
    const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hl?.heirloom_car_id && String(hl.heirloom_car_id) === String(car.id)) {
      throw new GameError('heirloom', 'That car is locked as your Dynasty Heirloom — unmark it in Dynasty before pledging it.');
    }
    const val = carCollateralValue(car.model_id, car.trim_id, car.dmg);
    if (val < Number(loan.collateral_min)) throw new GameError('collateral', `The pledge must be worth ${usd(Number(loan.collateral_min))} — that car books at ${usd(val)}.`);
    pledgedCar = car.id;
  }
  const pledgeOmr = Math.floor(Number(loan.collateral_omr) || 0);
  if (pledgeOmr > 0) {
    const lenderAcctRow = (await client.query('SELECT account_id FROM characters WHERE id=$1', [loan.lender_character])).rows[0];
    const lenderIsAgent = await isAgentAccount(client, lenderAcctRow?.account_id);
    if (Boolean(h.acct?.agent_flag) !== lenderIsAgent) {
      throw new GameError('agent_collateral', 'Autonomous agents and human accounts cannot pledge $OMR collateral across cohorts.');
    }
    if (Math.floor(Number(h.acct.omr)) < pledgeOmr)
      throw new GameError('omr', `That offer wants a ${pledgeOmr} $OMR pledge — you hold ${Math.floor(Number(h.acct.omr))} liquid.`);
    h.acct.omr = Number(h.acct.omr) - pledgeOmr;
    await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -pledgeOmr, reason: 'loan:pledge', counterparty: loan.lender_character });
  }
  ch.cash = Number(ch.cash) + Number(loan.principal);
  const dueAt: DomainValue = new Date(Date.now() + loan.hours * 3600 * 1000);
  await client.query("UPDATE loans SET borrower_character=$2, status='active', due_at=$3, collateral_car=$4 WHERE id=$1", [loanId, ch.id, dueAt, pledgedCar]);
  if (pledgedCar) {
    await client.query('UPDATE cars SET pledged=true WHERE id=$1', [pledgedCar]);
    const c = h.owned.cars.find((x: DomainValue) => x.id === pledgedCar); if (c) c.pledged = true; // keep the view honest
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: Number(loan.principal), reason: 'loan:take', counterparty: loan.lender_character });
  await h.notify(client, loan.lender_character, 'loan_taken', { by: ch.name, principal: Number(loan.principal), collateral: !!pledgedCar, pledgedOmr: pledgeOmr });
  await h.track(client, ch.account_id, 'loan_take', { principal: Number(loan.principal), collateral: !!pledgedCar, pledgedOmr: pledgeOmr });
  return { ok: true, principal: Number(loan.principal), owed: loanOwed(loan.principal, loan.rate), collateral: !!pledgedCar, pledgedOmr: pledgeOmr, dueSeconds: Math.ceil((dueAt - Date.now()) / 1000) };
}

export async function cancelLoan(ch: CharacterRecord, loanId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pulling offers from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No managing your book from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no managing your book under marshal cover.");
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.lender_character !== ch.id) throw new GameError('no_loan', 'No such offer of yours.');
  if (loan.status !== 'open') throw new GameError('taken', 'That loan is already out — you can’t pull it.');
  ch.cash = Number(ch.cash) + Number(loan.principal);
  await client.query("UPDATE loans SET status='cancelled' WHERE id=$1", [loanId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: Number(loan.principal), reason: 'loan:refund' });
  return { ok: true, loanAction: 'cancel_offer', refunded: Number(loan.principal) };
}

export async function repayLoan(ch: CharacterRecord, lender: DomainValue, loanId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.status !== 'active') throw new GameError('no_loan', 'No such debt to square.');
  if (loan.borrower_character !== ch.id) throw new GameError('not_yours', 'That debt isn’t yours.');
  const owed = loanOwed(loan.principal, loan.rate);
  if (Number(ch.cash) < owed) throw new GameError('cash', `Squaring it takes ${usd(owed)} in pocket.`);

  // R4-H7-011: When the lender was banned (or died leaving an orphaned active loan), let the innocent living borrower
  // square their debt into street_tax and reclaim pledged collateral instead of permanently soft-locking with 400 no_target.
  if (!lender) {
    const lenderRow = loan.lender_character && loan.lender_character !== 'HOUSE'
      ? (await client.query(
        `SELECT c.id, c.alive, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1`,
        [loan.lender_character],
      )).rows[0]
      : null;
    const lenderUnavailable = !lenderRow || !lenderRow.alive || lenderRow.account_status === 'banned';
    if (!lenderUnavailable) throw new GameError('contention', 'The lender state changed — retry repaying.');
    ch.cash = Number(ch.cash) - owed;
    await bumpHonor(client, ch, HONOR.REPAY);
    await client.query("UPDATE loans SET status='repaid', for_sale=NULL WHERE id=$1", [loanId]);
    if (loan.collateral_car) {
      await client.query('UPDATE cars SET pledged=false WHERE id=$1', [loan.collateral_car]);
      const c = (h.owned.cars || []).find((x: DomainValue) => x.id === loan.collateral_car);
      if (c) c.pledged = false;
    }
    const pledgeBack = Math.floor(Number(loan.collateral_omr) || 0);
    if (pledgeBack > 0) {
      h.acct.omr = Number(h.acct.omr) + pledgeBack;
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: pledgeBack, reason: 'loan:pledge:return', counterparty: loan.lender_character });
    }
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'loan:repay', counterparty: loan.lender_character });
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [owed]);
    await client.query('SAVEPOINT loan_repay_house_mastery');
    try {
      await bumpMastery(client, h, ch, 'commerce', 'loan_repay');
      await client.query('RELEASE SAVEPOINT loan_repay_house_mastery');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT loan_repay_house_mastery').catch(() => {});
    }
    await h.track(client, ch.account_id, 'loan_repay', { paid: owed, vig: owed, settledToHouse: true });
    return { ok: true, paid: owed, toLender: 0, vig: owed, pledgeReturned: pledgeBack, settledToHouse: true };
  }

  if (loan.lender_character !== lender.id) throw new GameError('mismatch', 'The book doesn’t match.');
  const baseVig = loanVig(owed);
  const vig = loan.inherited ? baseVig + Math.floor((owed - baseVig) * 0.75) : baseVig;
  const toLender = owed - vig;
  ch.cash = Number(ch.cash) - owed;
  await bumpHonor(client, ch, HONOR.REPAY); // #1: a squared debt is the everyday honorable deed
  lender.cash = Number(lender.cash) + toLender;
  await client.query("UPDATE loans SET status='repaid', for_sale=NULL WHERE id=$1", [loanId]);
  if (loan.collateral_car) { // square the debt → the pledged car comes home (unlock it)
    await client.query('UPDATE cars SET pledged=false WHERE id=$1', [loan.collateral_car]);
    const c = (h.owned.cars || []).find((x: DomainValue) => x.id === loan.collateral_car); if (c) c.pledged = false;
  }
  const pledgeBack = Math.floor(Number(loan.collateral_omr) || 0);
  if (pledgeBack > 0) {
    h.acct.omr = Number(h.acct.omr) + pledgeBack;
    await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: pledgeBack, reason: 'loan:pledge:return', counterparty: lender.id });
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'loan:repay', counterparty: lender.id });
  await h.ledger(client, { characterId: lender.id, currency: 'cash', amount: toLender, reason: 'loan:repay', counterparty: ch.id });
  await payVig(client, h.ledger, vig); // step 5: the vig splits — half → the buyback pool, half → the house window
  await h.notify(client, lender.id, 'loan_repaid', { by: ch.name, amount: toLender });
  await client.query('SAVEPOINT loan_repay_mastery');
  try {
    await bumpMastery(client, h, ch, 'commerce', 'loan_repay');
    await client.query('RELEASE SAVEPOINT loan_repay_mastery');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT loan_repay_mastery').catch(() => {});
  }
  await h.track(client, ch.account_id, 'loan_repay', { paid: owed, vig });
  return { ok: true, paid: owed, toLender, vig, pledgeReturned: pledgeBack };
}

export async function collectLoan(ch: CharacterRecord, borrower: DomainValue, loanId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No collecting debts from a cell.');
  if (safeHoused(ch)) throw new GameError('safe', 'No shaking anyone down while you’re to ground.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no shaking anyone down under marshal cover.");
  if (hospitalized(ch)) throw new GameError('hurt', 'You’re in no shape to break legs.');
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.status !== 'active') throw new GameError('no_loan', 'No such debt to collect.');
  if (loan.lender_character !== ch.id) throw new GameError('not_yours', 'That’s not your book.');
  if (new Date(loan.due_at) > new Date()) throw new GameError('not_due', 'The debt isn’t due yet — give them their time.');
  const owed = loanOwed(loan.principal, loan.rate);

  // R4-H7-011 & R4-H9-003: When the borrower was banned (or dead), allow the living lender to close the overdue book
  // cleanly without 400 no_target, while NEVER transferring banned borrower cash, cars, or $OMR to accomplice lenders.
  if (!borrower) {
    const bRow = loan.borrower_character
      ? (await client.query(
        `SELECT c.id, c.alive, c.account_id, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1`,
        [loan.borrower_character],
      )).rows[0]
      : null;
    const borrowerUnavailable = !bRow || !bRow.alive || bRow.account_status === 'banned';
    if (!borrowerUnavailable) throw new GameError('contention', 'The borrower state changed — retry collecting.');
    let carImpounded = false;
    if (loan.collateral_car) {
      const carRow = (await client.query(
        'SELECT id, minted_onchain FROM cars WHERE id=$1 FOR UPDATE',
        [loan.collateral_car],
      )).rows[0];
      if (carRow) {
        if (!carRow.minted_onchain) {
          await client.query('DELETE FROM cars WHERE id=$1', [carRow.id]);
          await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [loan.borrower_character, carRow.id]);
          await h.ledger(client, { characterId: null, currency: 'cash', amount: 0, reason: 'fence', counterparty: loan.borrower_character });
        } else {
          await client.query('UPDATE cars SET pledged=false WHERE id=$1', [carRow.id]);
        }
        carImpounded = true;
      }
    }
    const rawOmrSeized = Math.floor(Number(loan.collateral_omr) || 0);
    if (rawOmrSeized > 0) {
      const burnAcctId = bRow?.account_id || ch.account_id;
      await h.ledger(client, { accountId: burnAcctId, currency: 'omr', amount: rawOmrSeized, reason: 'loan:seize:omr', counterparty: ch.id });
      await h.ledger(client, { accountId: burnAcctId, currency: 'omr', amount: -rawOmrSeized, reason: 'death:duty', counterparty: ch.id });
    }
    await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [loanId]);
    await track(client, ch.account_id, 'loan_collect', { seized: 0, shortfall: owed, car: false, borrowerBanned: true });
    return {
      ok: true,
      seized: 0,
      toLender: 0,
      vig: 0,
      shortfall: owed,
      carSeized: null,
      omrSeized: 0,
      borrowerBanned: true,
      impoundedCollateral: carImpounded || rawOmrSeized > 0,
      canPostBounty: false,
    };
  }

  if (loan.borrower_character !== borrower.id) throw new GameError('mismatch', 'The book doesn’t match.');
  const inTransit = Math.min(Math.floor(Number(borrower.bank_intransit || 0)), Math.floor(Number(borrower.bank)));
  const pocket = Math.floor(Number(borrower.cash));
  const collected = Math.min(owed, pocket + inTransit);
  const fromPocket = Math.min(collected, pocket);
  const fromTransit = collected - fromPocket;
  const baseVig = loanVig(collected);
  const vig = loan.inherited ? baseVig + Math.floor((collected - baseVig) * 0.75) : baseVig;
  const toLender = collected - vig;
  borrower.hosp_until = new Date(Date.now() + LOAN.COLLECT_HOSP_MS); // the leg-breaking
  borrower.welsher = true;                                          // marked — can't borrow again
  await bumpHonor(client, borrower, HONOR.WELSH); // #1: a broken word stains the name (direct SQL — honor isn't positional)
  borrower.wanted_until = new Date(Date.now() + LOAN.WANTED_MS);     // WANTED: omertà stripped + hunted
  await postWantedBounty(client, borrower.id, h, ch);               // the underworld puts a price on their head
  if (collected > 0) {
    borrower.cash = Number(borrower.cash) - fromPocket;
    borrower.bank = Number(borrower.bank) - fromTransit;
    borrower.bank_intransit = Math.min(Number(borrower.bank_intransit || 0) - fromTransit, Number(borrower.bank));
    ch.cash = Number(ch.cash) + toLender;
    await h.ledger(client, { characterId: borrower.id, currency: 'cash', amount: -collected, reason: 'loan:collect', counterparty: ch.id });
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: toLender, reason: 'loan:collect', counterparty: borrower.id });
    await payVig(client, h.ledger, vig); // step 5: the vig splits — half → the buyback pool, half → the house window
  }
  let carSeized: DomainValue = null;
  let carEstateNet = 0;
  if (loan.collateral_car) {
    if (loan.inherited) {
      // R2-H6-001: Inherited collateral car cannot transfer at 0% estate tax — impound & credit 25% estate-taxed proceeds via fence.
      const carRow = (await client.query(
        'SELECT id, model_id, trim_id, dmg FROM cars WHERE id=$1 AND character_id=$2 AND NOT minted_onchain FOR UPDATE',
        [loan.collateral_car, borrower.id],
      )).rows[0];
      if (carRow) {
        const carVal = carCollateralValue(carRow.model_id, carRow.trim_id, carRow.dmg);
        carEstateNet = Math.floor(carVal * 0.25);
        await client.query('DELETE FROM cars WHERE id=$1', [carRow.id]);
        await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [borrower.id, carRow.id]);
        if (String(borrower.getaway_car_id || '') === String(carRow.id)) borrower.getaway_car_id = null;
        if (h.victimOwned?.cars) h.victimOwned.cars = h.victimOwned.cars.filter((c: DomainValue) => c.id !== carRow.id);
        ch.cash = Number(ch.cash) + carEstateNet;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: carEstateNet, reason: 'fence', counterparty: borrower.id });
      }
    } else {
      await client.query('UPDATE cars SET character_id=$2, pledged=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [loan.collateral_car, ch.id]); // clear race flags on seizure (lender consent)
      await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [borrower.id, loan.collateral_car]);
      if (String(borrower.getaway_car_id || '') === String(loan.collateral_car)) borrower.getaway_car_id = null;
      await logCarCollect(client, ch.id, loan.collateral_car); // THE COLLECTION
      if (h.victimOwned?.cars) h.victimOwned.cars = h.victimOwned.cars.filter((c: DomainValue) => c.id !== loan.collateral_car);
      if (h.owned?.cars && !h.owned.cars.some((x: DomainValue) => x.id === loan.collateral_car)) {
        const row = (await client.query('SELECT * FROM cars WHERE id=$1', [loan.collateral_car])).rows[0];
        if (row) h.owned.cars.push(row);
      }
      carSeized = loan.collateral_car;
    }
  }
  const rawOmrSeized = Math.floor(Number(loan.collateral_omr) || 0);
  let omrSeized = 0;
  if (rawOmrSeized > 0) {
    const borrowerIsAgent = await isAgentAccount(client, borrower.account_id);
    const lenderIsAgent = Boolean(h.acct?.agent_flag);
    if (borrowerIsAgent !== lenderIsAgent) {
      // R2-H6-003 defense-in-depth: never transfer $OMR across agent/human cohorts on default — burn escrow cleanly.
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: rawOmrSeized, reason: 'loan:seize:omr', counterparty: borrower.id });
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -rawOmrSeized, reason: 'death:duty', counterparty: borrower.id });
    } else if (loan.inherited) {
      // R2-H6-001: Apply 75% estate tax burn on inherited $OMR collateral seizure.
      const omrTax = Math.floor(rawOmrSeized * 0.75);
      const omrNet = rawOmrSeized - omrTax;
      h.acct.omr = Number(h.acct.omr) + omrNet;
      omrSeized = omrNet;
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: rawOmrSeized, reason: 'loan:seize:omr', counterparty: borrower.id });
      if (omrTax > 0) {
        await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -omrTax, reason: 'death:duty', counterparty: borrower.id });
      }
    } else {
      h.acct.omr = Number(h.acct.omr) + rawOmrSeized;
      omrSeized = rawOmrSeized;
      await h.ledger(client, { accountId: ch.account_id, currency: 'omr', amount: rawOmrSeized, reason: 'loan:seize:omr', counterparty: borrower.id });
    }
  }
  const shortfall = Math.max(0, owed - collected);
  if (shortfall > 0) {
    await client.query(
      `INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1, $2, $3)
       ON CONFLICT (borrower_id, lender_id) DO UPDATE SET amount = welsher_debts.amount + EXCLUDED.amount`,
      [borrower.id, ch.id, shortfall],
    );
    if (loan.inherited) {
      await addInheritedWelsherAmount(client, borrower.id, ch.id, shortfall);
    }
    const prevDebt = Math.floor(Number(borrower.welsher_debt || 0));
    const keepLender = prevDebt > 0 && borrower.welsher_lender ? borrower.welsher_lender : ch.id;
    borrower.welsher_debt = prevDebt + shortfall;
    borrower.welsher_lender = keepLender;
    await client.query(
      'UPDATE characters SET welsher_debt = COALESCE(welsher_debt, 0) + $2, welsher_lender = COALESCE(NULLIF(welsher_lender, \'\'), $3) WHERE id=$1',
      [borrower.id, shortfall, keepLender],
    );
  }
  if (borrower.account_id) {
    await client.query('DELETE FROM vouches WHERE (voucher_account=$1 AND target_account=$2) OR target_account=$2', [ch.account_id, borrower.account_id]);
  }
  await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [loanId]);
  await h.notify(client, borrower.id, 'loan_collected', { by: ch.name, seized: collected, shortfall, car: !!carSeized || carEstateNet > 0, omr: omrSeized, wanted: true });
  await client.query('SAVEPOINT loan_collect_mastery');
  try {
    await bumpMastery(client, h, ch, 'muscle', 'loan_collect');
    await client.query('RELEASE SAVEPOINT loan_collect_mastery');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT loan_collect_mastery').catch(() => {});
  }
  bus.emit('streets', { type: 'welsher', who: borrower.name, by: ch.name });
  await track(client, ch.account_id, 'loan_collect', { seized: collected, shortfall, car: !!carSeized || carEstateNet > 0 });
  return { ok: true, seized: collected, toLender, vig, shortfall, carSeized, ...(carEstateNet > 0 ? { carEstateNet } : {}), omrSeized,
    welsherDebt: Number(borrower.welsher_debt || 0),
    canPostBounty: shortfall > 0 || Boolean(borrower.welsher),
    wanted: true, wantedSeconds: Math.round(LOAN.WANTED_MS / 1000), hospSeconds: Math.round(LOAN.COLLECT_HOSP_MS / 1000) };
}

export async function postLoanCollectionBounty(
  ch: CharacterRecord,
  loanId: DomainValue,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  const loan = (await client.query(
    `SELECT l.id, l.status, l.lender_character, l.borrower_character, bc.name AS borrower_name, bc.alive AS borrower_alive,
            bc.welsher, COALESCE(wd.amount, 0) AS shortfall
       FROM loans l
       LEFT JOIN characters bc ON bc.id = l.borrower_character
       LEFT JOIN welsher_debts wd ON wd.borrower_id = l.borrower_character AND wd.lender_id = l.lender_character
      WHERE l.id=$1`,
    [String(loanId || '')],
  )).rows[0];
  if (!loan) throw new GameError('no_loan', 'No such loan record.');
  if (loan.lender_character !== ch.id) throw new GameError('not_yours', 'Only the lender on that paper can put it on Wet Work.');
  if (loan.status !== 'collected') throw new GameError('not_collected', 'Collect the overdue loan first before putting paper on Wet Work.');
  if (!loan.borrower_character || !loan.borrower_alive) throw new GameError('gone', 'That defaulter is already gone.');
  const shortfall = Math.max(0, Math.floor(Number(loan.shortfall || 0)));
  if (shortfall <= 0 && !loan.welsher) {
    throw new GameError('squared', 'That borrower already squared their welsher debt.');
  }
  const kind = String(body?.kind || 'kill').trim().toLowerCase();
  const rawAmt = body?.amount;
  let amount: number;
  if (rawAmt !== undefined && rawAmt !== null && rawAmt !== '') {
    if (typeof rawAmt === 'boolean' || Array.isArray(rawAmt) || (typeof rawAmt !== 'number' && typeof rawAmt !== 'string')) {
      throw new GameError('amount', 'Bounty amount must be a whole positive dollar figure.');
    }
    const numAmt = Number(typeof rawAmt === 'string' ? rawAmt.trim() : rawAmt);
    if (!Number.isSafeInteger(numAmt) || numAmt <= 0) {
      throw new GameError('amount', 'Bounty amount must be a whole positive dollar figure.');
    }
    amount = numAmt;
  } else {
    amount = Math.max(M3.BOUNTY_MIN, Math.min(shortfall || M3.BOUNTY_MIN, Math.floor(Number(ch.cash || 0) * 0.9)));
  }
  const reason = shortfall > 0
    ? `Loan default — owes ${usd(shortfall)} on Shylock paper`
    : 'Loan default — welshed on Shylock paper';
  const posted = await postBounty(ch, loan.borrower_character, amount, client, h, {
    kind,
    reason,
    hours: body?.hours,
    prelockedCharIds: body?.prelockedCharIds || null,
  });
  bus.emit('streets', {
    type: 'loan_bounty',
    by: ch.name,
    on: loan.borrower_name || 'a defaulter',
    amount,
    kind: posted.kind,
  });
  await h.track(client, ch.account_id, 'loan_collection_bounty', {
    loanId: loan.id,
    borrower: loan.borrower_character,
    amount,
    kind: posted.kind,
  });
  return {
    ...posted,
    loanId: loan.id,
    borrowerId: loan.borrower_character,
    borrower: loan.borrower_name,
    shortfall,
    onWetWorkBoard: true,
  };
}

export async function sellPaper(ch: CharacterRecord, loanId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No trading paper from a cell.');
  if (safeHoused(ch)) throw new GameError('safe', 'No trading paper from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no trading paper under marshal cover.");
  const price = parseStrictInt(body?.price);
  if (price === null || price < LOAN.PAPER_MIN || price > LOAN.PAPER_MAX) throw new GameError('price', `A paper sells for ${usd(LOAN.PAPER_MIN)}–${usd(LOAN.PAPER_MAX)}.`);
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.status !== 'active') throw new GameError('no_loan', 'No such debt to sell.');
  if (loan.lender_character !== ch.id) throw new GameError('not_yours', 'That’s not your book to sell.');
  if (loan.inherited) throw new GameError('inherited', 'Inherited loans cannot be traded on the paper market.');
  const owed = loanOwed(loan.principal, loan.rate);
  const maxPaperPrice = Math.min(LOAN.PAPER_MAX, Math.ceil(owed * 1.25));
  if (price > maxPaperPrice) {
    throw new GameError('price', `Paper ask cannot exceed 125% of remaining owed (${usd(maxPaperPrice)}).`);
  }
  const distressed = Boolean(loan.due_at && new Date(loan.due_at).getTime() <= Date.now());
  await client.query('UPDATE loans SET for_sale=$2 WHERE id=$1', [loanId, price]);
  const borrower = (await client.query('SELECT name FROM characters WHERE id=$1', [loan.borrower_character])).rows[0];
  await h.track(client, ch.account_id, 'loan_paper_list', { price, distressed });
  const baseTake = paperTake(price);
  const take = loan.inherited ? baseTake + Math.floor((price - baseTake) * 0.75) : baseTake;
  return { ok: true, paper: 'listed', price, net: price - take, owed,
    borrower: borrower?.name || null, secured: loan.collateral_car != null, distressed };
}

export async function unsellPaper(ch: CharacterRecord, loanId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pulling paper from a cell.');
  if (safeHoused(ch)) throw new GameError('safe', 'No trading paper from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no trading paper under marshal cover.");
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.lender_character !== ch.id) throw new GameError('not_yours', 'That’s not your book.');
  if (loan.status !== 'active') throw new GameError('no_loan', 'That loan is already settled.');
  if (loan.for_sale == null) throw new GameError('not_listed', 'That paper isn’t on the market.');
  await client.query('UPDATE loans SET for_sale=NULL WHERE id=$1', [loanId]);
  return { ok: true, paper: 'pulled' };
}

export async function buyPaper(ch: CharacterRecord, seller: DomainValue, loanId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No buying paper from a cell.');
  if (safeHoused(ch)) throw new GameError('safe', 'Nobody signs paper over to a ghost — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no buying paper under marshal cover.");
  const loan = (await client.query('SELECT * FROM loans WHERE id=$1 FOR UPDATE', [loanId])).rows[0];
  if (!loan || loan.status !== 'active' || loan.for_sale == null) throw new GameError('gone', 'That paper is off the market.');
  if (loan.lender_character !== seller.id) throw new GameError('mismatch', 'The book doesn’t match.');
  if (loan.inherited) throw new GameError('inherited', 'Inherited loans cannot be traded on the paper market.');
  if (loan.lender_character === ch.id) throw new GameError('own', 'You already hold that paper.');
  if (loan.borrower_character === ch.id) throw new GameError('own_debt', 'You can’t buy the paper on your own debt.');
  if (Number(loan.collateral_omr || 0) > 0 && loan.borrower_character) {
    const bAcctRow = (await client.query('SELECT account_id FROM characters WHERE id=$1', [loan.borrower_character])).rows[0];
    const borrowerIsAgent = await isAgentAccount(client, bAcctRow?.account_id);
    if (Boolean(h.acct?.agent_flag) !== borrowerIsAgent) {
      throw new GameError('agent_collateral', 'Cannot transfer $OMR-collateralized loan paper across agent/human cohorts.');
    }
  }
  const distressed = Boolean(loan.due_at && new Date(loan.due_at).getTime() <= Date.now());
  const price = Math.floor(Number(loan.for_sale));
  if (Number(ch.cash) < price) throw new GameError('cash', `That paper costs ${usd(price)}.`);
  const baseTake = paperTake(price);
  const take = loan.inherited ? baseTake + Math.floor((price - baseTake) * 0.75) : baseTake;
  const toSeller = price - take;
  ch.cash = Number(ch.cash) - price;
  seller.cash = Number(seller.cash) + toSeller;
  await client.query('UPDATE loans SET lender_character=$2, for_sale=NULL WHERE id=$1', [loanId, ch.id]);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]); // the house take → the buyback pool
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'loan:paper', counterparty: seller.id });
  await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: toSeller, reason: 'loan:paper', counterparty: ch.id });
  await h.ledger(client, { currency: 'cash', amount: -take, reason: 'loan:paper' }); // NULL-char take → pool (the market-take precedent)
  await h.notify(client, seller.id, 'paper_sold', { to: ch.name, price: toSeller, distressed });
  if (loan.borrower_character) await h.notify(client, loan.borrower_character, 'paper_transferred', { to: ch.name, distressed });
  await h.track(client, ch.account_id, 'loan_paper_buy', { price, take, distressed });
  return { ok: true, paper: 'bought', price, toSeller, take, owed: loanOwed(loan.principal, loan.rate), distressed };
}

export async function squareWanted(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!ch.welsher && !isWanted(ch)) throw new GameError('clean', 'Your name is already clean.');
  if (jailed(ch)) throw new GameError('jailed', 'Square your name when you get out.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to square your name.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — you can't square your street name under marshal cover.");
  const stillOwed = (await client.query("SELECT 1 FROM loans WHERE borrower_character=$1 AND status='active' AND due_at < now()", [ch.id])).rows[0];
  if (stillOwed) throw new GameError('overdue', 'Settle the debt you welshed on first — repay it or let the shark collect. Then square your name.');
  const cost = LOAN.SQUARE_COST;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Squaring your name runs ${usd(cost)}.`);
  const pot = (await client.query("SELECT amount FROM bounties WHERE target_character=$1 AND kind='kill' FOR UPDATE", [ch.id])).rows[0];
  const house = (await client.query("SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind='kill' AND contributor='HOUSE' FOR UPDATE", [ch.id])).rows[0];
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]); // the payment → the buyback pool
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'loan:square' });
  if (house) {
    const amt = Math.floor(Number(house.amount));
    await client.query("DELETE FROM bounty_contributors WHERE target_character=$1 AND kind='kill' AND contributor='HOUSE'", [ch.id]);
    if (pot) {
      const rest = Number(pot.amount) - amt;
      if (rest > 0) await client.query("UPDATE bounties SET amount=$2 WHERE target_character=$1 AND kind='kill'", [ch.id, rest]);
      else await client.query("DELETE FROM bounties WHERE target_character=$1 AND kind='kill'", [ch.id]);
    }
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
    await h.ledger(client, { currency: 'cash', amount: amt, reason: 'bounty:wanted:refund', counterparty: ch.id });
  }
  ch.welsher = false;
  ch.wanted_until = null;
  return { ok: true, cost, cleared: true, welsherDebt: Math.max(0, Math.floor(Number(ch.welsher_debt || 0))) };
}

export async function distributeWelsherPayment(
  client: PoolClientLike,
  ch: CharacterRecord,
  payTotal: number,
  ledgerFn: ActionContext['ledger'],
  notifyFn: ActionContext['notify'] | null = null,
  opts: { skipLocked?: boolean } = {},
) {
  const rows = (await client.query(
    'SELECT lender_id, amount FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 ORDER BY created_at ASC, lender_id ASC FOR UPDATE',
    [ch.id],
  )).rows;
  const lenderIds = [...new Set([
    ...rows.map((r: DomainValue) => String(r.lender_id)),
    ...(ch.welsher_lender ? [String(ch.welsher_lender)] : []),
  ].filter((id) => id && id !== 'HOUSE' && id !== String(ch.id)))].sort();
  // R2-H6-014: When skipLocked=true, distinguish momentarily locked living lenders from genuinely dead lenders
  // so lock contention defers garnishment instead of permanently deleting the debt into street_tax.
  const livingLenders = opts.skipLocked
    ? new Set<string>(
      lenderIds.length
        ? (await client.query('SELECT id FROM characters WHERE id = ANY($1) AND alive', [lenderIds])).rows.map((r: DomainValue) => String(r.id))
        : [],
    )
    : null;
  const lockSql = opts.skipLocked
    ? 'SELECT id FROM characters WHERE id = ANY($1) AND alive ORDER BY id FOR UPDATE SKIP LOCKED'
    : 'SELECT id FROM characters WHERE id = ANY($1) AND alive ORDER BY id FOR UPDATE';
  const aliveLenders = new Set<string>(
    lenderIds.length
      ? (await client.query(lockSql, [lenderIds])).rows.map((r: DomainValue) => String(r.id))
      : [],
  );
  const isLockedLivingLender = (lid: string | null) =>
    Boolean(opts.skipLocked && lid && lid !== 'HOUSE' && livingLenders?.has(lid) && !aliveLenders.has(lid));

  let remToPay = payTotal;
  let actualPaid = 0;
  let totalToLender = 0;
  let totalVig = 0;
  const paySingle = async (lenderId: string | null, amt: number, remainingAfter: number, inheritedSlice = 0) => {
    actualPaid += amt;
    if (lenderId && lenderId !== 'HOUSE' && aliveLenders.has(lenderId)) {
      const inhAmt = Math.min(amt, Math.max(0, Math.floor(inheritedSlice)));
      const normAmt = amt - inhAmt;
      const normVig = normAmt > 0 ? loanVig(normAmt) : 0;
      const inhBaseVig = inhAmt > 0 ? loanVig(inhAmt) : 0;
      const inhVig = inhAmt > 0 ? inhBaseVig + Math.floor((inhAmt - inhBaseVig) * 0.75) : 0;
      const vig = normVig + inhVig;
      const toLender = amt - vig;
      const paidLender = await client.query(
        'UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id',
        [lenderId, toLender],
      );
      if (paidLender.rowCount) {
        totalToLender += toLender;
        totalVig += vig;
        await ledgerFn(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'loan:garnish', counterparty: lenderId });
        if (toLender > 0) {
          await ledgerFn(client, { characterId: lenderId, currency: 'cash', amount: toLender, reason: 'loan:garnish', counterparty: ch.id });
        }
        await payVig(client, ledgerFn, vig);
        if (notifyFn) await notifyFn(client, lenderId, 'loan_garnished', { from: ch.name, paid: toLender, remaining: remainingAfter });
        return;
      }
    }
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
    await ledgerFn(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'loan:garnish' });
  };
  let runningRemaining = Math.max(0, Math.floor(Number(ch.welsher_debt || 0)));
  let skippedAnyRow = false;
  if (rows.length) {
    for (const r of rows) {
      if (remToPay <= 0) break;
      const owedHere = Math.floor(Number(r.amount || 0));
      if (owedHere <= 0) continue;
      const lid = String(r.lender_id);
      if (isLockedLivingLender(lid)) {
        skippedAnyRow = true;
        continue;
      }
      const slice = Math.min(remToPay, owedHere);
      const leftHere = owedHere - slice;
      const inhBefore = Math.min(owedHere, await readInheritedWelsherAmount(client, ch.id, lid));
      const inhSlice = Math.min(slice, inhBefore);
      if (leftHere <= 0) {
        await client.query('DELETE FROM welsher_debts WHERE borrower_id=$1 AND lender_id=$2', [ch.id, lid]);
        await setInheritedWelsherAmount(client, ch.id, lid, 0);
      } else {
        await client.query('UPDATE welsher_debts SET amount=$3 WHERE borrower_id=$1 AND lender_id=$2', [ch.id, lid, leftHere]);
        await setInheritedWelsherAmount(client, ch.id, lid, Math.min(leftHere, inhBefore - inhSlice));
      }
      remToPay -= slice;
      runningRemaining = Math.max(0, runningRemaining - slice);
      await paySingle(lid, slice, runningRemaining, inhSlice);
    }
  }
  if (remToPay > 0 && !skippedAnyRow) {
    const fallbackLender = ch.welsher_lender ? String(ch.welsher_lender) : null;
    if (!isLockedLivingLender(fallbackLender)) {
      runningRemaining = Math.max(0, runningRemaining - remToPay);
      await paySingle(fallbackLender, remToPay, runningRemaining, 0);
    }
  }
  const nextRow = (await client.query(
    'SELECT lender_id FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 ORDER BY created_at ASC, lender_id ASC LIMIT 1',
    [ch.id],
  )).rows[0];
  const nextLender = runningRemaining <= 0 ? null : (nextRow?.lender_id || ch.welsher_lender || null);
  ch.welsher_debt = runningRemaining;
  ch.welsher_lender = nextLender;
  await client.query(
    'UPDATE characters SET welsher_debt=$2, welsher_lender=$3 WHERE id=$1',
    [ch.id, runningRemaining, nextLender],
  );
  return { remaining: runningRemaining, toLender: totalToLender, vig: totalVig, paid: actualPaid };
}

export async function garnishWelsherDebt(
  client: PoolClientLike,
  ch: CharacterRecord,
  grossInflow: number,
  ledgerFn: ActionContext['ledger'] = ledger,
): Promise<number> {
  const debt = Math.floor(Number(ch.welsher_debt || 0));
  if (debt <= 0 || !(grossInflow > 0)) return 0;
  const g = Math.min(debt, Math.floor(grossInflow * 0.5));
  if (g <= 0) return 0;
  const res = await distributeWelsherPayment(client, ch, g, ledgerFn, null, { skipLocked: true });
  return res.paid;
}

export async function settleWelsherDebt(ch: CharacterRecord, rawAmount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot settle welsher debt from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to settle your welsher debt.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — you can't settle street debts under marshal cover.");
  const debt = Math.floor(Number(ch.welsher_debt || 0));
  if (debt <= 0) throw new GameError('clean', 'You carry no welsher shortfall to settle.');
  const parsed = typeof rawAmount === 'object' && rawAmount !== null
    ? (rawAmount.amount ?? rawAmount.pay)
    : rawAmount;
  let pay = debt;
  if (parsed !== undefined && parsed !== null && parsed !== '' && parsed !== 'all') {
    const reqAmt = parseStrictInt(parsed);
    if (reqAmt === null || reqAmt <= 0) throw new GameError('amount', 'Enter a positive payment amount.');
    const minPay = Math.min(debt, 100);
    if (reqAmt < minPay) throw new GameError('amount', `Minimum welsher debt payment is ${usd(minPay)}.`);
    pay = Math.min(debt, reqAmt);
  }
  if (Number(ch.cash) < pay) throw new GameError('cash', `Settling that welsher shortfall takes ${usd(pay)} in pocket.`);
  ch.cash = Number(ch.cash) - pay;
  const { remaining, toLender, vig } = await distributeWelsherPayment(client, ch, pay, h.ledger, h.notify);
  return {
    ok: true,
    op: 'loan_settle_debt',
    paid: pay,
    toLender,
    vig,
    welsherDebt: remaining,
    cleared: remaining === 0,
  };
}

export async function voidLoansAtDeath(client: PoolClientLike, victimId: DomainValue, h: ActionContext, killerCh: DomainValue = null, lootRate = 0, heirId: DomainValue = null) {
  await client.query('DELETE FROM welsher_debts WHERE borrower_id=$1', [victimId]);
  await client.query("DELETE FROM telemetry WHERE event='welsher_inherited' AND id LIKE $1", [`welsher_inherited:${String(victimId)}:%`]);
  const openRows = (await client.query(
    "SELECT principal FROM loans WHERE lender_character=$1 AND status='open' FOR UPDATE", [victimId])).rows;
  const openEscrow = openRows.reduce((a: DomainValue, r: DomainValue) => a + Number(r.principal), 0);
  let looted = 0;
  if (openEscrow > 0) {
    const loot = killerCh && lootRate > 0 ? Math.floor(openEscrow * lootRate) : 0;
    if (loot > 0) {
      killerCh.cash = Number(killerCh.cash) + loot; // the killer is the in-memory actor — never SQL (persist clobber)
      looted = loot;
      await h.ledger(client, { characterId: killerCh.id, currency: 'cash', amount: loot, reason: 'whack:loot', counterparty: victimId });
      await h.ledger(client, { currency: 'cash', amount: -loot, reason: 'loan:loot', counterparty: victimId }); // escrow-side outflow
    }
    const burn = openEscrow - loot;
    if (burn > 0) await h.ledger(client, { currency: 'cash', amount: -burn, reason: 'loan:death', counterparty: victimId });
  }
  await client.query("DELETE FROM loans WHERE lender_character=$1 AND status='open'", [victimId]);
  const active = (await client.query(
    "SELECT id, lender_character, borrower_character, collateral_car, collateral_omr, inherited FROM loans WHERE (lender_character=$1 OR borrower_character=$1) AND status='active' ORDER BY id FOR UPDATE", [victimId])).rows;
  let inherited = 0;
  let repossessedCars = 0;
  for (const l of active) {
    if (l.lender_character === victimId && l.borrower_character && heirId) {
      // Wave 28 #47: Debt survives lender death (preventing borrower assassination wipes),
      // but is tagged inherited=true so 75% of realized cash proceeds are taxed on settlement/sale.
      await client.query('UPDATE loans SET lender_character=$2, for_sale=NULL, inherited=true WHERE id=$1', [l.id, heirId]);
      inherited++;
      await h.notify(client, l.borrower_character, 'loan_inherited', { loanId: l.id });
    } else if (l.lender_character === victimId && l.borrower_character) {
      if (l.collateral_car) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [l.collateral_car]);
      const pomr = Math.floor(Number(l.collateral_omr) || 0);
      if (pomr > 0) {
        const bAcct = (await client.query('SELECT account_id FROM characters WHERE id=$1', [l.borrower_character])).rows[0];
        if (bAcct) {
          if (h.acct && h.accountId === bAcct.account_id) {
            h.acct.omr = Number(h.acct.omr) + pomr;
          } else if (h.victimAcct && h.victimAcct.account_id === bAcct.account_id) {
            h.victimAcct.omr = Number(h.victimAcct.omr) + pomr;
          } else {
            await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [bAcct.account_id, pomr]);
          }
          await h.ledger(client, { accountId: bAcct.account_id, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: victimId });
        }
      }
      await h.notify(client, l.borrower_character, 'loan_voided', { reason: 'lender_dead' });
    } else if (l.borrower_character === victimId) {
      let carRepossessed = false;
      if (l.collateral_car && l.lender_character && l.lender_character !== 'HOUSE') {
        const lenderAlive = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [l.lender_character])).rows[0];
        if (lenderAlive) {
          if (l.inherited) {
            // R3-H10-003 (R2-H6-001 parity): Inherited collateral cars cannot transfer tax-free on borrower death — impound and credit 25% estate-taxed proceeds via fence.
            const carRow = (await client.query(
              'SELECT id, model_id, trim_id, dmg FROM cars WHERE id=$1 AND character_id=$2 AND NOT minted_onchain FOR UPDATE',
              [l.collateral_car, victimId],
            )).rows[0];
            if (carRow) {
              const carEstateNet = Math.floor(carCollateralValue(carRow.model_id, carRow.trim_id, carRow.dmg) * 0.25);
              await client.query('DELETE FROM cars WHERE id=$1', [carRow.id]);
              await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [victimId, carRow.id]);
              if (killerCh && killerCh.id === l.lender_character) {
                killerCh.cash = Number(killerCh.cash) + carEstateNet;
              } else {
                await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [l.lender_character, carEstateNet]);
              }
              await h.ledger(client, { characterId: l.lender_character, currency: 'cash', amount: carEstateNet, reason: 'fence', counterparty: victimId });
              carRepossessed = true;
            }
          } else {
            const moved = await client.query(
              'UPDATE cars SET character_id=$2, pledged=false, listed=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1 AND character_id=$3 AND NOT minted_onchain RETURNING *',
              [l.collateral_car, l.lender_character, victimId],
            );
            if (moved.rowCount) {
              carRepossessed = true;
              repossessedCars++;
              await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [victimId, l.collateral_car]);
              await logCarCollect(client, l.lender_character, l.collateral_car);
              if (killerCh && killerCh.id === l.lender_character && h.owned?.cars && !h.owned.cars.some((x: DomainValue) => x.id === l.collateral_car)) {
                h.owned.cars.push(moved.rows[0]);
              }
            }
          }
        }
      }
      const pomr = Math.floor(Number(l.collateral_omr) || 0);
      let lenderOmrReturned = 0;
      let lenderOmrLooted = 0;
      if (pomr > 0 && l.lender_character !== 'HOUSE') {
        // Cap third-party collateral death loot at M3.OMR_LOOT_COMMITTED (20%) — equivalent to staked $OMR so alt-ring loans
        // gain zero loot-shelter advantage over staking while protecting 80% of honest lenders' secured collateral.
        const loot = killerCh && lootRate > 0 && h.acct ? Math.floor(pomr * Math.min(1, M3.OMR_LOOT_COMMITTED)) : 0;
        if (loot > 0) {
          h.acct.omr = Number(h.acct.omr) + loot; // the killer is the in-memory actor — never SQL
          await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: loot, reason: 'loan:pledge:loot', counterparty: victimId });
        }
        const rest = pomr - loot;
        lenderOmrLooted = loot;
        lenderOmrReturned = rest;
        if (rest > 0) {
          const victimAcctId = h.victimAcct?.account_id
            || (await client.query('SELECT account_id FROM characters WHERE id=$1', [victimId])).rows[0]?.account_id;
          const victimIsAgent = h.victimAcct?.agent_flag !== undefined
            ? Boolean(h.victimAcct.agent_flag)
            : await isAgentAccount(client, victimAcctId);
          const lAcct = (killerCh && killerCh.id === l.lender_character && h.acct)
            ? { account_id: h.accountId, agent_flag: Boolean(h.acct.agent_flag) }
            : (await client.query(
              'SELECT c.account_id, ap.agent_flag FROM characters c JOIN account_persistent ap ON ap.account_id=c.account_id WHERE c.id=$1',
              [l.lender_character],
            )).rows[0];
          if (lAcct) {
            const crossCohort = victimIsAgent !== Boolean(lAcct.agent_flag);
            const omrTax = crossCohort ? rest : (l.inherited ? Math.floor(rest * 0.75) : 0);
            const omrNet = rest - omrTax;
            lenderOmrReturned = omrNet;
            if (omrNet > 0) {
              if (killerCh && killerCh.id === l.lender_character && h.acct) {
                h.acct.omr = Number(h.acct.omr) + omrNet; // the lender IS the killer — in-memory, never SQL
              } else {
                await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [lAcct.account_id, omrNet]);
              }
            }
            await h.ledger(client, { accountId: lAcct.account_id, currency: 'omr', amount: rest, reason: 'loan:seize:omr', counterparty: victimId });
            if (omrTax > 0) {
              await h.ledger(client, { accountId: lAcct.account_id, currency: 'omr', amount: -omrTax, reason: 'death:duty', counterparty: victimId });
            }
          }
        }
      }
      if (l.lender_character !== 'HOUSE') {
        await h.notify(client, l.lender_character, 'loan_defaulted', {
          reason: 'borrower_dead',
          omr: lenderOmrReturned,
          looted: lenderOmrLooted,
          pledged: pomr,
          car: carRepossessed,
        });
      }
    }
  }
  await client.query("DELETE FROM loans WHERE (lender_character=$1 OR borrower_character=$1) AND status='active'", [victimId]);
  await settleCollateralLoanRequestsAtDeath(client, victimId, h, killerCh, lootRate);
  return { looted, inherited, repossessedCars };
}

export async function settleCollateralLoanRequestsAtDeath(
  client: PoolClientLike,
  victimId: DomainValue,
  h: ActionContext,
  killerCh: DomainValue = null,
  lootRate = 0,
) {
  const openReqs = (await client.query(
    "SELECT * FROM collateral_loan_requests WHERE borrower_id=$1 AND status='open' FOR UPDATE", [victimId],
  )).rows;
  for (const rq of openReqs) {
    if (rq.collateral_car_id) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [rq.collateral_car_id]);
    const pomr = Math.floor(Number(rq.collateral_omr) || 0);
    if (pomr > 0) {
      const loot = killerCh && lootRate > 0 && h.acct ? Math.floor(pomr * Math.min(1, M3.OMR_LOOT_IDLE)) : 0;
      if (loot > 0) {
        h.acct.omr = Number(h.acct.omr) + loot;
        await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: loot, reason: 'loan:pledge:loot', counterparty: victimId });
      }
      const rest = pomr - loot;
      if (rest > 0) {
        if (h.victimAcct && rq.borrower_account !== h.accountId) {
          h.victimAcct.omr = Number(h.victimAcct.omr) + rest;
        } else if (h.acct && h.accountId === rq.borrower_account) {
          h.acct.omr = Number(h.acct.omr) + rest;
        } else {
          await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [rq.borrower_account, rest]);
        }
        await h.ledger(client, { accountId: rq.borrower_account, currency: 'omr', amount: rest, reason: 'loan:pledge:return', counterparty: victimId });
      }
    }
    await client.query("UPDATE collateral_loan_requests SET status='cancelled' WHERE id=$1", [rq.id]);
  }
  return openReqs.length;
}

export async function sweepLoans(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  let refunded = 0, welshed = 0;
  const stale = (await pool.query(
    "SELECT id, lender_character FROM loans WHERE status='open' AND offered_at < $1 ORDER BY id",
    [new Date(now.getTime() - LOAN.OFFER_TTL_MS)])).rows;
  for (const { id, lender_character } of stale) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lender = (await client.query('SELECT id, cash FROM characters WHERE id=$1 AND alive FOR UPDATE', [lender_character])).rows[0];
      const loan = (await client.query("SELECT * FROM loans WHERE id=$1 AND status='open' FOR UPDATE", [id])).rows[0];
      if (!loan) { await client.query('ROLLBACK'); continue; }
      if (lender) { // a living lender gets the escrow back; a dead one's estate already burned it
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [lender_character, Number(loan.principal)]);
        await ledger(client, { characterId: lender_character, currency: 'cash', amount: Number(loan.principal), reason: 'loan:refund' });
      }
      await client.query("UPDATE loans SET status='cancelled' WHERE id=$1", [id]);
      await client.query('COMMIT'); if (lender) refunded++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLoans offer', id, e.message); }
    finally { client.release(); }
  }
  // expired collateralized loan requests
  const staleReqs = (await pool.query(
    "SELECT id, borrower_id, borrower_account FROM collateral_loan_requests WHERE status='open' AND expires_at < $1 ORDER BY id",
    [now],
  )).rows;
  for (const sr of staleReqs) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [sr.borrower_id]);
      await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [sr.borrower_account]);
      const rq = (await client.query("SELECT * FROM collateral_loan_requests WHERE id=$1 AND status='open' FOR UPDATE", [sr.id])).rows[0];
      if (!rq) { await client.query('ROLLBACK'); continue; }
      if (rq.collateral_car_id) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [rq.collateral_car_id]);
      const pomr = Math.floor(Number(rq.collateral_omr) || 0);
      if (pomr > 0) {
        await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [rq.borrower_account, pomr]);
        await ledger(client, { accountId: rq.borrower_account, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: sr.borrower_id });
      }
      await client.query("UPDATE collateral_loan_requests SET status='cancelled' WHERE id=$1", [sr.id]);
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLoans request', sr.id, e.message); }
    finally { client.release(); }
  }
  // overdue debts → the borrower is branded a welsher AND goes WANTED (the underworld posts a pool
  // bounty on their head). Per-borrower txn so the bounty posts atomically; each re-checks under the
  // character lock that a STILL-active overdue loan exists (audit TOCTOU: repay has no due gate, so a
  // borrower who squared up after `due_at` but before this pass must keep a clean name).
  // R4-H7-011: Never auto-welsh an innocent borrower whose lender was banned or is dead.
  const overdue = (await pool.query(
    `SELECT DISTINCT l.borrower_character
       FROM loans l
       LEFT JOIN characters lc ON lc.id = l.lender_character
       LEFT JOIN accounts la ON la.id = lc.account_id
      WHERE l.status='active' AND l.due_at < $1
        AND (l.lender_character = 'HOUSE' OR (lc.alive AND COALESCE(la.status, 'active') <> 'banned'))`,
    [now],
  )).rows;
  for (const { borrower_character } of overdue) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const b = (await client.query('SELECT id, welsher FROM characters WHERE id=$1 AND alive FOR UPDATE', [borrower_character])).rows[0];
      const still = b && (await client.query(
        `SELECT 1
           FROM loans l
           LEFT JOIN characters lc ON lc.id = l.lender_character
           LEFT JOIN accounts la ON la.id = lc.account_id
          WHERE l.borrower_character=$1 AND l.status='active' AND l.due_at < $2
            AND (l.lender_character = 'HOUSE' OR (lc.alive AND COALESCE(la.status, 'active') <> 'banned'))
          LIMIT 1`,
        [borrower_character, now],
      )).rows[0];
      if (!b || b.welsher || !still) { await client.query('ROLLBACK'); continue; }
      await client.query(`UPDATE characters SET welsher=true, wanted_until=$2, honor = ${sqlHonorDelta(HONOR.WELSH)} WHERE id=$1`, [borrower_character, new Date(now.getTime() + LOAN.WANTED_MS)]);
      await postWantedBounty(client, borrower_character, { ledger });
      await client.query('COMMIT'); welshed++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLoans welsher', borrower_character, e.message); }
    finally { client.release(); }
  }
  let houseCollected = 0;
  const houseDue = (await pool.query(
    "SELECT id FROM loans WHERE status='active' AND lender_character='HOUSE' AND due_at < $1 ORDER BY id", [now])).rows;
  for (const { id } of houseDue) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pre = (await client.query("SELECT borrower_character FROM loans WHERE id=$1 AND status='active'", [id])).rows[0];
      if (!pre) { await client.query('ROLLBACK'); continue; }
      const b = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [pre.borrower_character])).rows[0];
      const loan = (await client.query("SELECT * FROM loans WHERE id=$1 AND status='active' FOR UPDATE", [id])).rows[0];
      if (!loan) { await client.query('ROLLBACK'); continue; }
      if (!b) { // a dead borrower's row is normally estate-voided; belt-and-braces resolve
        await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [id]);
        await client.query('COMMIT'); continue;
      }
      const owed = loanOwed(loan.principal, loan.rate);
      const pocket = Math.floor(Number(b.cash));
      const inTransit = Math.min(Math.floor(Number(b.bank_intransit || 0)), Math.floor(Number(b.bank)));
      const collected = Math.min(owed, pocket + inTransit);
      if (collected > 0) {
        const fromPocket = Math.min(collected, pocket), fromTransit = collected - fromPocket;
        const newBank = Number(b.bank) - fromTransit;
        await client.query('UPDATE characters SET cash=$2, bank=$3, bank_intransit=$4 WHERE id=$1',
          [b.id, Number(b.cash) - fromPocket, newBank,
            Math.max(0, Math.min(Number(b.bank_intransit || 0) - fromTransit, newBank))]);
        await client.query('UPDATE loan_house SET pool = pool + $1 WHERE id=1', [collected]);
        await ledger(client, { characterId: b.id, currency: 'cash', amount: -collected, reason: 'loan:house:seize' });
      }
      const houseShortfall = Math.max(0, owed - collected);
      if (houseShortfall > 0) {
        await client.query(
          `INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1, 'HOUSE', $2)
           ON CONFLICT (borrower_id, lender_id) DO UPDATE SET amount = welsher_debts.amount + EXCLUDED.amount`,
          [b.id, houseShortfall],
        );
        await client.query(
          `UPDATE characters
              SET welsher_debt = COALESCE(welsher_debt, 0) + $2,
                  welsher_lender = COALESCE(NULLIF(welsher_lender, ''), 'HOUSE')
            WHERE id=$1`,
          [b.id, houseShortfall],
        );
      }
      await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [id]);
      await notify(client, b.id, 'loan_collected', { by: 'the house', seized: collected, shortfall: houseShortfall, wanted: true });
      await client.query('COMMIT'); houseCollected++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLoans house', id, e.message); }
    finally { client.release(); }
  }
  let forfeited = 0;
  const graceCut = new Date(now.getTime() - LOAN.GRACE_MS);
  const abandoned = (await pool.query(
    "SELECT id FROM loans WHERE status='active' AND (collateral_car IS NOT NULL OR collateral_omr > 0) AND due_at < $1 ORDER BY id", [graceCut])).rows;
  for (const { id } of abandoned) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pre = (await client.query("SELECT lender_character, borrower_character FROM loans WHERE id=$1 AND status='active'", [id])).rows[0];
      if (!pre) { await client.query('ROLLBACK'); continue; }
      const locked = new Map<string, { alive: boolean; account_id: string; status: string }>();
      for (const cid of [...new Set([pre.lender_character, pre.borrower_character].filter((x) => x && x !== 'HOUSE'))].sort()) {
        const r = (await client.query(
          `SELECT c.id, c.alive, c.account_id, COALESCE(a.status, 'active') AS status
             FROM characters c LEFT JOIN accounts a ON a.id = c.account_id
            WHERE c.id=$1 FOR UPDATE OF c`,
          [cid],
        )).rows[0];
        if (r) locked.set(String(r.id), { alive: Boolean(r.alive), account_id: String(r.account_id), status: String(r.status) });
      }
      const lenderInfo = pre.lender_character && pre.lender_character !== 'HOUSE' ? locked.get(String(pre.lender_character)) : null;
      const borrowerInfo = pre.borrower_character ? locked.get(String(pre.borrower_character)) : null;
      for (const aid of [...new Set([lenderInfo?.account_id, borrowerInfo?.account_id].filter(Boolean) as string[])].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
      }
      const loan = (await client.query("SELECT * FROM loans WHERE id=$1 AND status='active' FOR UPDATE", [id])).rows[0];
      if (!loan || (!loan.collateral_car && !(Number(loan.collateral_omr) > 0)) || new Date(loan.due_at) >= graceCut) { await client.query('ROLLBACK'); continue; }
      if (loan.lender_character !== pre.lender_character || loan.borrower_character !== pre.borrower_character) { await client.query('ROLLBACK'); continue; }
      const lenderUnavailable = !lenderInfo?.alive || lenderInfo.status === 'banned';
      const borrowerBanned = Boolean(borrowerInfo && borrowerInfo.status === 'banned');
      const car = loan.collateral_car
        ? (await client.query('SELECT id, model_id, trim_id, dmg, minted_onchain FROM cars WHERE id=$1 FOR UPDATE', [loan.collateral_car])).rows[0]
        : null;
      const pomr = Math.floor(Number(loan.collateral_omr) || 0);

      // R4-H7-011: If the lender was banned or died, release innocent borrower collateral cleanly instead of stranding it.
      if (lenderUnavailable) {
        if (car) {
          if (borrowerBanned && !car.minted_onchain) {
            await client.query('DELETE FROM cars WHERE id=$1', [car.id]);
            await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [loan.borrower_character, car.id]);
            await ledger(client, { characterId: null, currency: 'cash', amount: 0, reason: 'fence', counterparty: loan.borrower_character });
          } else {
            await client.query('UPDATE cars SET pledged=false WHERE id=$1', [car.id]);
          }
        }
        if (pomr > 0 && borrowerInfo?.account_id) {
          if (borrowerBanned) {
            await ledger(client, { accountId: borrowerInfo.account_id, currency: 'omr', amount: pomr, reason: 'loan:seize:omr', counterparty: loan.lender_character });
            await ledger(client, { accountId: borrowerInfo.account_id, currency: 'omr', amount: -pomr, reason: 'death:duty', counterparty: loan.lender_character });
          } else {
            await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [borrowerInfo.account_id, pomr]);
            await ledger(client, { accountId: borrowerInfo.account_id, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: loan.lender_character });
          }
        }
        await client.query("UPDATE loans SET status='cancelled', for_sale=NULL WHERE id=$1", [id]);
        if (borrowerInfo?.alive && !borrowerBanned) {
          await notify(client, loan.borrower_character, 'loan_voided', { reason: 'lender_banned' });
        }
        await client.query('COMMIT'); forfeited++; continue;
      }

      // R4-H9-003: NEVER transfer a banned borrower's collateral_car or collateral_omr to an accomplice lender — impound/burn cleanly (0-drift).
      if (borrowerBanned) {
        if (car) {
          if (!car.minted_onchain) {
            await client.query('DELETE FROM cars WHERE id=$1', [car.id]);
            await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [loan.borrower_character, car.id]);
            await ledger(client, { characterId: null, currency: 'cash', amount: 0, reason: 'fence', counterparty: loan.borrower_character });
          } else {
            await client.query('UPDATE cars SET pledged=false WHERE id=$1', [car.id]);
          }
        }
        if (pomr > 0 && borrowerInfo?.account_id) {
          await ledger(client, { accountId: borrowerInfo.account_id, currency: 'omr', amount: pomr, reason: 'loan:seize:omr', counterparty: loan.lender_character });
          await ledger(client, { accountId: borrowerInfo.account_id, currency: 'omr', amount: -pomr, reason: 'death:duty', counterparty: loan.lender_character });
        }
        await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [id]);
        await notify(client, loan.lender_character, 'loan_forfeited', {
          car: false,
          omr: 0,
          shortfall: loanOwed(loan.principal, loan.rate),
          bannedBorrower: true,
        });
        await client.query('COMMIT'); forfeited++; continue;
      }

      if (car) {
        if (loan.inherited) {
          const carNet = Math.floor(carCollateralValue(car.model_id, car.trim_id, car.dmg) * 0.25);
          await client.query('DELETE FROM cars WHERE id=$1', [loan.collateral_car]);
          await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [loan.borrower_character, loan.collateral_car]);
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [loan.lender_character, carNet]);
          await ledger(client, { characterId: loan.lender_character, currency: 'cash', amount: carNet, reason: 'fence', counterparty: loan.borrower_character });
        } else {
          await client.query('UPDATE cars SET character_id=$2, pledged=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [loan.collateral_car, loan.lender_character]); // clear race flags on forfeit (lender consent)
          await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [loan.borrower_character, loan.collateral_car]);
          await logCarCollect(client, loan.lender_character, loan.collateral_car); // THE COLLECTION
        }
      }
      let omrNetForLender = pomr;
      if (pomr > 0) {
        const lenderIsAgent = await isAgentAccount(client, lenderInfo.account_id);
        const borrowerIsAgent = borrowerInfo ? await isAgentAccount(client, borrowerInfo.account_id) : false;
        const crossCohort = lenderIsAgent !== borrowerIsAgent;
        const omrTax = crossCohort ? pomr : (loan.inherited ? Math.floor(pomr * 0.75) : 0);
        omrNetForLender = pomr - omrTax;
        if (omrNetForLender > 0) {
          await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [lenderInfo.account_id, omrNetForLender]);
        }
        await ledger(client, { accountId: lenderInfo.account_id, currency: 'omr', amount: pomr, reason: 'loan:seize:omr', counterparty: loan.borrower_character });
        if (omrTax > 0) {
          await ledger(client, { accountId: lenderInfo.account_id, currency: 'omr', amount: -omrTax, reason: 'death:duty', counterparty: loan.borrower_character });
        }
      }
      const carValSeized = car ? carCollateralValue(car.model_id, car.trim_id, car.dmg) : 0;
      const omrValSeized = pomr * EXCHANGE.RATE;
      const forfeitShortfall = Math.max(0, loanOwed(loan.principal, loan.rate) - carValSeized - omrValSeized);
      if (forfeitShortfall > 0 && borrowerInfo?.alive) {
        await client.query(
          `INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1, $2, $3)
           ON CONFLICT (borrower_id, lender_id) DO UPDATE SET amount = welsher_debts.amount + EXCLUDED.amount`,
          [loan.borrower_character, loan.lender_character, forfeitShortfall],
        );
        if (loan.inherited) {
          await addInheritedWelsherAmount(client, loan.borrower_character, loan.lender_character, forfeitShortfall);
        }
        await client.query(
          `UPDATE characters
              SET welsher_debt = COALESCE(welsher_debt, 0) + $2,
                  welsher_lender = COALESCE(NULLIF(welsher_lender, ''), $3)
            WHERE id=$1`,
          [loan.borrower_character, forfeitShortfall, loan.lender_character],
        );
      }
      await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [id]);
      await notify(client, loan.lender_character, 'loan_forfeited', { car: !!car, omr: omrNetForLender, shortfall: forfeitShortfall });
      await notify(client, loan.borrower_character, 'loan_forfeited', { car: !!car, omr: pomr, lost: true, shortfall: forfeitShortfall });
      await client.query('COMMIT'); forfeited++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLoans forfeit', id, e.message); }
    finally { client.release(); }
  }
  return { refunded, welshed, forfeited, houseCollected, offers: stale.length };
}

// Mod-ban cleanup helper (R4-H7-011 & R4-H9-003): cleanly resolves active loans & open collateral requests
// for a banned character (releasing innocent borrowers' collateral; impounding/burning banned borrowers' collateral
// with §10.4 zero-drift so accomplice lenders cannot extract banned assets post-ban).
export async function settleLoansAtBan(client: PoolClientLike, bannedCharId: DomainValue) {
  const cid = String(bannedCharId);
  const bannedAcctRow = (await client.query('SELECT account_id FROM characters WHERE id=$1', [cid])).rows[0];
  const bannedAcctId = bannedAcctRow?.account_id ? String(bannedAcctRow.account_id) : null;

  // 1. Cancel open collateral loan requests posted by the banned character.
  const openReqs = (await client.query(
    "SELECT * FROM collateral_loan_requests WHERE borrower_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [cid],
  )).rows;
  for (const rq of openReqs) {
    if (rq.collateral_car_id) {
      await client.query('UPDATE cars SET pledged=false WHERE id=$1', [rq.collateral_car_id]);
    }
    const pomr = Math.floor(Number(rq.collateral_omr) || 0);
    if (pomr > 0 && rq.borrower_account) {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [rq.borrower_account, pomr]);
      await ledger(client, { accountId: rq.borrower_account, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: cid });
    }
    await client.query("UPDATE collateral_loan_requests SET status='cancelled' WHERE id=$1", [rq.id]);
  }

  // 2. Settle active loans where bannedCharId is lender or borrower.
  const active = (await client.query(
    "SELECT * FROM loans WHERE (lender_character=$1 OR borrower_character=$1) AND status='active' ORDER BY id FOR UPDATE",
    [cid],
  )).rows;
  for (const l of active) {
    if (String(l.lender_character) === cid && l.borrower_character) {
      // Banned lender: release innocent borrower's collateral and void loan cleanly.
      if (l.collateral_car) {
        await client.query('UPDATE cars SET pledged=false WHERE id=$1', [l.collateral_car]);
      }
      const pomr = Math.floor(Number(l.collateral_omr) || 0);
      if (pomr > 0) {
        const bAcct = (await client.query('SELECT account_id FROM characters WHERE id=$1', [l.borrower_character])).rows[0];
        if (bAcct?.account_id) {
          await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [bAcct.account_id, pomr]);
          await ledger(client, { accountId: bAcct.account_id, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: cid });
        }
      }
      await client.query("UPDATE loans SET status='cancelled', for_sale=NULL WHERE id=$1", [l.id]);
      await notify(client, l.borrower_character, 'loan_voided', { reason: 'lender_banned' });
    } else if (String(l.borrower_character) === cid) {
      // Banned borrower: impound collateral_car (0-drift fence) and 100%-burn collateral_omr (never to accomplice lender).
      if (l.collateral_car) {
        const carRow = (await client.query('SELECT id, minted_onchain FROM cars WHERE id=$1 FOR UPDATE', [l.collateral_car])).rows[0];
        if (carRow) {
          if (!carRow.minted_onchain) {
            await client.query('DELETE FROM cars WHERE id=$1', [carRow.id]);
            await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [cid, carRow.id]);
            await ledger(client, { characterId: null, currency: 'cash', amount: 0, reason: 'fence', counterparty: cid });
          } else {
            await client.query('UPDATE cars SET pledged=false WHERE id=$1', [carRow.id]);
          }
        }
      }
      const pomr = Math.floor(Number(l.collateral_omr) || 0);
      if (pomr > 0 && bannedAcctId) {
        await ledger(client, { accountId: bannedAcctId, currency: 'omr', amount: pomr, reason: 'loan:seize:omr', counterparty: l.lender_character });
        await ledger(client, { accountId: bannedAcctId, currency: 'omr', amount: -pomr, reason: 'death:duty', counterparty: l.lender_character });
      }
      await client.query("UPDATE loans SET status='collected', for_sale=NULL WHERE id=$1", [l.id]);
      if (l.lender_character && l.lender_character !== 'HOUSE') {
        await notify(client, l.lender_character, 'loan_forfeited', { car: false, omr: 0, bannedBorrower: true });
      }
    }
  }
}
