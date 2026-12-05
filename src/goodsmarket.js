import { GameError } from './game.js';
import { DISTRICTS, GOODS, priceBlock } from './rules.js';

export const GOODS_MARKET = {
  STOCK_PER_BLOCK: 250,
  DEMAND_PER_BLOCK: 250,
  BLOCK_MS: 4 * 3600 * 1000,
  // One fresh-street trunk is a daily-contract "lot". Smaller requests accrue fractional progress,
  // making daily progress depend on total freight moved rather than how a player partitions calls.
  DAILY_LOT_UNITS: 10,
  REGEN_PER_HOUR: 60,
  SLIPPAGE_BPS_PER_100: 500,
};

export function decayedGoodsCount(raw, updatedAt, nowMs = Date.now()) {
  const count = Number(raw || 0);
  if (count <= 0 || !updatedAt) return Math.max(0, count);
  const elapsedMs = Math.max(0, nowMs - new Date(updatedAt).getTime());
  const recovered = Math.floor((elapsedMs / 3600000) * GOODS_MARKET.REGEN_PER_HOUR);
  return Math.max(0, count - recovered);
}

const remaining = (row, nowMs = Date.now()) => ({
  stock: Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - decayedGoodsCount(row?.bought, row?.updated_at, nowMs)),
  buying: Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - decayedGoodsCount(row?.sold, row?.updated_at, nowMs)),
});

// Reads never materialize or refresh buckets. Each shop has independent supply and demand;
// selling goods back does not refill its supply, and buying goods does not refill demand.
// Intra-block trickle regeneration smoothly restores capacity over elapsed wall-clock time.
export async function goodsLiquidityBoard(client, block = priceBlock()) {
  const nowMs = Date.now();
  const rows = (await client.query(
    'SELECT good_id, district, bought, sold, updated_at FROM goods_market_liquidity WHERE price_block=$1',
    [block],
  )).rows;
  const buckets = new Map(rows.map((row) => [`${row.district}:${row.good_id}`, row]));
  return {
    stockPerBlock: GOODS_MARKET.STOCK_PER_BLOCK,
    demandPerBlock: GOODS_MARKET.DEMAND_PER_BLOCK,
    dailyLotUnits: GOODS_MARKET.DAILY_LOT_UNITS,
    regenPerHour: GOODS_MARKET.REGEN_PER_HOUR,
    slippageBpsPer100: GOODS_MARKET.SLIPPAGE_BPS_PER_100,
    refreshAt: new Date((block + 1) * GOODS_MARKET.BLOCK_MS).toISOString(),
    districts: Object.fromEntries(DISTRICTS.map((district) => [district.id,
      Object.fromEntries(GOODS.map((good) => [good.id, remaining(buckets.get(`${district.id}:${good.id}`), nowMs)])),
    ])),
  };
}

// Call within the cash/cargo settlement transaction. PostgreSQL rechecks each guarded UPDATE
// after a concurrent owner of the row commits, so all characters share one bounded budget.
export async function consumeGoodsLiquidity(client, good, district, side, qty, block = priceBlock()) {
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
  const limit = side === 'buy' ? GOODS_MARKET.STOCK_PER_BLOCK : GOODS_MARKET.DEMAND_PER_BLOCK;
  const key = [good, district, block];
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  // Ignore DO NOTHING's rowCount: pg-mem reports it inconsistently for existing rows.
  await client.query(
    `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, updated_at)
       VALUES ($1,$2,$3,0,0,$4) ON CONFLICT (good_id, district) DO NOTHING`,
    [...key, nowDate],
  );
  // Materialization can wait behind another transaction across a price-block boundary.
  assertCurrentBlock();
  // A delayed request from an older block cannot reset a newer block's counters.
  await client.query(
    `UPDATE goods_market_liquidity SET price_block=$3, bought=0, sold=0, updated_at=$4
       WHERE good_id=$1 AND district=$2 AND price_block<$3`,
    [...key, nowDate],
  );
  assertCurrentBlock();
  const prior = (await client.query(
    'SELECT price_block, bought, sold, updated_at FROM goods_market_liquidity WHERE good_id=$1 AND district=$2',
    [good, district],
  )).rows[0];
  if (prior && Number(prior.price_block) === block && prior.updated_at) {
    const decBought = decayedGoodsCount(prior.bought, prior.updated_at, nowMs);
    const decSold = decayedGoodsCount(prior.sold, prior.updated_at, nowMs);
    if (decBought < Number(prior.bought) || decSold < Number(prior.sold)) {
      await client.query(
        `UPDATE goods_market_liquidity SET bought=$3, sold=$4, updated_at=$5
           WHERE good_id=$1 AND district=$2 AND price_block=$6 AND updated_at=$7`,
        [good, district, decBought, decSold, nowDate, block, prior.updated_at],
      );
    }
  }
  assertCurrentBlock();
  const taken = qty <= limit ? (side === 'buy' ? await client.query(
    `UPDATE goods_market_liquidity SET bought=bought+$4, updated_at=$6
       WHERE good_id=$1 AND district=$2 AND price_block=$3 AND bought+$4<=$5
       RETURNING price_block, bought, sold, updated_at`,
    [...key, qty, limit, nowDate],
  ) : await client.query(
    `UPDATE goods_market_liquidity SET sold=sold+$4, updated_at=$6
       WHERE good_id=$1 AND district=$2 AND price_block=$3 AND sold+$4<=$5
       RETURNING price_block, bought, sold, updated_at`,
    [...key, qty, limit, nowDate],
  )).rows[0] : null;
  // A guarded update can also wait on an existing shop row; its caller rolls back an expired quote.
  assertCurrentBlock();
  if (taken) return { ...remaining(taken, nowMs), priceBlock: Number(taken.price_block) };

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
  throw new GameError(side === 'buy' ? 'goods_stock' : 'goods_demand',
    side === 'buy'
      ? `This shop has ${available} units left to sell before goods prices refresh.`
      : `This shop is buying ${available} more units before goods prices refresh.`,
    { available, requested: qty, cooldownSeconds });
}
