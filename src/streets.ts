import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE BLOCK — one read for the streets screen, the one players spend the most time on.
import { runBoards } from './aggregate.ts';
import * as W from './growth.ts';
import * as RG from './regimen.ts';
import * as Hustle from './hustle.ts';
import * as Corner from './corner.ts';
import * as Soldiers from './soldiers.ts';
import * as Clues from './clues.ts';
import { priceBlock, DISTRICTS, GOODS, DRUGS, goodPriceOf, demandOf, makingsPriceOf } from './rules.ts';
import { GOODS_MARKET, goodsLiquidityBoard } from './goodsmarket.ts';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.ts';

export const marketPrices = async (client: Queryable, block = priceBlock()) => {
  const liquidity = await goodsLiquidityBoard(client, block);
  return {
    block,
    liquidity,
    goods: Object.fromEntries(DISTRICTS.map((d: DomainValue) =>
      [d.id, Object.fromEntries(GOODS.map((g: DomainValue) => [g.id, goodPriceOf(g.id, d.id, block)]))])),
    goodsBuy: Object.fromEntries(DISTRICTS.map((d: DomainValue) =>
      [d.id, Object.fromEntries(GOODS.map((g: DomainValue) => {
        const depletedUnits = Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - Number(liquidity.districts[d.id]?.[g.id]?.stock ?? GOODS_MARKET.STOCK_PER_BLOCK));
        return [g.id, goodsBuyQuote(g.id, d.id, 1, {}, block, { depletedUnits }).unit];
      }))])),
    goodsSell: Object.fromEntries(DISTRICTS.map((d: DomainValue) =>
      [d.id, Object.fromEntries(GOODS.map((g: DomainValue) => {
        const depletedUnits = Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - Number(liquidity.districts[d.id]?.[g.id]?.buying ?? GOODS_MARKET.DEMAND_PER_BLOCK));
        return [g.id, goodsSellQuote(g.id, d.id, 1, {}, {}, block, { depletedUnits }).unit];
      }))])),
    demand: Object.fromEntries(DISTRICTS.map((d: DomainValue) =>
      [d.id, Object.fromEntries(DRUGS.map((dr: DomainValue) => [dr.id, Math.round(demandOf(dr.id, d.id, block) * 100) / 100]))])),
    makings: Object.fromEntries(DRUGS.map((dr: DomainValue) => [dr.id, makingsPriceOf(dr.id, block)])),
  };
};

export const STREETS_BOARDS = [
  ['prices',   '/v1/market/prices', (ch: CharacterRecord, client: PoolClientLike) => marketPrices(client)],
  ['daily',    '/v1/daily',         (ch: CharacterRecord, client: PoolClientLike) => W.getDaily(client, ch.id)],
  ['soldiers', '/v1/soldiers',      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Soldiers.soldierBoard(ch, client, h.acct)],
  ['regimen',  '/v1/regimen',       (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => RG.regimenBoard(ch, client, h)],
  ['hustle',   '/v1/hustle',        (ch: CharacterRecord, client: PoolClientLike) => Hustle.hustleBoard(ch, client)],
  ['corner',   '/v1/corner',        (ch: CharacterRecord, client: PoolClientLike) => Corner.cornerBoard(ch, client)],
  ['clues',    '/v1/clues',         (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.clueBoard(client, ch, h.acct)],
];

export const streetsBoard = (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue = {}) => runBoards(STREETS_BOARDS, ch, client, h, ctx);
