import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
import { GameError } from './game.ts';
import { DISTRICTS, GOODS, priceBlock } from './rules.ts';
import { GOODS_SLIPPAGE_BPS_PER_100 } from './goodsquote.ts';

export const GOODS_MARKET = {
  STOCK_PER_BLOCK: 250,
  DEMAND_PER_BLOCK: 250,
  HUMAN_RESERVE_UNITS: 40,
  BLOCK_MS: 4 * 3600 * 1000,
  DAILY_LOT_UNITS: 10,
  REGEN_PER_HOUR: 60,
};

const recoveredGoodsUnits = (elapsedMs: number) =>
  Math.floor((Math.max(0, elapsedMs) * GOODS_MARKET.REGEN_PER_HOUR) / 3600000);

export function decayedGoodsCount(raw: DomainValue, updatedAt: DomainValue, nowMs = Date.now()) {
  const count = Number(raw || 0);
  if (count <= 0 || !updatedAt) return Math.max(0, count);
  const priorMs = new Date(updatedAt).getTime();
  if (!Number.isFinite(priorMs)) return Math.max(0, count);
  const recovered = recoveredGoodsUnits(nowMs - priorMs);
  return Math.max(0, count - recovered);
}

export function nextGoodsRegenSeconds(row: DomainValue, side: 'buy' | 'sell', nowMs = Date.now()): number {
  const col = side === 'buy' ? 'bought' : 'sold';
  const decayed = decayedGoodsCount(row?.[col], row?.updated_at, nowMs);
  if (decayed <= 0 || !row?.updated_at) return 0;
  const priorMs = new Date(row.updated_at).getTime();
  if (!Number.isFinite(priorMs)) return 0;
  const unitMs = Math.max(1000, Math.round(3600000 / GOODS_MARKET.REGEN_PER_HOUR));
  const elapsed = Math.max(0, nowMs - priorMs);
  const remMs = unitMs - (elapsed % unitMs);
  return Math.max(1, Math.ceil(remMs / 1000));
}

const remaining = (row: DomainValue, nowMs = Date.now()) => ({
  stock: Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - decayedGoodsCount(row?.bought, row?.updated_at, nowMs)),
  buying: Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - decayedGoodsCount(row?.sold, row?.updated_at, nowMs)),
});

export async function goodsLiquidityBoard(client: Queryable, block = priceBlock()) {
  const nowMs = Date.now();
  const rows = (await client.query(
    'SELECT good_id, district, bought, sold, human_bought, human_sold, updated_at FROM goods_market_liquidity WHERE price_block=$1',
    [block],
  )).rows;
  const buckets = new Map(rows.map((row: DomainValue) => [`${row.district}:${row.good_id}`, row]));
  const districts = Object.fromEntries(DISTRICTS.map((district: DomainValue) => [district.id,
    Object.fromEntries(GOODS.map((good: DomainValue) => [good.id, remaining(buckets.get(`${district.id}:${good.id}`), nowMs)])),
  ]));
  const humanDepleted = Object.fromEntries(DISTRICTS.map((district: DomainValue) => [district.id,
    Object.fromEntries(GOODS.map((good: DomainValue) => {
      const row = buckets.get(`${district.id}:${good.id}`);
      const decBought = decayedGoodsCount(row?.bought, row?.updated_at, nowMs);
      const decSold = decayedGoodsCount(row?.sold, row?.updated_at, nowMs);
      return [good.id, {
        buy: Math.min(decBought, decayedGoodsCount(row?.human_bought, row?.updated_at, nowMs)),
        sell: Math.min(decSold, decayedGoodsCount(row?.human_sold, row?.updated_at, nowMs)),
      }];
    })),
  ]));
  const agentDistricts = Object.fromEntries(DISTRICTS.map((district: DomainValue) => [district.id,
    Object.fromEntries(GOODS.map((good: DomainValue) => {
      const row = buckets.get(`${district.id}:${good.id}`);
      const rem = districts[district.id][good.id];
      return [good.id, {
        agentBuyRemaining: Math.max(0, rem.stock - GOODS_MARKET.HUMAN_RESERVE_UNITS),
        agentSellRemaining: Math.max(0, rem.buying - GOODS_MARKET.HUMAN_RESERVE_UNITS),
        nextUnitRegenSeconds: {
          buy: nextGoodsRegenSeconds(row, 'buy', nowMs),
          sell: nextGoodsRegenSeconds(row, 'sell', nowMs),
        },
      }];
    })),
  ]));
  return {
    stockPerBlock: GOODS_MARKET.STOCK_PER_BLOCK,
    demandPerBlock: GOODS_MARKET.DEMAND_PER_BLOCK,
    humanReserveUnits: GOODS_MARKET.HUMAN_RESERVE_UNITS,
    slippageBpsPer100: GOODS_SLIPPAGE_BPS_PER_100,
    dailyLotUnits: GOODS_MARKET.DAILY_LOT_UNITS,
    regenPerHour: GOODS_MARKET.REGEN_PER_HOUR,
    refreshAt: new Date((block + 1) * GOODS_MARKET.BLOCK_MS).toISOString(),
    districts,
    humanDepleted,
    agentDistricts,
  };
}

