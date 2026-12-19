import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DbPool } from '../types.ts';

interface FlowRow {
  currency: string;
  reason: string;
  faucet: string | number;
  sink: string | number;
  net: string | number;
  tx_count: string | number;
}

interface LivingBalanceRow {
  account_id: string;
  agent_flag: boolean;
  liquid: string | number;
  last_accrued_at: string | Date | null;
  acct_created_at: string | Date | null;
}

interface LiquidityTotalsRow {
  total_bought: string | number;
  total_sold: string | number;
  human_bought: string | number;
  human_sold: string | number;
}

interface LoanHealthRow {
  active_count: string | number;
  overdue_count: string | number;
  for_sale_count: string | number;
  distressed_for_sale_count: string | number;
  active_principal: string | number;
}

export interface EconomyTelemetrySnapshot {
  generatedAt: string;
  flows24h: {
    cashNet: number;
    cashFaucet: number;
    cashSink: number;
    omrNet: number;
    omrFaucet: number;
    omrSink: number;
    topCashReasons: Array<{ reason: string; faucet: number; sink: number; net: number; count: number }>;
    topOmrReasons: Array<{ reason: string; faucet: number; sink: number; net: number; count: number }>;
  };
  fairness: {
    livingHumans: number;
    livingAgents: number;
    agentSharePct: number;
    top50HumanSharePct: number;
    top50AgentSharePct: number;
    marketReserveHumanUnits: number;
    marketTotalUnits: number;
    marketHumanSharePct: number;
  };
  wealth: {
    totalLiquidCash: number;
    medianLiquid: number;
    p90Liquid: number;
    gini: number;
    over10mCount: number;
    over100mCount: number;
    projectedCompressionCash: number;
  };
  credit: {
    activeCount: number;
    overdueCount: number;
    forSaleCount: number;
    distressedForSaleCount: number;
    activePrincipal: number;
  };
  retention: {
    active24hHumans: number;
    active7dHumans: number;
    returningD1Humans: number;
    returningD7Humans: number;
    active24hAgents: number;
  };
}

function computeGini(sortedAsc: number[]): number {
  const n = sortedAsc.length;
  if (n <= 1) return 0;
  let total = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, sortedAsc[i]);
    total += v;
    weighted += (i + 1) * v;
  }
  if (total <= 0) return 0;
  const g = (2 * weighted) / (n * total) - (n + 1) / n;
  return Math.round(Math.max(0, Math.min(1, g)) * 1000) / 1000;
}

function projectedSeasonCompression(liquid: number): number {
  const tier1Floor = 10_000_000;
  const tier2Floor = 100_000_000;
  if (liquid <= tier1Floor) return 0;
  const band1 = Math.min(liquid, tier2Floor) - tier1Floor;
  const band2 = Math.max(0, liquid - tier2Floor);
  return Math.floor(band1 * 0.5 + band2 * 0.75);
}

