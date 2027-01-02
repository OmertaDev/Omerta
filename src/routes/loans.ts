import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from '../types.ts';
// Credit & Capital Markets routes — Loans, Portfolio, Vault, Bank, Auctions & Brokers.
import * as G from '../game.ts';
import * as Loans from '../loans.ts';
import * as Portfolio from '../portfolio.ts';
import * as Treasury from '../treasury.ts';
import * as Bank from '../bank.ts';
import * as Auction from '../auction.ts';
import * as Brokers from '../brokers.ts';
import { cashAuctionLotOf, dayOf } from '../rules.ts';
import { provisionAgentAcquisitionBudget, sweepHeldAgentReferrals } from '../agentreferrals.ts';

interface LoansRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  modAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  welsherDebtsLockHooks: DomainValue;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;

interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth, modAuth, welsherDebtsLockHooks }: LoansRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  // ── Loans & Paper Market ──
  app.get('/v1/loans', { preHandler: auth }, async (req) => {
    const ch = (await pool.query('SELECT id, respect, welsher, welsher_debt, welsher_lender FROM characters WHERE account_id=$1 AND alive', [subOf(req)])).rows[0];
    return ch ? Loans.loanBoard(pool, ch) : { offers: [], active: [] };
  });
  app.post('/v1/loans', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.offerLoan(ch, req.body, client, h)));
  app.post('/v1/loans/:id/take', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.takeLoan(ch, req.params.id, req.body?.carId, client, h)));
  app.post('/v1/loans/:id/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.cancelLoan(ch, req.params.id, client, h)));
  app.post('/v1/loans/:id/repay', { preHandler: auth }, async (req) => {
    const l = (await pool.query(
      `SELECT l.lender_character, c.alive AS lender_alive, COALESCE(a.status, 'active') AS lender_status
         FROM loans l
         LEFT JOIN characters c ON c.id = l.lender_character
         LEFT JOIN accounts a ON a.id = c.account_id
        WHERE l.id=$1 AND l.status='active'`,
      [req.params.id],
    )).rows[0];
    if (!l) throw new G.GameError('no_loan', 'No such debt to square.');
    if (l.lender_character === 'HOUSE' || !l.lender_alive || l.lender_status === 'banned') {
      return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Loans.repayLoan(ch, null, req.params.id, client, h));
    }
    return G.withTwoCharacters(pool, subOf(req), String(l.lender_character), (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.repayLoan(ch, victim, req.params.id, client, h));
  });
  app.post('/v1/loans/:id/collect', { preHandler: auth }, async (req) => {
    const l = (await pool.query(
      `SELECT l.borrower_character, c.alive AS borrower_alive, COALESCE(a.status, 'active') AS borrower_status
         FROM loans l
         LEFT JOIN characters c ON c.id = l.borrower_character
         LEFT JOIN accounts a ON a.id = c.account_id
        WHERE l.id=$1 AND l.status='active'`,
      [req.params.id],
    )).rows[0];
    if (!l) throw new G.GameError('no_loan', 'No such debt to collect.');
    if (!l.borrower_alive || l.borrower_status === 'banned') {
      const sub = subOf(req);
      return G.withCharacter(
        pool,
        sub,
        (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Loans.collectLoan(ch, null, req.params.id, client, h),
        {
          beforeCharacterLock: async (client: PoolClientLike) => {
            const meId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0]?.id;
            const ids = [...new Set([meId, l.borrower_character].filter(Boolean).map(String))].sort();
            for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          },
        },
      );
    }
    return G.withTwoCharacters(pool, subOf(req), String(l.borrower_character), (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.collectLoan(ch, victim, req.params.id, client, h));
  });
  const loanBountyLockHooks = (loanId: string, rawKind: unknown, accountId: string) => {
    const prelockedCharIds = new Set<string>();
    return {
      prelockedCharIds,
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelockedCharIds.clear();
        const kind = rawKind == null || rawKind === '' ? 'kill' : String(rawKind).trim().toLowerCase();
        if (kind !== 'kill' && kind !== 'hospitalize') return;
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
        const loanRow = (await client.query('SELECT borrower_character FROM loans WHERE id=$1', [String(loanId || '')])).rows[0];
        const targetId = loanRow?.borrower_character ? String(loanRow.borrower_character) : null;
        let funderIds: string[] = [];
        if (targetId) {
          const prePot = (await client.query(
            'SELECT expires_at FROM bounties WHERE target_character=$1 AND kind=$2',
            [targetId, kind],
          )).rows[0];
          if (prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000) {
            funderIds = (await client.query(
              "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
              [targetId, kind],
            )).rows.map((r: { contributor?: unknown }) => String(r.contributor));
          }
        }
        const ids = [...new Set([meRow?.id, ...funderIds].filter(Boolean).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelockedCharIds.add(cid);
        }
      },
    };
  };
  app.post('/v1/loans/:id/bounty', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const hooks = loanBountyLockHooks(req.params.id, req.body?.kind, sub);
    return G.withCharacter(
      pool,
      sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.postLoanCollectionBounty(
        ch,
        req.params.id,
        { ...(req.body && typeof req.body === 'object' ? req.body : {}), prelockedCharIds: hooks.prelockedCharIds },
        client,
        h,
      ),
      hooks,
    );
  });
  app.post('/v1/loans/:id/sell', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.sellPaper(ch, req.params.id, req.body, client, h)));
  app.post('/v1/loans/:id/unsell', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.unsellPaper(ch, req.params.id, client, h)));
  app.post('/v1/loans/house', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.takeHouseLoan(ch, req.body?.amount, client, h)));
  app.post('/v1/loans/house/repay', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.repayHouseLoan(ch, client, h)));
  app.post('/v1/loans/request', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.requestCollateralLoan(ch, {
      principal: req.body?.principal, amount: req.body?.amount, rate: req.body?.rate, maxVigBps: req.body?.maxVigBps,
      hours: req.body?.hours, dueHours: req.body?.dueHours, carId: req.body?.carId, collateralOmr: req.body?.collateralOmr,
    }, client, h)));
  app.post('/v1/loans/requests/:id/fund', { preHandler: auth }, async (req) => {
    const rq = (await pool.query("SELECT borrower_id FROM collateral_loan_requests WHERE id=$1 AND status='open'", [req.params.id])).rows[0];
    if (!rq) throw new G.GameError('gone', 'That loan request is no longer open.');
    return G.withTwoCharacters(pool, subOf(req), String(rq.borrower_id), (lender: CharacterRecord, borrower: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Loans.fundLoanRequest(lender, borrower, req.params.id, client, h));
  });
  app.post('/v1/loans/requests/:id/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.cancelLoanRequest(ch, req.params.id, client, h)));
  app.post('/v1/loans/square', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.squareWanted(ch, client, h)));
  app.post('/v1/loans/settle-debt', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.settleWelsherDebt(ch, req.body?.amount, client, h), welsherDebtsLockHooks));
  app.post('/v1/loans/:id/buy', { preHandler: auth }, async (req) => {
    const l = (await pool.query("SELECT lender_character FROM loans WHERE id=$1 AND status='active' AND for_sale IS NOT NULL", [req.params.id])).rows[0];
    if (!l) throw new G.GameError('gone', 'That paper is off the market.');
    return G.withTwoCharacters(pool, subOf(req), String(l.lender_character), (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Loans.buyPaper(ch, victim, req.params.id, client, h));
  });

  // ── Portfolio, Vault & Bank ──
  app.get('/v1/portfolio', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.portfolioBoard(ch, client, h)));
  app.post('/v1/portfolio/invest', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.invest(ch, req.body?.ticker, req.body?.omr, client, h)));
  app.post('/v1/gangs/portfolio/invest', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.familyInvest(ch, req.body?.ticker, req.body?.omr, client, h)));
  app.post('/v1/portfolio/dividend', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.claimDividend(ch, client, h)));
  app.post('/v1/gangs/portfolio/dividend', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.claimFamilyDividend(ch, client, h)));
  app.get('/v1/vault', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Treasury.vaultBoard(client, ch.account_id)));
  app.get('/v1/bank', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const board = await G.readCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike) => Bank.bankBoard(client, ch.account_id));
    const protocol = await Bank.bankPosition(pool, sub).catch(() => ({ dormant: true, market: 'Denari' }));
    return { ...board, protocol };
  });
  app.post('/v1/vault/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Treasury.claimVaulted(ch, req.body?.omr, client, h)));
  app.post('/v1/gangs/portfolio/name', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.nameFamilyDynasty(ch, req.body?.name, client, h)));
  app.post('/v1/dynasty/name', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Portfolio.nameDynasty(ch, req.body?.name, client, h)));

  // ── Auctions & Consignments ──
  const lockAuctionBidder = (sql: string, id: string, accountId: string) => {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelocked.clear();
        const row = (await client.query(sql, [id])).rows[0];
        const ids = [...new Set([accountId, row?.bidder].filter(Boolean).map(String))].sort();
        const charIds: string[] = [];
        for (const acctId of ids) {
          const chRow = (await client.query(
            'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
            [acctId],
          )).rows[0];
          if (chRow?.id) charIds.push(String(chRow.id));
        }
        for (const cid of [...new Set(charIds)].sort()) {
          await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
        }
        for (const acctId of ids) {
          await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acctId]);
          prelocked.add(acctId);
        }
      },
    };
  };
  app.get('/v1/auction', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Auction.auctionBoard(ch, client, h)));
  app.get('/v1/auction/cash', { preHandler: auth }, async (req) =>
    Auction.cashAuctionBoard(pool, subOf(req)));
  app.post('/v1/auction/cash/bid', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const prelocked = new Set<string>();
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.bidCashAuction(ch, req.body?.amount, client, h, prelocked), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelocked.clear();
        const callerId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0]?.id;
        const lotId = cashAuctionLotOf().lotId;
        const liveLot = (await client.query(
          "SELECT bidder_character FROM cash_auctions WHERE lot_id=$1 AND status='live'",
          [lotId],
        )).rows[0];
        const ids = [...new Set([callerId, liveLot?.bidder_character].filter(Boolean).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
      },
    });
  });
  app.post('/v1/auction/cash/claim-relic', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.claimPendingCashAuctionRelics(client, ch, !h.acct?.agent_flag)));
  app.post('/v1/auction/:lotId/bid', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const lock = lockAuctionBidder('SELECT bidder FROM auctions WHERE lot_id=$1', req.params.lotId, sub);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.bidAuction(ch, req.params.lotId, req.body?.amount, client, h, lock.prelocked),
    { beforeCharacterLock: lock.beforeCharacterLock });
  });
  app.post('/v1/auction/consign', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Auction.consignTrophy(ch, req.body?.lotId, req.body?.reserve, client, h)));
  app.post('/v1/auction/consign-gear', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.consignGear(ch, { gearId: req.body?.gearId, reserve: req.body?.reserve }, client, h)));
  app.post('/v1/auction/consign/:id/bid', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const lock = lockAuctionBidder('SELECT bidder FROM auction_consignments WHERE id=$1', req.params.id, sub);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.bidConsignment(ch, req.params.id, req.body?.amount, client, h, lock.prelocked),
    { beforeCharacterLock: lock.beforeCharacterLock });
  });
  app.post('/v1/auction/consign/:id/cancel', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const lock = lockAuctionBidder('SELECT bidder FROM auction_consignments WHERE id=$1', req.params.id, sub);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Auction.reclaimConsignment(ch, req.params.id, client, h, lock.prelocked),
    { beforeCharacterLock: lock.beforeCharacterLock });
  });

  // ── The Brokers & Mod Acquisition Budgets ──
  app.get('/v1/brokers', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Brokers.brokerBoard(client, ch)));
  app.post('/v1/brokers/activate', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Brokers.activate(ch, client, h, req.body?.tier)));
  app.get('/v1/mod/brokers', { preHandler: modAuth }, async () => Brokers.epochBoard(pool));
  app.post('/v1/mod/brokers/allocate', { preHandler: modAuth }, async (req) => {
    const raw = req.body?.endDay;
    if (raw == null) return Brokers.allocateEpoch(pool, {});
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) {
      throw new G.GameError('args', 'endDay must be a completed non-negative day integer.');
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || n > 2147483647 || n >= dayOf()) {
      throw new G.GameError('args', 'endDay must be a completed non-negative day integer.');
    }
    return Brokers.allocateEpoch(pool, { endDay: n });
  });
  app.post('/v1/mod/agent-budgets', { preHandler: modAuth }, async (req) => {
    const budget = await provisionAgentAcquisitionBudget(pool, req.body || {});
    const swept = req.body?.sweep === false ? { released: 0, totalPaid: 0 }
      : await sweepHeldAgentReferrals(pool, { campaignId: budget.campaignId, ledgerFn: G.ledger });
    return { ...budget, swept };
  });
  app.post('/v1/mod/agent-budgets/sweep', { preHandler: modAuth }, async (req) =>
    sweepHeldAgentReferrals(pool, { campaignId: req.body?.campaignId || 'organic', limit: req.body?.limit, ledgerFn: G.ledger }));
}