export async function consumeGoodsLiquidity(client: PoolClientLike, good: DomainValue, district: DomainValue, side: DomainValue, qty: DomainValue, block = priceBlock(), opts: DomainValue = {}) {
  const column = side === 'buy' ? 'bought' : side === 'sell' ? 'sold' : null;
  if (!column) throw new GameError('bad_side', 'Choose buy or sell for goods trading.');
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new GameError('bad_qty', 'Choose a positive whole number of goods.');
  const assertCurrentBlock = () => {
    if (!Number.isSafeInteger(block) || block !== priceBlock()) {
      throw new GameError('price_changed', 'Goods prices refreshed. Fetch the market board and try again.',
        { available: 0, requested: qty, cooldownSeconds: 0 });
    }
  };
  assertCurrentBlock();
  const baseLimit = side === 'buy' ? GOODS_MARKET.STOCK_PER_BLOCK : GOODS_MARKET.DEMAND_PER_BLOCK;
  const limit = opts?.isAgent ? Math.max(0, baseLimit - GOODS_MARKET.HUMAN_RESERVE_UNITS) : baseLimit;
  const key = [good, district, block];
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  await client.query(
    `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, human_bought, human_sold, updated_at)
       VALUES ($1,$2,$3,0,0,0,0,$4) ON CONFLICT (good_id, district) DO NOTHING`,
    [...key, nowDate],
  );
  assertCurrentBlock();
  await client.query(
    `UPDATE goods_market_liquidity SET price_block=$3, bought=0, sold=0, human_bought=0, human_sold=0, updated_at=$4
       WHERE good_id=$1 AND district=$2 AND price_block<$3`,
    [...key, nowDate],
  );
  assertCurrentBlock();
  const prior = (await client.query(
    'SELECT price_block, bought, sold, human_bought, human_sold, updated_at FROM goods_market_liquidity WHERE good_id=$1 AND district=$2 FOR UPDATE',
    [good, district],
  )).rows[0];
  let decBought = Number(prior?.bought || 0);
  let decSold = Number(prior?.sold || 0);
  let decHumanBought = Number(prior?.human_bought || 0);
  let decHumanSold = Number(prior?.human_sold || 0);
  if (prior && Number(prior.price_block) === block && prior.updated_at) {
    decBought = decayedGoodsCount(prior.bought, prior.updated_at, nowMs);
    decSold = decayedGoodsCount(prior.sold, prior.updated_at, nowMs);
    decHumanBought = decayedGoodsCount(prior.human_bought, prior.updated_at, nowMs);
    decHumanSold = decayedGoodsCount(prior.human_sold, prior.updated_at, nowMs);
    if (decBought < Number(prior.bought) || decSold < Number(prior.sold)
        || decHumanBought < Number(prior.human_bought) || decHumanSold < Number(prior.human_sold)) {
      const priorMs = new Date(prior.updated_at).getTime();
      const recovered = recoveredGoodsUnits(nowMs - priorMs);
      const nextUpdatedAt = (decBought === 0 && decSold === 0 && decHumanBought === 0 && decHumanSold === 0)
        ? nowDate
        : new Date(priorMs + Math.floor((recovered * 3600000) / GOODS_MARKET.REGEN_PER_HOUR));
      await client.query(
        `UPDATE goods_market_liquidity SET bought=$3, sold=$4, human_bought=$5, human_sold=$6, updated_at=$7
           WHERE good_id=$1 AND district=$2 AND price_block=$8`,
        [good, district, decBought, decSold, decHumanBought, decHumanSold, nextUpdatedAt, block],
      );
    }
  }
  const depletedBefore = Math.max(0, side === 'buy' ? decBought : decSold);
  const humanDepletedBefore = Math.max(0, side === 'buy' ? decHumanBought : decHumanSold);
  // Humans pay depth slippage only against human volume (clamped <= total volume so convoy restocks never invert human advantage).
  const slippageDepletedBefore = opts?.isAgent ? depletedBefore : Math.min(depletedBefore, humanDepletedBefore);
  const humanDelta = opts?.isAgent ? 0 : qty;
  assertCurrentBlock();
  const taken = qty <= limit ? (side === 'buy' ? await client.query(
    `UPDATE goods_market_liquidity
        SET bought=bought+$4,
            human_bought=human_bought+$7,
            updated_at=CASE WHEN bought=0 AND sold=0 THEN $6 ELSE updated_at END
       WHERE good_id=$1 AND district=$2 AND price_block=$3 AND bought+$4<=$5
       RETURNING price_block, bought, sold, human_bought, human_sold, updated_at`,
    [...key, qty, limit, nowDate, humanDelta],
  ) : await client.query(
    `UPDATE goods_market_liquidity
        SET sold=sold+$4,
            human_sold=human_sold+$7,
            updated_at=CASE WHEN bought=0 AND sold=0 THEN $6 ELSE updated_at END
       WHERE good_id=$1 AND district=$2 AND price_block=$3 AND sold+$4<=$5
       RETURNING price_block, bought, sold, human_bought, human_sold, updated_at`,
    [...key, qty, limit, nowDate, humanDelta],
  )).rows[0] : null;
  assertCurrentBlock();
  if (taken) {
    const rem = remaining(taken, nowMs);
    return {
      ...rem,
      priceBlock: Number(taken.price_block),
      depletedBefore,
      depletedAfter: depletedBefore + qty,
      slippageDepletedBefore,
      agentBuyRemaining: Math.max(0, rem.stock - GOODS_MARKET.HUMAN_RESERVE_UNITS),
      agentSellRemaining: Math.max(0, rem.buying - GOODS_MARKET.HUMAN_RESERVE_UNITS),
      nextUnitRegenSeconds: nextGoodsRegenSeconds(taken, side as 'buy' | 'sell', nowMs),
    };
  }

  const row = (await client.query(
    'SELECT price_block, bought, sold, updated_at FROM goods_market_liquidity WHERE good_id=$1 AND district=$2',
    [good, district],
  )).rows[0];
  const available = Math.max(0, limit - decayedGoodsCount(row?.[column], row?.updated_at, nowMs));
  if (Number(row?.price_block) > block) {
    throw new GameError('price_changed', 'Goods prices refreshed. Fetch the market board and try again.',
      { available, requested: qty, cooldownSeconds: 0 });
  }
  const cooldownSeconds = Math.max(0, Math.ceil(((block + 1) * GOODS_MARKET.BLOCK_MS - Date.now()) / 1000));
  const nextUnitRegenSeconds = nextGoodsRegenSeconds(row, side as 'buy' | 'sell', nowMs);
  throw new GameError(side === 'buy' ? 'goods_stock' : 'goods_demand',
    side === 'buy'
      ? `This shop has ${available} units left to sell before goods prices refresh.`
      : `This shop is buying ${available} more units before goods prices refresh.`,
    {
      available,
      requested: qty,
      cooldownSeconds,
      nextUnitRegenSeconds,
      humanReserveUnits: GOODS_MARKET.HUMAN_RESERVE_UNITS,
    });
}

