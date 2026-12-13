import type { DbPool, DomainValue } from './types.ts';
import { createHash } from 'node:crypto';
import { parseUnits } from 'viem';
import { BAND, DESK_BUYBACK, dayOf } from './rules.ts';
import { bandAnchor } from './desk.ts';
import { bondQuoteBudgetUsage } from './bonds.ts';
import { liquidityKeeperConfig } from './liquiditykeeper.ts';
import { setLiquidityObservation } from './liquiditystate.ts';
import { GameError } from './game.ts';

const OBSERVATION_TTL_MS = 90_000;
const stable = (x: DomainValue): DomainValue => Array.isArray(x) ? x.map(stable) : x && typeof x === 'object'
  ? Object.fromEntries(Object.keys(x).sort().map((k: string) => [k, stable(x[k])])) : x;
const manifestHash = (m: DomainValue) => createHash('sha256').update(JSON.stringify(stable(m))).digest('hex');

function fixedDecimal(value: DomainValue, maxDecimals = 6): string {
  if (typeof value === 'string') {
    const t = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      const dot = t.indexOf('.');
      return dot === -1 ? t : t.slice(0, dot + maxDecimals + 1);
    }
  }
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) return '0';
  const s = n.toFixed(maxDecimals);
  return s.includes('.') ? s.replace(/\.?0+$/, '') || '0' : s;
}
const phases = ['prepare', 'auction', 'migration', 'failed', 'oracle_warmup', 'live'];
const dailyPolicy = (manifest: DomainValue) => manifest.bondDailyIssuance ?? 'capped';
const dailyCapMatches = (policy: DomainValue, cap: DomainValue) => {
  try { return policy === 'unlimited' ? BigInt(cap) === 0n : policy === 'capped' && BigInt(cap) > 0n; }
  catch { return false; }
};

// Expand JS scientific notation (e.g. "5e-7" at 2M OMR/ETH) to plain fixed decimal without
// introducing IEEE-754 .toFixed(18) rounding noise (e.g. Number(0.1).toFixed(18) === "0.100000000000000006").
function decimalString18(n: number) {
  const s = String(n);
  let plain = s;
  if (/[eE]/.test(s)) {
    const [mantissa, expStr] = s.toLowerCase().split('e');
    const exp = Number(expStr);
    const neg = mantissa.startsWith('-');
    const [wholeRaw, fracRaw = ''] = (neg ? mantissa.slice(1) : mantissa).split('.');
    const all = wholeRaw + fracRaw;
    const point = wholeRaw.length + exp;
    if (point <= 0) plain = `${neg ? '-' : ''}0.${'0'.repeat(-point)}${all}`;
    else if (point >= all.length) plain = `${neg ? '-' : ''}${all}${'0'.repeat(point - all.length)}`;
    else plain = `${neg ? '-' : ''}${all.slice(0, point)}.${all.slice(point)}`;
  }
  const dot = plain.indexOf('.');
  return dot === -1 ? plain : plain.slice(0, dot + 19);
}

