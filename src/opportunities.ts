import type { CharacterRecord, DbPool, DomainValue } from './types.ts';
// THE OPPORTUNITY BOARD — the agent-liquidity feature. One authenticated read that aggregates every open
import { GOODS, DISTRICTS, priceBlock, goodMinLevelOf } from './rules.ts';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.ts';
import { goodsLiquidityBoard } from './goodsmarket.ts';
import { listContracts, bodyguardBoard } from './social.ts';
import { loanBoard } from './loans.ts';
import { convoyBoard } from './convoy.ts';
import { marketBoard } from './market.ts';
import { exchangeBoard } from './exchange.ts';

function arbitrage(blk: DomainValue, liquidity: DomainValue, ch: DomainValue = {}, owned: DomainValue = {}, limit = 8) {
  const rows: DomainValue[] = [];
  for (const g of GOODS) {
    let lo: DomainValue = null, hi: DomainValue = null, cheapest: DomainValue = null;
    const held = Number(owned.cargo?.[g.id] || 0) > 0;
    for (const d of DISTRICTS) {
      const price = goodsBuyQuote(g.id, d.id, 1, owned, blk).unit;
      const sellPrice = goodsSellQuote(g.id, d.id, 1, owned, ch, blk).unit;
      const available = liquidity.districts[d.id][g.id];
      if (!cheapest || price < cheapest.price) cheapest = { district: d.id, price, stock: available.stock };
      if (available.stock > 0 && (!lo || price < lo.price)) lo = { district: d.id, price, stock: available.stock };
      if (available.buying > 0 && (!hi || sellPrice > hi.price)) hi = { district: d.id, price: sellPrice, buying: available.buying };
    }
    if (!lo && held) lo = cheapest;
    if (!lo || !hi) continue;
    const spread = hi.price - lo.price;
    rows.push({ good: g.id, name: g.name, minLevel: goodMinLevelOf(g.id), priceBlock: blk, buyIn: lo.district, buyPrice: lo.price,
      sellIn: hi.district, sellPrice: hi.price, stock: lo.stock, buying: hi.buying,
      refreshAt: liquidity.refreshAt, spread, spreadPct: Math.round((spread / lo.price) * 1000) / 10 });
  }
  const ranked = rows.sort((a: DomainValue, b: DomainValue) => b.spread - a.spread);
  const selected = ranked.filter((row: DomainValue) => row.stock > 0).slice(0, limit);
  for (const row of ranked) {
    if (Number(owned.cargo?.[row.good] || 0) > 0 && !selected.some((edge: DomainValue) => edge.good === row.good))
      selected.push(row);
  }
  return selected;
}

