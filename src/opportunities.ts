import type { DomainValue } from './types.ts';
// THE OPPORTUNITY BOARD — the agent-liquidity feature. One authenticated read that aggregates every open
import { GOODS, DISTRICTS, priceBlock, goodMinLevelOf } from './rules.ts';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.ts';
import { goodsLiquidityBoard, GOODS_MARKET } from './goodsmarket.ts';
import { listContracts, bodyguardBoard } from './social.ts';
import { loanBoard } from './loans.ts';
import { convoyBoard } from './convoy.ts';
import { marketBoard } from './market.ts';
import { exchangeBoard } from './exchange.ts';

function arbitrage(blk: DomainValue, liquidity: DomainValue, ch: DomainValue = {}, owned: DomainValue = {}, limit = 8, isAgent = false) {
  const reserve = isAgent ? GOODS_MARKET.HUMAN_RESERVE_UNITS : 0;
  const rows: DomainValue[] = [];
  for (const g of GOODS) {
    let lo: DomainValue = null, hi: DomainValue = null, cheapest: DomainValue = null;
    const held = Number(owned.cargo?.[g.id] || 0) > 0;
    for (const d of DISTRICTS) {
      const available = liquidity.districts[d.id][g.id];
      const buyDepleted = Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - Number(available?.stock ?? GOODS_MARKET.STOCK_PER_BLOCK));
      const sellDepleted = Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - Number(available?.buying ?? GOODS_MARKET.DEMAND_PER_BLOCK));
      const price = goodsBuyQuote(g.id, d.id, 1, owned, blk, { depletedUnits: buyDepleted }).unit;
      const sellPrice = goodsSellQuote(g.id, d.id, 1, owned, ch, blk, { depletedUnits: sellDepleted }).unit;
      if (!cheapest || price < cheapest.price) cheapest = { district: d.id, price, stock: available.stock };
      if (available.stock > reserve && (!lo || price < lo.price)) lo = { district: d.id, price, stock: available.stock };
      if (available.buying > reserve && (!hi || sellPrice > hi.price)) hi = { district: d.id, price: sellPrice, buying: available.buying };
    }
    if (!lo && held) lo = cheapest;
    if (!lo || !hi) continue;
    const spread = hi.price - lo.price;
    rows.push({ good: g.id, name: g.name, minLevel: goodMinLevelOf(g.id), priceBlock: blk, buyIn: lo.district, buyPrice: lo.price,
      sellIn: hi.district, sellPrice: hi.price, stock: lo.stock, buying: hi.buying,
      refreshAt: liquidity.refreshAt, spread, spreadPct: Math.round((spread / lo.price) * 1000) / 10 });
  }
  const ranked = rows.sort((a: DomainValue, b: DomainValue) => b.spread - a.spread);
  const selected = ranked.filter((row: DomainValue) => row.stock > reserve && row.buying > reserve).slice(0, limit);
  for (const row of ranked) {
    if (Number(owned.cargo?.[row.good] || 0) > 0 && !selected.some((edge: DomainValue) => edge.good === row.good))
      selected.push(row);
  }
  return selected;
}