// Called only with the freshly verified chain snapshot from readLiquiditySnapshot, before planning.
// The database heartbeat lets separate web and worker processes enforce the same launch state.
export async function buildLiquidityPlanningContext(pool: DomainValue, manifest: DomainValue, snapshot: DomainValue, { persist = true }: DomainValue = {}) {
  const context: DomainValue = { desk: {} };
  const oracleOkay = !!snapshot.oracle;
  const phase = snapshot.genesisPhase == null
    ? snapshot.health && oracleOkay ? 'live' : 'oracle_warmup'
    : phases[Number(snapshot.genesisPhase)] || 'failed';
  const ready = phase === 'live' && snapshot.health && oracleOkay;
  const bondReady = !!ready && snapshot.bond?.ready === true
    && dailyCapMatches(dailyPolicy(manifest), snapshot.bond.dailyCapOmrWei);
  const dailyCapWei = bondReady ? String(snapshot.bond.dailyCapOmrWei) : '0';
  const observation = { phase: ready ? 'live' : phase === 'live' ? 'oracle_warmup' : phase,
    observedAt: snapshot.readAt, expiresAt: snapshot.readAt + OBSERVATION_TTL_MS };
  if (pool) {
    if (persist) {
      const update = await pool.query('INSERT INTO liquidity_market_status (chain_id,manifest_hash,phase,ready,block_number,block_hash,observed_at,expires_at,bond_ready,bond_daily_cap_wei) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (chain_id,manifest_hash) DO UPDATE SET phase=EXCLUDED.phase,ready=EXCLUDED.ready,block_number=EXCLUDED.block_number,block_hash=EXCLUDED.block_hash,observed_at=EXCLUDED.observed_at,expires_at=EXCLUDED.expires_at,bond_ready=EXCLUDED.bond_ready,bond_daily_cap_wei=EXCLUDED.bond_daily_cap_wei WHERE liquidity_market_status.observed_at <= EXCLUDED.observed_at',
        [manifest.chainId, manifestHash(manifest), observation.phase, !!ready, snapshot.blockNumber, snapshot.blockHash,
          new Date(observation.observedAt), new Date(observation.expiresAt), bondReady, dailyCapWei]);
      if (update.rowCount > 0) setLiquidityObservation(observation);
    }
    if (ready) {
      const band: DomainValue = await bandAnchor(pool, snapshot.readAt);
      if (!band.stale && band.anchor > 0 && band.ageMs >= 0) {
        // Format fixed-decimal (never scientific notation like "5e-7" for 10 ETH / 20M OMR)
        // without float .toFixed(18) noise, falling back to BigInt reciprocal when anchor < 1e-18.
        let anchorWei = parseUnits(decimalString18(Number(band.anchor)), 18);
        if (anchorWei === 0n && Number(band.omrPerEth) > 0) {
          const omrPerEthWei = parseUnits(decimalString18(Number(band.omrPerEth)), 18);
          if (omrPerEthWei > 0n) anchorWei = 10n ** 36n / omrPerEthWei;
        }
        const ceilingWei = anchorWei * BigInt(BAND.LOWER_BPS) / 10000n;
        const floorWei = anchorWei * BigInt(DESK_BUYBACK.PRICE_FLOOR_BPS) / 10000n;
        const oraclePrice = BigInt(snapshot.oracle.omrPerEth);
        for (const job of manifest.jobs.filter((j: DomainValue) => j.kind === 'buyback' && j.stream === 1)) {
          const amount = BigInt(snapshot.jobs[job.id]?.amount || 0);
          // Price ceiling uses conservative ceiling division: a fill cannot use slippage to
          // cross above the Desk's existing lower-band buy threshold.
          const minOut = ceilingWei > 0n ? (amount * 10n ** 18n + ceilingWei - 1n) / ceilingWei : 0n;
          context.desk[job.id] = { buyAllowed: 10n ** 36n <= ceilingWei * oraclePrice
              && 10n ** 36n >= floorWei * oraclePrice && minOut > 0n,
            anchorEthPerOmr: band.anchor, minOutWei: minOut.toString() };
        }
      }
    }
  }
  return context;
}

export async function refreshLiquidityObservation(pool: DbPool, { config, now = Date.now() }: DomainValue = {}) {
  config ||= liquidityKeeperConfig();
  if (!config.enabled) return { enabled: false, ready: true };
  const dailyIssuancePolicy = dailyPolicy(config.manifest);
  const row = (await pool.query('SELECT phase,ready,observed_at,expires_at,bond_ready,bond_daily_cap_wei FROM liquidity_market_status WHERE chain_id=$1 AND manifest_hash=$2',
    [config.manifest.chainId, manifestHash(config.manifest)])).rows[0];
  const observedAt = new Date(row?.observed_at || 0).getTime(), expiresAt = new Date(row?.expires_at || 0).getTime();
  if (!row || observedAt > now || expiresAt <= now) {
    setLiquidityObservation(null);
    return { enabled: true, ready: false, bondReady: false, dailyIssuancePolicy,
      phase: 'oracle_warmup', reason: 'liquidity_observation_stale' };
  }
  setLiquidityObservation({ phase: row.phase, observedAt, expiresAt });
  return { enabled: true, ready: row.ready === true && row.phase === 'live', phase: row.phase,
    bondAddress: config.manifest.contracts?.bond?.address, chainId: config.manifest.chainId,
    dailyIssuancePolicy,
    bondReady: row.ready === true && row.phase === 'live' && row.bond_ready === true
      && dailyCapMatches(dailyIssuancePolicy, row.bond_daily_cap_wei),
    bondDailyCapWei: String(row.bond_daily_cap_wei || '0') };
}

