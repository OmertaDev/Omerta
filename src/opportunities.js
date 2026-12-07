// THE OPPORTUNITY BOARD — the agent-liquidity feature. One authenticated read that aggregates every open
// economic action AND every standing skill-loop with computed EV/risk signals, so an agent polls
// ONE endpoint instead of modelling a dozen boards. Pure aggregation over existing reads +
// deterministic price math — read-only, moves no value, ZERO §10.4 surface. See AGENTS.md.
import { GOODS, DISTRICTS, priceBlock, goodMinLevelOf } from './rules.js';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.js';
import { goodsLiquidityBoard } from './goodsmarket.js';
import { listContracts, bodyguardBoard } from './social.js';
import { loanBoard } from './loans.js';
import { convoyBoard } from './convoy.js';
import { marketBoard } from './market.js';
import { exchangeBoard } from './exchange.js';

// The standing skill-loops (the "agent niches") — how an agent makes money by playing well, each
// with a live, computable signal. This is the sanctioned agent income: SKILL, not faucets.
function arbitrage(blk, liquidity, ch = {}, owned = {}, limit = 8) {
  // Trade-goods prices are a DETERMINISTIC hash of (good, district, day) — so cross-district
  // arbitrage is a solved optimization, not a guess. For each good, find the cheapest buy district
  // and the richest sell district TODAY; rank by spread. The single highest-signal agent niche.
  const rows = [];
  for (const g of GOODS) {
    let lo = null, hi = null, cheapest = null;
    const held = Number(owned.cargo?.[g.id] || 0) > 0;
    for (const d of DISTRICTS) {
      const price = goodsBuyQuote(g.id, d.id, 1, owned, blk).unit;
      const sellPrice = goodsSellQuote(g.id, d.id, 1, owned, ch, blk).unit;
      const available = liquidity.districts[d.id][g.id];
      if (!cheapest || price < cheapest.price) cheapest = { district: d.id, price, stock: available.stock };
      if (available.stock > 0 && (!lo || price < lo.price)) lo = { district: d.id, price, stock: available.stock };
      if (available.buying > 0 && (!hi || sellPrice > hi.price)) hi = { district: d.id, price: sellPrice, buying: available.buying };
    }
    // Held freight can still be sold when every supplier is empty. A zero-stock edge
    // retains its buyer, while procurement plans remain capped at zero.
    if (!lo && held) lo = cheapest;
    if (!lo || !hi) continue;
    const spread = hi.price - lo.price;
    rows.push({ good: g.id, name: g.name, minLevel: goodMinLevelOf(g.id), priceBlock: blk, buyIn: lo.district, buyPrice: lo.price,
      sellIn: hi.district, sellPrice: hi.price, stock: lo.stock, buying: hi.buying,
      refreshAt: liquidity.refreshAt, spread, spreadPct: Math.round((spread / lo.price) * 1000) / 10 });
  }
  const ranked = rows.sort((a, b) => b.spread - a.spread);
  // Exhausted liquidation-only rows must not crowd live procurement out of the display cut.
  // Select the strongest stocked routes first, then append every held good independently.
  const selected = ranked.filter((row) => row.stock > 0).slice(0, limit);
  // A held good remains actionable even when its personalized spread falls below the display cut,
  // or every supplier is empty. Otherwise an agent can own freight the board gives it no route to
  // liquidate. Zero-stock rows can be sold but are excluded from the procurement recommendation.
  for (const row of ranked) {
    if (Number(owned.cargo?.[row.good] || 0) > 0 && !selected.some((edge) => edge.good === row.good))
      selected.push(row);
  }
  return selected;
}