export async function buildEconomyTelemetry(pool: DbPool): Promise<EconomyTelemetrySnapshot> {
  const nowMs = Date.now();
  const since24h = new Date(nowMs - 24 * 3600_000).toISOString();
  const since7d = new Date(nowMs - 7 * 24 * 3600_000).toISOString();

  const [flowRes, balRes, liqRes, loanRes] = await Promise.all([
    pool.query(
      `SELECT currency, reason,
              COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS faucet,
              COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS sink,
              COALESCE(SUM(amount), 0) AS net,
              COUNT(*) AS tx_count
         FROM transactions
        WHERE at >= $1 AND currency IN ('cash', 'omr')
        GROUP BY currency, reason`,
      [since24h],
    ),
    pool.query(
      `SELECT c.account_id,
              COALESCE(ap.agent_flag, false) AS agent_flag,
              GREATEST(0, COALESCE(c.cash, 0) + COALESCE(c.bank, 0)) AS liquid,
              c.last_accrued_at,
              a.created_at AS acct_created_at
         FROM characters c
         JOIN accounts a ON a.id = c.account_id
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)`,
    ),
    pool.query(
      `SELECT COALESCE(SUM(bought), 0) AS total_bought,
              COALESCE(SUM(sold), 0) AS total_sold,
              COALESCE(SUM(human_bought), 0) AS human_bought,
              COALESCE(SUM(human_sold), 0) AS human_sold
         FROM goods_market_liquidity`,
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'active') AS active_count,
              COUNT(*) FILTER (WHERE status = 'active' AND due_at IS NOT NULL AND due_at <= now()) AS overdue_count,
              COUNT(*) FILTER (WHERE status = 'active' AND for_sale IS NOT NULL) AS for_sale_count,
              COUNT(*) FILTER (WHERE status = 'active' AND for_sale IS NOT NULL AND due_at IS NOT NULL AND due_at <= now()) AS distressed_for_sale_count,
              COALESCE(SUM(principal) FILTER (WHERE status = 'active'), 0) AS active_principal
         FROM loans`,
    ),
  ]);

  const flowRows = (flowRes.rows || []) as FlowRow[];
  let cashFaucet = 0;
  let cashSink = 0;
  let omrFaucet = 0;
  let omrSink = 0;
  const cashReasons: Array<{ reason: string; faucet: number; sink: number; net: number; count: number }> = [];
  const omrReasons: Array<{ reason: string; faucet: number; sink: number; net: number; count: number }> = [];

  for (const r of flowRows) {
    const entry = {
      reason: String(r.reason || 'unknown'),
      faucet: Math.round(Number(r.faucet || 0)),
      sink: Math.round(Number(r.sink || 0)),
      net: Math.round(Number(r.net || 0)),
      count: Number(r.tx_count || 0),
    };
    if (r.currency === 'cash') {
      cashFaucet += entry.faucet;
      cashSink += entry.sink;
      cashReasons.push(entry);
    } else if (r.currency === 'omr') {
      omrFaucet += entry.faucet;
      omrSink += entry.sink;
      omrReasons.push(entry);
    }
  }
  cashReasons.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
  omrReasons.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));

  const balRows = (balRes.rows || []) as LivingBalanceRow[];
  const since24hMs = Date.parse(since24h);
  const since7dMs = Date.parse(since7d);
  let livingHumans = 0;
  let livingAgents = 0;
  let active24hHumans = 0;
  let active7dHumans = 0;
  let returningD1Humans = 0;
  let returningD7Humans = 0;
  let active24hAgents = 0;
  let totalLiquidCash = 0;
  let over10mCount = 0;
  let over100mCount = 0;
  let projectedCompressionCash = 0;

  const liquidValues: number[] = [];
  const ranked: Array<{ liquid: number; agent: boolean }> = [];

  for (const row of balRows) {
    const liquid = Math.max(0, Math.floor(Number(row.liquid || 0)));
    const isAgent = Boolean(row.agent_flag);
    const activeMs = row.last_accrued_at ? new Date(row.last_accrued_at).getTime() : 0;
    const createdMs = row.acct_created_at ? new Date(row.acct_created_at).getTime() : nowMs;
    liquidValues.push(liquid);
    ranked.push({ liquid, agent: isAgent });
    totalLiquidCash += liquid;
    if (liquid >= 10_000_000) over10mCount++;
    if (liquid >= 100_000_000) over100mCount++;
    projectedCompressionCash += projectedSeasonCompression(liquid);

    if (isAgent) {
      livingAgents++;
      if (activeMs >= since24hMs) active24hAgents++;
    } else {
      livingHumans++;
      if (activeMs >= since24hMs) {
        active24hHumans++;
        if (createdMs <= since24hMs) returningD1Humans++;
      }
      if (activeMs >= since7dMs) {
        active7dHumans++;
        if (createdMs <= since7dMs) returningD7Humans++;
      }
    }
  }

  liquidValues.sort((a, b) => a - b);
  const medianLiquid = liquidValues.length ? liquidValues[Math.floor(liquidValues.length / 2)] : 0;
  const p90Liquid = liquidValues.length
    ? liquidValues[Math.min(liquidValues.length - 1, Math.floor(liquidValues.length * 0.9))]
    : 0;

  ranked.sort((a, b) => b.liquid - a.liquid);
  const top50 = ranked.slice(0, 50);
  const top50Total = top50.reduce((sum, x) => sum + x.liquid, 0);
  const top50Agent = top50.filter((x) => x.agent).reduce((sum, x) => sum + x.liquid, 0);
  const top50Human = top50Total - top50Agent;

  const liq = ((liqRes.rows || [])[0] || {}) as Partial<LiquidityTotalsRow>;
  const marketTotalUnits = Math.max(0, Number(liq.total_bought || 0) + Number(liq.total_sold || 0));
  const marketReserveHumanUnits = Math.max(0, Number(liq.human_bought || 0) + Number(liq.human_sold || 0));

  const ln = ((loanRes.rows || [])[0] || {}) as Partial<LoanHealthRow>;
  const livingTotal = livingHumans + livingAgents;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    flows24h: {
      cashNet: cashFaucet - cashSink,
      cashFaucet,
      cashSink,
      omrNet: omrFaucet - omrSink,
      omrFaucet,
      omrSink,
      topCashReasons: cashReasons.slice(0, 8),
      topOmrReasons: omrReasons.slice(0, 6),
    },
    fairness: {
      livingHumans,
      livingAgents,
      agentSharePct: livingTotal > 0 ? Math.round((livingAgents / livingTotal) * 1000) / 10 : 0,
      top50HumanSharePct: top50Total > 0 ? Math.round((top50Human / top50Total) * 1000) / 10 : 0,
      top50AgentSharePct: top50Total > 0 ? Math.round((top50Agent / top50Total) * 1000) / 10 : 0,
      marketReserveHumanUnits,
      marketTotalUnits,
      marketHumanSharePct: marketTotalUnits > 0 ? Math.round((marketReserveHumanUnits / marketTotalUnits) * 1000) / 10 : 0,
    },
    wealth: {
      totalLiquidCash,
      medianLiquid,
      p90Liquid,
      gini: computeGini(liquidValues),
      over10mCount,
      over100mCount,
      projectedCompressionCash,
    },
    credit: {
      activeCount: Number(ln.active_count || 0),
      overdueCount: Number(ln.overdue_count || 0),
      forSaleCount: Number(ln.for_sale_count || 0),
      distressedForSaleCount: Number(ln.distressed_for_sale_count || 0),
      activePrincipal: Math.round(Number(ln.active_principal || 0)),
    },
    retention: {
      active24hHumans,
      active7dHumans,
      returningD1Humans,
      returningD7Humans,
      active24hAgents,
    },
  };
}

export function register(
  app: FastifyInstance,
  { pool, modAuth }: { pool: DbPool; modAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> },
): void {
  app.get('/v1/mod/economy-telemetry', { preHandler: modAuth }, async () => buildEconomyTelemetry(pool));
}
