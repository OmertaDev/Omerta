import type { DomainValue } from './types.ts';
import { cityEventOf, goodPriceOf, pathFx, priceBlock, seasonIdxOf, seasonModOf } from './rules.ts';

export const GOODS_RESALE_BPS = 7000;
export const GOODS_SLIPPAGE_BPS_PER_100 = 500;

export function goodsDepthImpactBps(depletedUnits = 0) {
  return Math.min(2000, Math.floor((Math.max(0, Number(depletedUnits || 0)) * GOODS_SLIPPAGE_BPS_PER_100) / 100));
}

const cashTerms = (subtotal: DomainValue) => {
  const fee = Math.ceil(subtotal * 0.01);
  const tax = Math.ceil(subtotal * 0.01);
  return { fee, tax };
};

export function goodsBuyQuote(good: DomainValue, district: DomainValue, quantity: DomainValue, owned: DomainValue = {}, block = priceBlock(), terms: DomainValue = {}) {
  const controlled = [...(owned.held || []), ...(owned.deedPerk || [])].includes(district);
  const impactMult = terms.depletedUnits > 0 ? 1 + goodsDepthImpactBps(terms.depletedUnits) / 10000 : 1;
  const pulseBuyMult = terms.pulseBuyMult != null ? Math.max(0.95, Math.min(1.05, Number(terms.pulseBuyMult))) : 1;
  const unit = Math.round(goodPriceOf(good, district, block) * (controlled ? 0.95 : 1) * impactMult * pulseBuyMult);
  const subtotal = unit * quantity;
  const { fee, tax } = cashTerms(subtotal);
  return { unit, subtotal, fee, tax, total: subtotal + fee + tax };
}

const sellNetAt = (unit: DomainValue, quantity: DomainValue) => {
  const gross = unit * quantity;
  const { fee, tax } = cashTerms(gross);
  return { gross, fee, tax, net: gross - fee - tax };
};

export function goodsSellQuote(good: DomainValue, district: DomainValue, quantity: DomainValue, owned: DomainValue = {}, ch: DomainValue = {}, block = priceBlock(), terms: DomainValue = {}) {
  const controlled = [...(owned.held || []), ...(owned.deedPerk || [])].includes(district);
  const day = Math.floor(block / 6);
  const eventMult = terms.eventMult ?? (cityEventOf(day).tradeMult || 1);
  const pathMult = terms.pathMult ?? pathFx(ch, 'goodsSell');
  const seasonMult = terms.seasonMult ?? (seasonModOf(seasonIdxOf(day)).tradeSellMult || 1);
  const impactMult = terms.depletedUnits > 0 ? Math.max(0.8, 1 - goodsDepthImpactBps(terms.depletedUnits) / 10000) : 1;
  const blockadeSellMult = terms.blockadeSellMult != null ? Math.max(0.95, Math.min(1.05, Number(terms.blockadeSellMult))) : 1;
  const rawUnit = Math.round(goodPriceOf(good, district, block)
    * GOODS_RESALE_BPS / 10000
    * (controlled ? 1.05 : 1)
    * eventMult * pathMult * seasonMult * impactMult * blockadeSellMult);
  const minimumAskUnit = goodsBuyQuote(good, district, quantity, { held: [district] }, block, { pulseBuyMult: 0.97 }).unit;
  const unit = Math.min(rawUnit, Math.max(0, minimumAskUnit - 1));
  return { unit, ...sellNetAt(unit, quantity), basisBps: GOODS_RESALE_BPS, capped: unit < rawUnit };
}