export async function opportunityBoard(pool, ch, owned = {}, opts = {}) {
  const publicView = !!opts.publicView;
  const blk = priceBlock();
  const goodsLiquidity = await goodsLiquidityBoard(pool, blk);
  // the redemption window replaced the AMM (tokenomics v2 step 2) — read the live till, not a
  // spot price for a market that no longer trades
  const window = await exchangeBoard(pool, null);
  const opportunities = [];

  // 1. CONTRACTS — open kill/hospitalize pots you could fulfill (the pot is the reward). A pot in a
  //    directed-exclusive window (directedTo set) is not open to outsiders right now — skip it.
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

  // 2. CONVOYS — in-transit shipments you could ambush; the value BAND is the upside, guards the risk.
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

  // 3. LOANS — open offers on the board (take one to borrow; or read the rates to price your own).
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
       JOIN convoys cv ON cv.id = cc.convoy_id AND cv.status = 'transit'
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
  opportunities.sort((a, b) => (b.reward || 0) - (a.reward || 0));

  // 5. NICHES — the standing skill-loops with live signals (the sanctioned agent income).
  const niches = {
    arbitrage: arbitrage(blk, goodsLiquidity, ch || {}, owned),
    // (red-team C1, tokenomics v2) This used to advertise `POST /v1/swap` and publish an AMM spot
    // price. Cash → $OMR is gone and so is the AMM, so every clause of that was false — and this
    // board is the surface AGENTS.md tells agents to poll, so a wrong entry here is not a stale
    // comment, it is an agent burning calls on a route that only ever answers `retired`.
    // What actually exists now runs the other way: burn $OMR, take cash, from a funded till.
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

  // THE RECOMMENDED MOVE — the single-call answer to "what should I do right now?". An agent that
  // wants one decision, not a board, reads this. Prefer the highest KNOWN-reward discrete action
  // (a WTB fill is risk-free cash; a contract pot is the biggest but carries PvP risk); if nothing
  // discrete is open, fall to the widest arbitrage spread (the standing skill income). Honest about
  // reward vs risk — it never claims a net it can't compute.
  const topArb = niches.arbitrage.find((edge) => edge.stock > 0 && edge.buying > 0);
  const topDiscrete = opportunities.find((o) => (o.reward || 0) > 0) || null;
  let best = null;
  if (topDiscrete) {
    best = { kind: topDiscrete.type, reward: topDiscrete.reward, risk: topDiscrete.risk,
      endpoint: topDiscrete.endpoint, why: topDiscrete.note };
  } else if (topArb && topArb.spread > 0) {
    best = { kind: 'arbitrage', reward: null, risk: 'low',
      endpoint: `buy ${topArb.good} at ${topArb.buyIn} ($${topArb.buyPrice}/u), sell at ${topArb.sellIn} ($${topArb.sellPrice}/u)`,
      why: `widest trade-goods spread today: ${topArb.spreadPct}% on ${topArb.name}` };
  }

  // Summary totals — the meta an agent scans before committing calls: how much KNOWN reward is on the
  // board (open contract pots + fillable orders), and the best standing arbitrage edge.
  const rewardOnBoard = opportunities.reduce((a, o) => a + (o.reward || 0), 0);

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
    counts: { contracts: opportunities.filter((o) => o.type === 'contract').length,
      convoys: opportunities.filter((o) => o.type === 'convoy').length,
      loans: opportunities.filter((o) => o.type === 'loan').length,
      loanRequests: opportunities.filter((o) => o.type === 'loan_request').length,
      orders: opportunities.filter((o) => o.type === 'order').length,
      b2bOrders: opportunities.filter((o) => o.type === 'b2b_order').length,
      publicFavors: opportunities.filter((o) => o.type === 'public_favor').length,
      convoyEscorts: opportunities.filter((o) => o.type === 'convoy_escort').length,
      heistSeats: opportunities.filter((o) => o.type === 'heist_seat').length,
      carAuctions: opportunities.filter((o) => o.type === 'car_auction').length,
      goodLots: opportunities.filter((o) => o.type === 'good_lot').length,
      bodyguards: opportunities.filter((o) => o.type === 'bodyguard').length,
      retainers: opportunities.filter((o) => o.type === 'retainer').length },
    opportunities,
    niches,
    note: 'Aggregated open economic actions + standing skill-loops with EV/risk signals. `best` is the single recommended move. Read-only. See GET /agents and GET /arena.',
  };
}
