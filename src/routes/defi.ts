import type { DbPool, DomainValue } from '../types.ts';
// Public Capital Desk DeFi snapshot route (GET /v1/defi).
// Read-only status board — publishes honest dormant/unconfigured status and fixed Market V2 fee
// routing when on-chain deployment is inactive, and never fabricates zero reserves or enables
// unverified wallet transactions.
import * as Chain from '../chain.ts';

const FIXED_FEE_ROUTES = Object.freeze([
  {
    source: 'Buy & sell base fee',
    destination: 'Developer treasury',
    bps: 127,
    description: 'Fixed Market V2 base fee split (1.27%)',
  },
  {
    source: 'Buy & sell base fee',
    destination: 'RWA reserve',
    bps: 51,
    description: 'Fixed Market V2 base fee split (0.51%)',
  },
  {
    source: 'Buy & sell base fee',
    destination: 'Community treasury',
    bps: 76,
    description: 'Fixed Market V2 base fee split (0.76%)',
  },
  {
    source: 'Buy & sell base fee',
    destination: 'Protocol-owned liquidity (POL)',
    bps: 96,
    description: 'Fixed Market V2 base fee split (0.96% + rounding remainder)',
  },
  {
    source: 'Staking rewards allocation',
    destination: 'Native ETH staking rewards',
    bps: 50,
    description: 'Fixed 0.50% allocation (4.00% total ordinary protocol charge)',
  },
]);

export async function buildDefiSnapshot(pool: DbPool) {
  const observedAt = new Date().toISOString();
  let chainCfg: { chainId: number; verifyingContract: string } | null = null;
  try {
    chainCfg = Chain.chainConfig();
  } catch {
    chainCfg = null;
  }

  let oracle: DomainValue = null;
  try {
    oracle = await Chain.bondOracleHealth(pool);
  } catch {
    oracle = null;
  }

  const configured = Boolean(chainCfg);
  const contracts: DomainValue[] = [];
  if (chainCfg?.verifyingContract) {
    contracts.push({
      key: 'voucher_claim',
      name: 'VoucherClaim',
      address: chainCfg.verifyingContract,
      runtimeVerified: null,
      ownerVerified: null,
      paused: null,
    });
  }

  let reserve: DomainValue = {
    availableOmr: null,
    reserveRatio: null,
    onchainClaimBalanceWei: null,
  };
  if (configured) {
    try {
      const status = await Chain.reserveStatus(pool);
      const avail = Number(status?.available ?? NaN);
      const ratio = status?.reserveRatio != null ? Number(status.reserveRatio) : NaN;
      reserve = {
        availableOmr: Number.isFinite(avail) ? avail : null,
        reserveRatio: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
        onchainClaimBalanceWei: null,
      };
    } catch {
      /* keep null fields rather than fabricating zeroes */
    }
  }

  const oracleState = typeof oracle?.state === 'string' ? oracle.state : null;
  const oracleAlert = typeof oracle?.alert === 'boolean' ? oracle.alert : null;
  const oracleHealthy = typeof oracle?.healthy === 'boolean'
    ? oracle.healthy
    : oracleState === 'healthy'
      ? true
      : (oracleState && !['dormant', 'awaiting_pool', 'warming', 'seeding'].includes(oracleState) ? false : null);
  const rawOraclePrice = oracle?.omrPerEthWei ?? oracle?.priceAverage;
  const oracleRateWei = rawOraclePrice != null && /^\d+$/.test(String(rawOraclePrice)) && BigInt(String(rawOraclePrice)) > 0n
    ? String(rawOraclePrice)
    : null;

  const warnings: string[] = [];
  if (!configured) {
    warnings.push('Production chain deployment is dormant; wallet transactions remain disabled until verified deployment and launch approval.');
  } else {
    warnings.push('Contract runtime and ownership verification checks remain pending launch approval.');
  }

  return {
    configured,
    network: {
      name: configured ? 'Robinhood Chain' : null,
      chainId: configured ? chainCfg!.chainId : null,
      explorerBaseUrl: null,
    },
    status: {
      ready: false,
      phase: configured ? 'verification_pending' : 'dormant',
      reason: configured ? 'verification_pending' : 'chain_unconfigured',
    },
    snapshot: {
      observedAt,
      blockNumber: null,
      confirmations: null,
      stale: false,
    },
    reserve,
    market: {
      health: null,
      oracle: {
        omrPerEthWei: oracleRateWei,
        healthy: oracleHealthy,
        state: oracleState,
        alert: oracleAlert,
      },
    },
    contracts,
    feeRouting: {
      version: 'market-v2-fixed-400bps',
      routes: FIXED_FEE_ROUTES,
    },
    actions: [],
    activity: [],
    evidence: {
      source: 'omerta-backend',
      releasePhase: configured ? 'verification_pending' : 'dormant',
      poolIdentity: null,
      observedAt,
      warnings,
    },
  };
}

export function register(app: DomainValue, { pool }: { pool: DbPool }) {
  app.get('/v1/defi', async (_req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    return buildDefiSnapshot(pool);
  });
}