export async function opportunityBoard(pool: DomainValue, ch: DomainValue, owned: DomainValue = {}, opts: DomainValue = {}) {
  const publicView = !!opts.publicView;
  const blk = priceBlock();
  const goodsLiquidity = await goodsLiquidityBoard(pool, blk);
  const window = await exchangeBoard(pool, null);
  const opportunities: DomainValue[] = [];

  const contracts = await listContracts(pool);
  for (const c of contracts) {
    if (c.directedTo) continue;
    if (ch && c.target.id === ch.id) continue; // can't collect a contract on your own head
    opportunities.push({
      type: 'contract', reward: c.pot, risk: c.kind === 'kill' ? 'high' : 'medium',
      action: c.kind,
      targetId: publicView ? null : c.target.id,
      target: publicView ? 'marked target' : c.target.name,
      endpoint: publicView
        ? (c.kind === 'kill' ? 'POST /v1/streets/:targetId/fire (authenticate to inspect mark)' : 'POST /v1/streets/:targetId/jump')
        : (c.kind === 'kill' ? `POST /v1/streets/${c.target.id}/fire (search first: /search)` : `POST /v1/streets/${c.target.id}/jump`),
      note: `${c.kind} contract${publicView ? '' : ` on ${c.target.name}`}: pot $${c.pot}${c.family ? ' (family)' : ''}`,
      expiresInSeconds: c.expiresInSeconds,
    });
  }

  const cb = await convoyBoard(pool, ch?.id || '');
  for (const v of (cb.inTransit || [])) {
    if (v.ambushesLeft <= 0) continue;
    opportunities.push({
      type: 'convoy', reward: null, band: v.band, risk: 'medium',
      action: 'ambush', convoyId: publicView ? null : v.id, from: v.from, to: v.to,
      endpoint: publicView ? 'POST /v1/convoy/:id/ambush' : `POST /v1/convoy/${v.id}/ambush`,
      note: `${publicView ? 'Active' : `${v.owner}'s`} convoy ${v.from}→${v.to}, cargo band ${v.band}, arrives in ${v.arrivesSeconds}s`,
      arrivesInSeconds: v.arrivesSeconds,
    });
  }

  const loans = ch ? await loanBoard(pool, ch) : { offers: [] };
  for (const o of (loans.offers || [])) {
    if (o.mine) continue;
    opportunities.push({
      type: 'loan', reward: null, risk: 'low',
      action: 'borrow', loanId: o.id, principal: o.principal, rate: o.rate, owed: o.owed, hours: o.hours,
      endpoint: `POST /v1/loans/${o.id}/take`,
      note: `borrow $${o.principal} @ ${Math.round(o.rate * 100)}% for ${o.hours}h (owe $${o.owed})${o.secured ? ' — secured' : ''}`,
    });
  }

  // 4. MARKET — WTB buy orders you could FILL from your trunk (instant cash), + live car auctions + fixed-price good lots.
  const market = await marketBoard(pool);
  for (const l of (market.listings || [])) {
    if (l.kind === 'order') {
      opportunities.push({
        type: 'order', reward: l.wanted * l.unitPrice, risk: 'none',
        action: 'fill', listingId: l.id, posterId: publicView ? null : l.sellerId, good: l.good,
        wanted: l.wanted, unitPrice: l.unitPrice, district: l.district, expiresAt: l.expiresAt, depotId: l.depotId,
        endpoint: `POST /v1/market/${l.id}/fill`,
        note: `WTB ${l.wanted}× ${l.good} @ $${l.unitPrice} at ${l.district} (fill from trunk)`,
      });
    } else if (l.kind === 'car') {
      const nextBid = l.bid ? Math.ceil(l.bid * 1.05) : l.price;
      opportunities.push({
        type: 'car_auction', reward: null, risk: 'none',
        action: 'bid', listingId: publicView ? null : l.id,
        carName: l.car?.name || l.carId || 'car',
        minBid: nextBid, buyNow: l.buyNow || null, expiresAt: l.expiresAt,
        endpoint: publicView ? 'POST /v1/market/:id/bid' : `POST /v1/market/${l.id}/bid`,
        note: `Car auction: ${l.car?.name || 'vehicle'} — next bid $${nextBid}${l.buyNow ? ` (buy-now $${l.buyNow})` : ''}`,
      });
    } else if (l.kind === 'good') {
      opportunities.push({
        type: 'good_lot', reward: null, risk: 'none',
        action: 'buy', listingId: publicView ? null : l.id,
        good: l.good, qty: l.qty, unitPrice: l.price, district: l.district, expiresAt: l.expiresAt,
        endpoint: publicView ? 'POST /v1/market/:id/buy' : `POST /v1/market/${l.id}/buy`,
        note: `For sale: ${l.qty}× ${l.good} @ $${l.price}/u at ${l.district}`,
      });
    }
  }

  // 4a. BODYGUARDS — listed player/NPC protection contracts open for hire (`GET /v1/bodyguards`).
  const bgBoard = await bodyguardBoard(pool, ch?.id || null);
  for (const g of (bgBoard.guards || [])) {
    if (g.mine) continue;
    opportunities.push({
      type: 'bodyguard', reward: null, risk: 'none',
      action: 'hire', guardId: publicView ? null : g.id,
      guard: publicView ? 'listed bodyguard' : g.name,
      price: g.price, hitsAbsorbed: g.hitsAbsorbed, counterDamage: g.counterDamage,
      endpoint: publicView ? 'POST /v1/bodyguard/hire/:guardId' : `POST /v1/bodyguard/hire/${g.id}`,
      note: `Bodyguard hire${publicView ? '' : ` (${g.name}, L${g.level})`}: $${g.price} (${g.hitsAbsorbed} hit${g.hitsAbsorbed > 1 ? 's' : ''}${g.counterDamage ? `, ${g.counterDamage} counter-dmg` : ''})`,
    });
  }

  // 4b. RETAINERS — escrowed Syndicate Retainer duties open to autonomous agents (`agent_flag = true`).
  const retainerRows = (await pool.query(
    `SELECT id, employer_name, duty, district, reward
       FROM agent_retainers
      WHERE status = 'open'
      ORDER BY reward DESC, created_at DESC
      LIMIT 25`,
  )).rows;
  for (const r of retainerRows) {
    opportunities.push({
      type: 'retainer', reward: Number(r.reward), risk: 'none',
      action: 'fulfill',
      retainerId: publicView ? null : r.id,
      employer: publicView ? null : (r.employer_name || 'Syndicate boss'),
      duty: r.duty,
      district: r.district,
      endpoint: publicView ? 'POST /v1/syndicate/retainers/:id/fulfill' : `POST /v1/syndicate/retainers/${r.id}/fulfill`,
      note: `${r.duty} retainer in ${r.district}: pays $${Number(r.reward)}`,
    });
  }

  opportunities.sort((a: DomainValue, b: DomainValue) => (b.reward || 0) - (a.reward || 0));

  const niches = {
    arbitrage: arbitrage(blk, goodsLiquidity, ch || {}, owned),
    redemption: {
      note: 'The window runs ONE WAY: burn $OMR for cash at a published rate (POST /v1/window/redeem), '
        + 'out of a till the street take funds. Cash cannot be turned into $OMR at all — no swap, '
        + 'no laundering. A short till refuses and burns nothing. GET /v1/window for the rate and headroom.',
      rate: window.rate, poolCash: window.pool, poolOmr: window.poolOmr, open: window.open,
    },
    loanSharking: { note: 'Offer credit with POST /v1/loans (rate ≤ 0.5, term 1–72h); price default risk; trade the paper.',
      openOffers: (loans.offers || []).length },
    convoyRunning: { note: 'Run bulk freight for profit: POST /v1/convoy, /load, /depart {guards}. Bigger than a trunk, on a real clock.' },
    passiveIncome: { note: 'Buy-once drip: rackets, businesses (/v1/business), territory (gang). Collect on your own clock — never leave income on the table.' },
  };

  const topArb = niches.arbitrage.find((edge: DomainValue) => edge.stock > 0 && edge.buying > 0);
  const topDiscrete = opportunities.find((o: DomainValue) => (o.reward || 0) > 0) || null;
  let best: DomainValue = null;
  if (topDiscrete) {
    best = { kind: topDiscrete.type, reward: topDiscrete.reward, risk: topDiscrete.risk,
      endpoint: topDiscrete.endpoint, why: topDiscrete.note };
  } else if (topArb && topArb.spread > 0) {
    best = { kind: 'arbitrage', reward: null, risk: 'low',
      endpoint: `buy ${topArb.good} at ${topArb.buyIn} ($${topArb.buyPrice}/u), sell at ${topArb.sellIn} ($${topArb.sellPrice}/u)`,
      why: `widest trade-goods spread today: ${topArb.spreadPct}% on ${topArb.name}` };
  }

  const rewardOnBoard = opportunities.reduce((a: DomainValue, o: DomainValue) => a + (o.reward || 0), 0);

  return {
    updatedBlock: blk,
    goodsLiquidity,
    best,
    summary: {
      openActions: opportunities.length,
      rewardOnBoard,
      bestArbitragePct: topArb ? topArb.spreadPct : 0,
      windowRate: window.rate, windowOpen: window.open,
    },
    counts: { contracts: opportunities.filter((o: DomainValue) => o.type === 'contract').length,
      convoys: opportunities.filter((o: DomainValue) => o.type === 'convoy').length,
      loans: opportunities.filter((o: DomainValue) => o.type === 'loan').length,
      orders: opportunities.filter((o: DomainValue) => o.type === 'order').length,
      carAuctions: opportunities.filter((o: DomainValue) => o.type === 'car_auction').length,
      goodLots: opportunities.filter((o: DomainValue) => o.type === 'good_lot').length,
      bodyguards: opportunities.filter((o: DomainValue) => o.type === 'bodyguard').length,
      retainers: opportunities.filter((o: DomainValue) => o.type === 'retainer').length },
    opportunities,
    niches,
    note: 'Aggregated open economic actions + standing skill-loops with EV/risk signals. `best` is the single recommended move. Read-only. See GET /agents and GET /arena.',
  };
}