export async function assertLiquidityMarketReady(pool: DbPool) {
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED !== 'on') return;
  const state = await refreshLiquidityObservation(pool);
  if (!state.ready) throw new GameError('liquidity_unavailable', 'New market commitments are paused until liquidity and its oracle are healthy.');
}

export async function assertLiquidityBondReady(pool: DomainValue) {
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED !== 'on') return;
  const state = await refreshLiquidityObservation(pool);
  if (!state.bondReady) throw new GameError('liquidity_unavailable', 'New bonds are paused until liquidity, the oracle, and bond issuance are ready.');
  return state;
}

// Create one daily policy row; never replace a manual stop or raise an existing day's authority.
// All numbers are explicit owner-approved limits, and the existing lifetime tranche still binds.
export async function ensureDailyBondOffering(pool: DbPool, { dailyOmr, now = Date.now(), config }: DomainValue = {}) {
  const state: DomainValue = await refreshLiquidityObservation(pool, { config, now });
  if (!state.enabled || !state.bondReady) return { created: false, reason: 'liquidity_unavailable' };
  if (state.dailyIssuancePolicy === 'unlimited') return { created: false, reason: 'daily_limit_removed' };
  const limit = Number(dailyOmr ?? process.env.BOND_AUTOMATION_DAILY_OMR);
  if (!Number.isSafeInteger(limit) || limit <= 0) return { created: false, reason: 'daily_policy_unset' };
  const contractCap = BigInt(state.bondDailyCapWei) / 10n ** 18n;
  const cappedLimit = Number(contractCap < BigInt(limit) ? contractCap : BigInt(limit));
  if (!cappedLimit) return { created: false, reason: 'contract_daily_capacity_unavailable' };
  const q = await pool.connect();
  try {
    await q.query('BEGIN');
    const reserve = (await q.query('SELECT capacity_omr,committed_omr FROM bond_reserve WHERE id=1 FOR UPDATE')).rows[0];
    const day = dayOf(now);
    const existing = (await q.query('SELECT offered_omr FROM bond_offerings WHERE day=$1', [day])).rows[0];
    if (existing) { await q.query('COMMIT'); return { created: false, reason: 'already_defined', offeredOmr: Number(existing.offered_omr) }; }
    const budget = await bondQuoteBudgetUsage(q);
    const remainingMicros = parseUnits(fixedDecimal(reserve?.capacity_omr ?? 0, 6), 6)
      - parseUnits(fixedDecimal(reserve?.committed_omr ?? 0, 6), 6)
      - budget.outstanding
      - budget.settledAdjustment;
    const remaining = remainingMicros > 0n ? remainingMicros / 1_000_000n : 0n;
    const amount = remaining <= 0n ? 0 : Number(remaining < BigInt(cappedLimit) ? remaining : BigInt(cappedLimit));
    if (!amount) { await q.query('COMMIT'); return { created: false, reason: 'lifetime_capacity_exhausted' }; }
    const ins = await q.query(
      'INSERT INTO bond_offerings (day,offered_omr) VALUES ($1,$2) ON CONFLICT (day) DO NOTHING RETURNING offered_omr',
      [day, amount],
    );
    if (ins.rowCount === 0 || (ins.rowCount == null && !ins.rows?.length)) {
      const winner = (await q.query('SELECT offered_omr FROM bond_offerings WHERE day=$1', [day])).rows[0];
      await q.query('COMMIT');
      return { created: false, reason: 'already_defined', offeredOmr: Number(winner?.offered_omr || 0) };
    }
    await q.query('COMMIT');
    return { created: true, day, offeredOmr: amount };
  } catch (e: DomainValue) { await q.query('ROLLBACK').catch(() => {}); throw e; } finally { q.release(); }
}