export async function replenishGoodsLiquidity(
  client: PoolClientLike,
  district: string,
  unitsPerGood: number,
  block = priceBlock(),
): Promise<{ district: string; goodsRestocked: number; totalUnitsRestocked: number }> {
  const dist = String(district || '').trim();
  const units = Math.max(0, Math.min(GOODS_MARKET.STOCK_PER_BLOCK, Math.floor(Number(unitsPerGood || 0))));
  if (!dist || units <= 0) return { district: dist, goodsRestocked: 0, totalUnitsRestocked: 0 };
  const rows = (await client.query<{ good_id: string; bought: string | number }>(
    `SELECT good_id, bought
       FROM goods_market_liquidity
      WHERE price_block=$1 AND district=$2 AND bought > 0
      ORDER BY bought DESC, good_id ASC
      FOR UPDATE`,
    [block, dist],
  )).rows;
  let goodsRestocked = 0;
  let totalUnitsRestocked = 0;
  for (const r of rows) {
    const before = Math.max(0, Number(r.bought || 0));
    const delta = Math.min(before, units);
    if (delta <= 0) continue;
    await client.query(
      `UPDATE goods_market_liquidity
          SET bought = GREATEST(0, bought - $4),
              human_bought = GREATEST(0, LEAST(human_bought, bought - $4))
        WHERE price_block=$1 AND district=$2 AND good_id=$3`,
      [block, dist, r.good_id, delta],
    );
    goodsRestocked++;
    totalUnitsRestocked += delta;
  }
  return { district: dist, goodsRestocked, totalUnitsRestocked };
}