export async function opportunityBoard(pool: DomainValue, ch: DomainValue, owned: DomainValue = {}, opts: DomainValue = {}) {
  const publicView = !!opts.publicView;
  let isAgent = Boolean(opts?.isAgent);
  if (!isAgent && !publicView && ch?.account_id) {
    isAgent = Boolean((await pool.query(
      'SELECT agent_flag FROM account_persistent WHERE account_id=$1',
      [ch.account_id],
    )).rows[0]?.agent_flag);
  }
  const arbReserve = isAgent ? GOODS_MARKET.HUMAN_RESERVE_UNITS : 0;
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
    if (v.ambushesLeft <= 0 || v.arrivesSeconds <= 0) continue;
    if (ch && cb.mine && cb.mine.id === v.id) continue;
    opportunities.push({
      type: 'convoy', reward: null, band: v.band, risk: 'medium',
      action: 'ambush', convoyId: publicView ? null : v.id, from: v.from, to: v.to,
      endpoint: publicView ? 'POST /v1/convoy/:id/ambush' : `POST /v1/convoy/${v.id}/ambush`,
      note: `${publicView ? 'Active' : `${v.owner}'s`} convoy ${v.from}→${v.to}, cargo band ${v.band}, arrives in ${v.arrivesSeconds}s`,
      arrivesInSeconds: v.arrivesSeconds,
    });
  }

  const loans = ch ? await loanBoard(pool, ch) : { offers: [], requests: [] };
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
      if (ch && l.sellerId === ch.id) continue;
      opportunities.push({
        type: 'order', reward: l.wanted * l.unitPrice, risk: 'none',
        action: 'fill', listingId: l.id, posterId: publicView ? null : l.sellerId, good: l.good,
        wanted: l.wanted, unitPrice: l.unitPrice, district: l.district, expiresAt: l.expiresAt, depotId: l.depotId,
        endpoint: `POST /v1/market/${l.id}/fill`,
        note: `WTB ${l.wanted}× ${l.good} @ $${l.unitPrice} at ${l.district} (fill from trunk)`,
      });
    } else if (l.kind === 'car') {
      const basePrice = Number(l.minBid ?? l.price ?? 0);
      const nextBid = l.bid ? Math.ceil(Number(l.bid) * 1.05) : basePrice;
      const carName = l.car?.name || l.car?.model || l.carId || 'car';
      opportunities.push({
        type: 'car_auction', reward: null, risk: 'none',
        action: 'bid', listingId: publicView ? null : l.id,
        carName,
        minBid: nextBid, buyNow: l.buyNow || null, expiresAt: l.expiresAt,
        endpoint: publicView ? 'POST /v1/market/:id/bid' : `POST /v1/market/${l.id}/bid`,
        note: `Car auction: ${l.car?.name || l.car?.model || 'vehicle'} — next bid $${nextBid}${l.buyNow ? ` (buy-now $${l.buyNow})` : ''}`,
      });
    } else if (l.kind === 'good') {
      const unitPrice = Number(l.unitPrice ?? l.price ?? 0);
      opportunities.push({
        type: 'good_lot', reward: null, risk: 'none',
        action: 'buy', listingId: publicView ? null : l.id,
        good: l.good, qty: l.qty, unitPrice, district: l.district, expiresAt: l.expiresAt,
        endpoint: publicView ? 'POST /v1/market/:id/buy' : `POST /v1/market/${l.id}/buy`,
        note: `For sale: ${l.qty}× ${l.good} @ $${unitPrice}/u at ${l.district}`,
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
  const retainerStaleCutoff = new Date(Date.now() - 30 * 60 * 1000);
  const retainerRows = (await pool.query(
    `SELECT r.id, r.employer_account, r.employer_name, r.duty, r.district, r.reward
       FROM agent_retainers r
      WHERE r.status = 'open'
        AND (r.target_agent_account IS NULL OR r.target_agent_account = $1 OR r.created_at <= $2)
      ORDER BY r.reward DESC, r.created_at DESC
      LIMIT 25`,
    [ch?.account_id || '', retainerStaleCutoff],
  )).rows;
  for (const r of retainerRows) {
    if (ch && r.employer_account === ch.account_id) continue;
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

  // 4c. B2B FRONT SUPPLY ORDERS — escrowed cash buy orders for trade goods or City 1.5 materials.
  const b2bRows = (await pool.query(
    `SELECT id, buyer_account, buyer_name, district, item_kind, qty, price
       FROM business_b2b_orders
      WHERE status = 'open'
      ORDER BY price DESC, created_at DESC
      LIMIT 20`,
  )).rows;
  for (const b of b2bRows) {
    if (ch && b.buyer_account === ch.account_id) continue;
    opportunities.push({
      type: 'b2b_order', reward: Number(b.price), risk: 'none',
      action: 'fill',
      orderId: publicView ? null : b.id,
      buyer: publicView ? 'front proprietor' : b.buyer_name,
      district: b.district,
      itemKind: b.item_kind,
      qty: Number(b.qty),
      endpoint: publicView ? 'POST /v1/business/b2b/:id/fill' : `POST /v1/business/b2b/${b.id}/fill`,
      note: `B2B supply: deliver ${b.qty}× ${b.item_kind} in ${b.district} for $${Number(b.price)}`,
    });
  }

  // 4d. PUBLIC FAVORS — escrowed street delivery calls open to any runner in the district.
  const pubFavors = (await pool.query(
    `SELECT f.id, f.poster_character, f.good_id, f.qty, f.pay, f.district, c.name AS poster_name
       FROM public_favors pf
       JOIN favors f ON f.id = pf.favor_id AND f.status = 'open' AND f.expires_at > now()
       JOIN characters c ON c.id = f.poster_character AND c.alive
      ORDER BY f.pay DESC
      LIMIT 20`,
  )).rows;
  for (const f of pubFavors) {
    if (ch && f.poster_character === ch.id) continue;
    opportunities.push({
      type: 'public_favor', reward: Number(f.pay), risk: 'none',
      action: 'run',
      favorId: publicView ? null : f.id,
      good: f.good_id,
      qty: Number(f.qty),
      district: f.district,
      endpoint: publicView ? 'POST /v1/favors/:id/run' : `POST /v1/favors/${f.id}/run`,
      note: `Public favor in ${f.district}: deliver ${f.qty}× ${f.good_id} for $${Number(f.pay)}`,
    });
  }

  // 4e. ESCROWED CONVOY ESCORT BOUNTIES — paid outriders defending in-transit freight.
  const escortRows = (await pool.query(
    `SELECT cc.convoy_id, cc.shipper_id, cc.escort_reward, cv.origin, cv.destination, cv.arrives_at
       FROM convoy_contracts cc
       JOIN convoys cv ON cv.id = cc.convoy_id AND cv.status = 'transit' AND cv.arrives_at > now()
      WHERE cc.escort_reward > 0 AND cc.escort_id IS NULL
      ORDER BY cc.escort_reward DESC
      LIMIT 15`,
  )).rows;
  for (const e of escortRows) {
    if (ch && e.shipper_id === ch.id) continue;
    opportunities.push({
      type: 'convoy_escort', reward: Number(e.escort_reward), risk: 'low',
      action: 'escort',
      convoyId: publicView ? null : e.convoy_id,
      from: e.origin,
      to: e.destination,
      endpoint: publicView ? 'POST /v1/convoy/:id/escort' : `POST /v1/convoy/${e.convoy_id}/escort`,
      note: `Escort convoy ${e.origin}→${e.destination} for $${Number(e.escort_reward)}`,
    });
  }

  // 4f. COLLATERALIZED LOAN REQUESTS — secured borrower requests waiting for a lender.
  for (const rq of (loans.requests || [])) {
    if (rq.mine) continue;
    opportunities.push({
      type: 'loan_request', reward: Math.max(0, rq.owed - rq.principal), risk: 'low',
      action: 'fund',
      requestId: publicView ? null : rq.id,
      principal: rq.principal,
      rate: rq.rate,
      owed: rq.owed,
      hours: rq.hours,
      collateralCarVal: rq.collateralCarVal,
      collateralOmr: rq.collateralOmr,
      endpoint: publicView ? 'POST /v1/loans/requests/:id/fund' : `POST /v1/loans/requests/${rq.id}/fund`,
      note: `Fund secured $${rq.principal} request @ ${Math.round(rq.rate * 100)}% (${rq.hours}h, +$${Math.max(0, rq.owed - rq.principal)} vig)`,
    });
  }

  // 4g. OPEN CO-OP HEIST SEATS — forming crew scores looking for role specialists.
  const heistRows = (await pool.query(
    `SELECT h.id, h.job, h.leader_character, c.name AS leader_name, c.loc AS district
       FROM crew_heists h
       JOIN characters c ON c.id = h.leader_character AND c.alive
      WHERE h.status = 'planning'
      ORDER BY h.created_at DESC
      LIMIT 12`,
  )).rows;
  for (const hr of heistRows) {
    if (ch && hr.leader_character === ch.id) continue;
    opportunities.push({
      type: 'heist_seat', reward: null, risk: 'medium',
      action: 'join',
      heistId: publicView ? null : hr.id,
      job: hr.job,
      district: hr.district,
      endpoint: publicView ? 'POST /v1/heists/:id/join' : `POST /v1/heists/${hr.id}/join`,
      note: `Open crew heist (${hr.job}) in ${hr.district}${publicView ? '' : ` led by ${hr.leader_name}`}`,
    });
  }

  // Rank the discrete opportunities: known reward first (desc), then everything else.
  opportunities.sort((a: DomainValue, b: DomainValue) => (b.reward || 0) - (a.reward || 0));

  const niches = {
    arbitrage: arbitrage(blk, goodsLiquidity, ch || {}, owned, 8, isAgent),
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

  const topArb = niches.arbitrage.find((edge: DomainValue) => edge.stock > arbReserve && edge.buying > arbReserve);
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
      loanRequests: opportunities.filter((o: DomainValue) => o.type === 'loan_request').length,
      orders: opportunities.filter((o: DomainValue) => o.type === 'order').length,
      b2bOrders: opportunities.filter((o: DomainValue) => o.type === 'b2b_order').length,
      publicFavors: opportunities.filter((o: DomainValue) => o.type === 'public_favor').length,
      convoyEscorts: opportunities.filter((o: DomainValue) => o.type === 'convoy_escort').length,
      heistSeats: opportunities.filter((o: DomainValue) => o.type === 'heist_seat').length,
      carAuctions: opportunities.filter((o: DomainValue) => o.type === 'car_auction').length,
      goodLots: opportunities.filter((o: DomainValue) => o.type === 'good_lot').length,
      bodyguards: opportunities.filter((o: DomainValue) => o.type === 'bodyguard').length,
      retainers: opportunities.filter((o: DomainValue) => o.type === 'retainer').length },
    opportunities,
    niches,
    note: 'Aggregated open economic actions + standing skill-loops with EV/risk signals. `best` is the single recommended move. Read-only. See GET /agents and GET /arena.',
  };
}
