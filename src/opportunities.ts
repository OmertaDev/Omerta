import type { DomainValue } from './types.ts';
// THE OPPORTUNITY BOARD — the agent-liquidity feature. One authenticated read that aggregates every open
import { GOODS, DISTRICTS, priceBlock, goodMinLevelOf, AUCTION, CASINO, RACES, STABLE, WORLD, auctionLotsOf, weekOf, megaMonumentAt, worldNpcOf, seasonActOf, loanOwed } from './rules.ts';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.ts';
import { goodsLiquidityBoard, GOODS_MARKET } from './goodsmarket.ts';
import { listContracts, bodyguardBoard } from './social.ts';
import { loanBoard } from './loans.ts';
import { convoyBoard } from './convoy.ts';
import { marketBoard } from './market.ts';
import { exchangeBoard } from './exchange.ts';
import { windowOpen } from './sov.ts';

function arbitrage(blk: DomainValue, liquidity: DomainValue, ch: DomainValue = {}, owned: DomainValue = {}, limit = 8, isAgent = false) {
  const reserve = isAgent ? GOODS_MARKET.HUMAN_RESERVE_UNITS : 0;
  const rows: DomainValue[] = [];
  for (const g of GOODS) {
    let lo: DomainValue = null, hi: DomainValue = null, cheapest: DomainValue = null;
    const held = Number(owned.cargo?.[g.id] || 0) > 0;
    for (const d of DISTRICTS) {
      const available = liquidity.districts[d.id][g.id];
      const hDep = liquidity.humanDepleted?.[d.id]?.[g.id];
      const buyDepleted = isAgent
        ? Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - Number(available?.stock ?? GOODS_MARKET.STOCK_PER_BLOCK))
        : Math.max(0, Number(hDep?.buy ?? (GOODS_MARKET.STOCK_PER_BLOCK - Number(available?.stock ?? GOODS_MARKET.STOCK_PER_BLOCK))));
      const sellDepleted = isAgent
        ? Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - Number(available?.buying ?? GOODS_MARKET.DEMAND_PER_BLOCK))
        : Math.max(0, Number(hDep?.sell ?? (GOODS_MARKET.DEMAND_PER_BLOCK - Number(available?.buying ?? GOODS_MARKET.DEMAND_PER_BLOCK))));
      const price = goodsBuyQuote(g.id, d.id, 1, owned, blk, { depletedUnits: buyDepleted }).unit;
      const sellPrice = goodsSellQuote(g.id, d.id, 1, owned, ch, blk, { depletedUnits: sellDepleted }).unit;
      if (!cheapest || price < cheapest.price) cheapest = { district: d.id, price, stock: available.stock, buyDepleted };
      if (available.stock > reserve && (!lo || price < lo.price)) lo = { district: d.id, price, stock: available.stock, buyDepleted };
      if (available.buying > reserve && (!hi || sellPrice > hi.price)) hi = { district: d.id, price: sellPrice, buying: available.buying, sellDepleted };
    }
    if (!lo && held) lo = cheapest;
    if (!lo || !hi) continue;
    const spread = hi.price - lo.price;
    rows.push({ good: g.id, name: g.name, minLevel: goodMinLevelOf(g.id), priceBlock: blk, buyIn: lo.district, buyPrice: lo.price,
      sellIn: hi.district, sellPrice: hi.price, stock: lo.stock, buying: hi.buying,
      buyDepleted: lo.buyDepleted, sellDepleted: hi.sellDepleted,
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
  let isAgent: boolean;
  if (typeof opts?.isAgent === 'boolean') {
    isAgent = opts.isAgent;
  } else if (!publicView && ch?.account_id) {
    isAgent = Boolean((await pool.query(
      'SELECT agent_flag FROM account_persistent WHERE account_id=$1',
      [ch.account_id],
    )).rows[0]?.agent_flag);
  } else {
    isAgent = false;
  }
  const arbReserve = isAgent ? GOODS_MARKET.HUMAN_RESERVE_UNITS : 0;
  const blk = priceBlock();
  const nowMs = Date.now();
  const curWeek = weekOf();
  const retainerStaleCutoff = new Date(nowMs - 30 * 60 * 1000);
  const raidCutoff = new Date(nowMs - Number(WORLD.COOP_TTL_MS));
  const preloaded = opts?.preloaded || {};
  const isPool = typeof pool?.connect === 'function' && typeof pool?.release !== 'function';

  const loadBatchedCityBoards = () => pool.query(
    `SELECT
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.id, r.employer_account, r.employer_name, r.duty, r.district, r.reward
           FROM agent_retainers r
          WHERE r.status = 'open'
            AND (r.target_agent_account IS NULL OR r.target_agent_account = $1 OR r.created_at <= $2)
          ORDER BY r.reward DESC, r.created_at DESC
          LIMIT 25
       ) t), '[]'::json) AS retainers,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, buyer_account, buyer_name, district, item_kind, qty, price
           FROM business_b2b_orders
          WHERE status = 'open'
          ORDER BY price DESC, created_at DESC
          LIMIT 20
       ) t), '[]'::json) AS b2b_orders,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT f.id, f.poster_character, f.good_id, f.qty, f.pay, f.district, c.name AS poster_name
           FROM public_favors pf
           JOIN favors f ON f.id = pf.favor_id AND f.status = 'open' AND f.expires_at > now()
           JOIN characters c ON c.id = f.poster_character AND c.alive
          ORDER BY f.pay DESC
          LIMIT 20
       ) t), '[]'::json) AS pub_favors,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT cc.convoy_id, cc.shipper_id, cc.escort_reward, cv.origin, cv.destination, cv.arrives_at
           FROM convoy_contracts cc
           JOIN convoys cv ON cv.id = cc.convoy_id AND cv.status = 'transit' AND cv.arrives_at > now()
          WHERE cc.escort_reward > 0 AND cc.escort_id IS NULL
          ORDER BY cc.escort_reward DESC
          LIMIT 15
       ) t), '[]'::json) AS escorts,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT h.id, h.job, h.leader_character, c.name AS leader_name, c.loc AS district
           FROM crew_heists h
           JOIN characters c ON c.id = h.leader_character AND c.alive
          WHERE h.status = 'planning'
          ORDER BY h.created_at DESC
          LIMIT 12
       ) t), '[]'::json) AS heists,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT b.id, b.a_char, b.b_char, b.a_fighter, b.b_fighter, b.a_name, b.b_name, b.a_form, b.b_form, b.resolves_at,
                COALESCE(bb.pool, 0) AS pool
           FROM boxing_bouts b
           LEFT JOIN (
             SELECT bout_id, SUM(amount) AS pool FROM boxing_bets GROUP BY bout_id
           ) bb ON bb.bout_id = b.id
          WHERE b.status = 'booked' AND b.resolves_at > now()
          ORDER BY b.resolves_at ASC
          LIMIT 10
       ) t), '[]'::json) AS boxing,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT g.id, g.resolves_at,
                COALESCE(agg.entries, 0) AS entries,
                COALESCE(agg.pool, 0) AS pool
           FROM grand_prix g
           LEFT JOIN (
             SELECT e.gp_id, COUNT(*)::int AS entries, COALESCE(SUM(e.buyin), 0) AS pool
               FROM grand_prix_entries e
               JOIN characters c ON c.id = e.character_id AND c.alive
              GROUP BY e.gp_id
           ) agg ON agg.gp_id = g.id
          WHERE g.status = 'open' AND g.resolves_at > now()
          ORDER BY g.resolves_at ASC
          LIMIT 5
       ) t), '[]'::json) AS grand_prix,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT s.id, s.resolves_at,
                COALESCE(agg.entries, 0) AS entries,
                COALESCE(agg.pool, 0) AS pool
           FROM stakes_races s
           LEFT JOIN (
             SELECT e.race_id, COUNT(*)::int AS entries, COALESCE(SUM(e.buyin), 0) AS pool
               FROM stakes_entries e
               JOIN characters c ON c.id = e.character_id AND c.alive
              GROUP BY e.race_id
           ) agg ON agg.race_id = s.id
          WHERE s.status = 'open' AND s.resolves_at > now()
          ORDER BY s.resolves_at ASC
          LIMIT 5
       ) t), '[]'::json) AS stakes_races,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT s.district_id, s.owner_character, s.name, s.tier, s.prestige, s.sale_price, s.cellar_units, c.name AS owner_name
           FROM speakeasies s
           JOIN characters c ON c.id = s.owner_character AND c.alive
          WHERE s.shut_until IS NULL OR s.shut_until <= now()
          ORDER BY s.tier DESC, s.prestige DESC
          LIMIT 12
       ) t), '[]'::json) AS speakeasies,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT lot_id, current_bid, bidder, status FROM auctions WHERE week = $3
       ) t), '[]'::json) AS auctions,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, seller_account, name, serial, reserve, current_bid, closes_at
           FROM auction_consignments
          WHERE status = 'live' AND closes_at > now()
          ORDER BY closes_at ASC
          LIMIT 10
       ) t), '[]'::json) AS consignments,
       (SELECT row_to_json(t) FROM (
         SELECT id, monument, seq, target, progress FROM megaprojects WHERE status = 'building' ORDER BY seq ASC LIMIT 1
       ) t) AS active_mega,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT s.district_id, s.gang_id, s.tier, s.window_hour, s.upkeep_at, g.name AS gang_name, g.tag AS gang_tag
           FROM sov_structures s
           LEFT JOIN gangs g ON g.id = s.gang_id
          ORDER BY s.district_id ASC
       ) t), '[]'::json) AS sov_structures,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.id, r.npc_id, r.leader_character, c.name AS leader_name,
                COALESCE(m.crew_count, 0) AS crew_count
           FROM world_raids r
           JOIN characters c ON c.id = r.leader_character AND c.alive
           LEFT JOIN (
             SELECT raid_id, COUNT(*)::int AS crew_count FROM world_raid_members GROUP BY raid_id
           ) m ON m.raid_id = r.id
          WHERE r.status = 'planning' AND r.created_at > $4
          ORDER BY r.created_at DESC
          LIMIT 10
       ) t), '[]'::json) AS world_raids,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT w.attacker_gang, w.npc_gang, w.score, w.ends_at,
                ag.name AS attacker_name, ng.name AS npc_name, ng.tag AS npc_tag
           FROM npc_wars w
           JOIN gangs ag ON ag.id = w.attacker_gang
           JOIN gangs ng ON ng.id = w.npc_gang
          WHERE NOT w.resolved AND w.ends_at > now()
          ORDER BY w.ends_at ASC
          LIMIT 10
       ) t), '[]'::json) AS blood_wars,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT e.account_id, e.name AS estate_name, e.tier, e.gala_until,
                c.id AS host_id, c.name AS host_name
           FROM estates e
           JOIN characters c ON c.account_id = e.account_id AND c.alive
          WHERE e.gala_until > now()
          ORDER BY e.tier DESC, e.gala_until ASC
          LIMIT 10
       ) t), '[]'::json) AS galas,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT t.id, t.bb, t.street, COALESCE(s.seats, 0) AS seats
           FROM poker_tables t
           LEFT JOIN (
             SELECT table_id, COUNT(*)::int AS seats FROM poker_ring_seats GROUP BY table_id
           ) s ON s.table_id = t.id
          ORDER BY t.bb ASC, t.created_at ASC
          LIMIT 10
       ) t), '[]'::json) AS ring_tables,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT t.id, t.resolves_at,
                COALESCE(agg.entries, 0) AS entries,
                COALESCE(agg.pool, 0) AS pool
           FROM poker_tournaments t
           LEFT JOIN (
             SELECT e.tournament_id, COUNT(*)::int AS entries, COALESCE(SUM(e.buyin), 0) AS pool
               FROM poker_entries e
               JOIN characters c ON c.id = e.character_id AND c.alive
              GROUP BY e.tournament_id
           ) agg ON agg.tournament_id = t.id
          WHERE t.status = 'open' AND t.resolves_at > now()
          ORDER BY t.resolves_at ASC
          LIMIT 5
       ) t), '[]'::json) AS poker_tourneys,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, seller_character_id, item_id, tier, kind, upgrade_level, price_cash
           FROM hot_loot_listings
          WHERE status = 'open'
          ORDER BY price_cash ASC, created_at DESC
          LIMIT 15
       ) t), '[]'::json) AS hot_loot,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, seller_account_id, template_id, qty, price
           FROM wg_market_listings
          WHERE status = 'open'
          ORDER BY price ASC, created_at DESC
          LIMIT 15
       ) t), '[]'::json) AS wg_listings,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, buyer_account_id, buyer_name, template_id, qty, filled_qty, unit_price, escrow_remaining
           FROM wg_material_orders
          WHERE status = 'open' AND qty > filled_qty
          ORDER BY unit_price DESC, created_at ASC
          LIMIT 15
       ) t), '[]'::json) AS wg_orders,
       (SELECT row_to_json(t) FROM (
         SELECT d.id AS district_id, d.npc_holder, COALESCE(w.strength, 0) AS strength
           FROM districts d
           LEFT JOIN world_npcs w ON w.npc_id = d.npc_holder
          WHERE d.npc_holder IS NOT NULL
          ORDER BY COALESCE(w.strength, 0) DESC, d.id ASC
          LIMIT 1
       ) t) AS crown_cartel,
       (SELECT row_to_json(t) FROM (
         SELECT d.holder_gang AS gang_id, g.name, g.tag, COUNT(*)::int AS cnt,
                (SELECT d2.id FROM districts d2
                  WHERE d2.holder_gang = d.holder_gang
                  ORDER BY (CASE WHEN EXISTS (SELECT 1 FROM territory_rackets tr WHERE tr.district_id = d2.id AND tr.owner_gang = d.holder_gang) THEN 1 ELSE 0 END) ASC,
                           d2.garrison ASC, d2.id ASC
                  LIMIT 1) AS exposed_district,
                (SELECT COUNT(*)::int FROM districts d3
                  WHERE d3.holder_gang = d.holder_gang
                    AND d3.seized_at IS NOT NULL AND d3.seized_at <= now() - interval '24 hours'
                    AND NOT EXISTS (SELECT 1 FROM territory_rackets tr WHERE tr.district_id = d3.id AND tr.owner_gang = d.holder_gang)
                    AND NOT EXISTS (SELECT 1 FROM sov_structures s WHERE s.district_id = d3.id AND s.gang_id = d.holder_gang AND s.upkeep_at > now() - interval '72 hours')
                ) AS unfortified_cnt
           FROM districts d
           JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)
          WHERE d.holder_gang IS NOT NULL
          GROUP BY d.holder_gang, g.name, g.tag, g.treasury
         HAVING COUNT(*) >= 2
          ORDER BY COUNT(*) DESC, g.treasury DESC, d.holder_gang ASC
          LIMIT 1
       ) t) AS crown_hegemon,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT l.id, l.principal, l.rate, l.hours, l.collateral_min, l.collateral_omr
           FROM loans l
           JOIN characters lc ON lc.id = l.lender_character AND lc.alive
          WHERE l.status = 'open' AND l.offered_to IS NULL
          ORDER BY l.principal DESC, l.offered_at DESC
          LIMIT 20
       ) t), '[]'::json) AS public_loans,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.id, r.principal, r.max_vig_bps, r.due_hours, r.collateral_car_id, r.collateral_omr, r.expires_at
           FROM collateral_loan_requests r
           JOIN characters bc ON bc.id = r.borrower_id AND bc.alive
          WHERE r.status = 'open' AND r.expires_at > now()
          ORDER BY r.principal DESC, r.created_at DESC
          LIMIT 20
       ) t), '[]'::json) AS public_loan_requests`,
    [ch?.account_id || '', retainerStaleCutoff, curWeek, raidCutoff],
  ).then((r: DomainValue) => r.rows[0] || {});

  let goodsLiquidity: DomainValue;
  let window: DomainValue;
  let contracts: DomainValue;
  let cb: DomainValue;
  let loans: DomainValue;
  let market: DomainValue;
  let bgBoard: DomainValue;
  let batch: Record<string, unknown>;

  const loadPublicLoans = async () => {
    const rows = (await pool.query(
      `SELECT l.id, l.principal, l.rate, l.hours, l.collateral_min, l.collateral_omr
         FROM loans l
         JOIN characters c ON c.id = l.lender_character AND c.alive
        WHERE l.status = 'open' AND l.offered_to IS NULL
        ORDER BY l.rate ASC, l.principal DESC
        LIMIT 20`,
    )).rows as Array<{ id: string; principal: unknown; rate: unknown; hours: unknown; collateral_min?: unknown; collateral_omr?: unknown }>;
    return {
      offers: rows.map((r) => {
        const principal = Math.floor(Number(r.principal || 0));
        const rate = Number(r.rate || 0);
        return {
          id: String(r.id),
          mine: false,
          principal,
          rate,
          owed: Math.ceil(principal * (1 + rate)),
          hours: Math.floor(Number(r.hours || 0)),
          secured: Number(r.collateral_min || 0) > 0 || Number(r.collateral_omr || 0) > 0,
        };
      }),
      requests: [],
    };
  };

  if (isPool) {
    [goodsLiquidity, window, contracts, cb, loans, market, bgBoard, batch] = await Promise.all([
      goodsLiquidityBoard(pool, blk),
      exchangeBoard(pool, null),
      listContracts(pool),
      preloaded.convoyBoard ? Promise.resolve(preloaded.convoyBoard) : convoyBoard(pool, ch?.id || ''),
      preloaded.loanBoard ? Promise.resolve(preloaded.loanBoard) : (ch ? loanBoard(pool, ch) : loadPublicLoans()),
      preloaded.marketBoard ? Promise.resolve(preloaded.marketBoard) : marketBoard(pool),
      bodyguardBoard(pool, ch?.id || null),
      loadBatchedCityBoards(),
    ]);
  } else {
    goodsLiquidity = await goodsLiquidityBoard(pool, blk);
    window = await exchangeBoard(pool, null);
    contracts = await listContracts(pool);
    cb = preloaded.convoyBoard ? await preloaded.convoyBoard : await convoyBoard(pool, ch?.id || '');
    loans = preloaded.loanBoard ? await preloaded.loanBoard : (ch ? await loanBoard(pool, ch) : await loadPublicLoans());
    market = preloaded.marketBoard ? await preloaded.marketBoard : await marketBoard(pool);
    bgBoard = await bodyguardBoard(pool, ch?.id || null);
    batch = await loadBatchedCityBoards();
  }

  if (!ch && !preloaded.loanBoard) {
    const pubOffers = Array.isArray(batch?.public_loans) ? (batch.public_loans as Array<Record<string, unknown>>) : [];
    const pubReqs = Array.isArray(batch?.public_loan_requests) ? (batch.public_loan_requests as Array<Record<string, unknown>>) : [];
    loans = {
      offers: pubOffers.map((o) => {
        const principal = Number(o.principal || 0);
        const rate = Number(o.rate || 0);
        return {
          id: publicView ? null : String(o.id),
          principal,
          rate,
          owed: loanOwed(principal, rate),
          hours: Number(o.hours || 24),
          secured: Number(o.collateral_min || 0) > 0 || Number(o.collateral_omr || 0) > 0,
          mine: false,
        };
      }),
      requests: pubReqs.map((r) => {
        const principal = Number(r.principal || 0);
        const rate = Number(r.max_vig_bps || 0) / 10000;
        return {
          id: publicView ? null : String(r.id),
          principal,
          rate,
          owed: loanOwed(principal, rate),
          hours: Number(r.due_hours || 72),
          collateralCarId: r.collateral_car_id ? String(r.collateral_car_id) : null,
          collateralCarVal: 0,
          collateralOmr: Number(r.collateral_omr || 0),
          expiresInSeconds: r.expires_at ? Math.max(0, Math.round((new Date(String(r.expires_at)).getTime() - nowMs) / 1000)) : null,
          mine: false,
        };
      }),
    };
  }

  const curAct = seasonActOf();
  const crownActive = curAct.id !== 'act1';
  const rawCartel = crownActive && batch?.crown_cartel && typeof batch.crown_cartel === 'object'
    ? (batch.crown_cartel as { district_id?: string; npc_holder?: string; strength?: number | string })
    : null;
  const cartelFix = rawCartel?.npc_holder ? worldNpcOf(rawCartel.npc_holder) : null;
  const rawHeg = crownActive && batch?.crown_hegemon && typeof batch.crown_hegemon === 'object'
    ? (batch.crown_hegemon as { gang_id?: string; name?: string; tag?: string | null; cnt?: number; exposed_district?: string | null; unfortified_cnt?: number })
    : null;
  const hegHeld = Number(rawHeg?.cnt || 0);
  const hegUnfort = Number(rawHeg?.unfortified_cnt || 0);
  const hegOverext = hegHeld >= 3 && hegUnfort >= 2;
  const crownEscalation = {
    active: crownActive,
    actId: curAct.id,
    actName: curAct.name,
    cartelTarget: cartelFix && rawCartel?.district_id ? {
      npcId: String(cartelFix.id),
      name: String(cartelFix.name),
      district: String(rawCartel.district_id),
      strength: Math.max(0, Math.floor(Number(rawCartel.strength || cartelFix.max || 0))),
      maxStrength: Math.max(1, Math.floor(Number(cartelFix.max || 1))),
      hitPrestigeBonus: 1,
      routPrestigeBonus: 2,
      endpoint: `POST /v1/world/${cartelFix.id}/raid`,
    } : null,
    hegemonTarget: rawHeg?.gang_id ? {
      gangId: String(rawHeg.gang_id),
      name: String(rawHeg.name || 'Hegemon'),
      tag: rawHeg.tag ? String(rawHeg.tag) : null,
      districtsHeld: hegHeld,
      exposedDistrict: rawHeg.exposed_district ? String(rawHeg.exposed_district) : null,
      overextended: hegOverext,
      claimDiscountPct: hegOverext ? 15 : 0,
      endpoint: rawHeg.exposed_district ? `POST /v1/districts/${rawHeg.exposed_district}/claim` : 'GET /v1/districts',
    } : null,
  };

  const rowsOf = (key: string): Array<Record<string, unknown>> =>
    Array.isArray(batch?.[key]) ? (batch[key] as Array<Record<string, unknown>>) : [];

  const opportunities: DomainValue[] = [];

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

  for (const o of (loans.offers || [])) {
    if (o.mine) continue;
    opportunities.push({
      type: 'loan', reward: null, risk: 'low',
      action: 'borrow', loanId: publicView ? null : o.id, principal: o.principal, rate: o.rate, owed: o.owed, hours: o.hours,
      endpoint: publicView ? 'POST /v1/loans/:id/take' : `POST /v1/loans/${o.id}/take`,
      note: `borrow $${o.principal} @ ${Math.round(o.rate * 100)}% for ${o.hours}h (owe $${o.owed})${o.secured ? ' — secured' : ''}`,
    });
  }

  // 4. MARKET — WTB buy orders you could FILL from your trunk (instant cash), + live car auctions + fixed-price good lots.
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

  // 4a. BODYGUARDS — cap to top 5 best value-per-hit contracts so stale listings cannot flood the opportunity board (full roster at GET /v1/bodyguards).
  const OPPORTUNITIES_BODYGUARD_CAP = 5;
  const openGuards = (bgBoard.guards || [])
    .filter((g: DomainValue) => !g.mine)
    .sort((a: DomainValue, b: DomainValue) => {
      const aCostPerHit = Number(a.price || 0) / Math.max(1, Number(a.hitsAbsorbed || 1));
      const bCostPerHit = Number(b.price || 0) / Math.max(1, Number(b.hitsAbsorbed || 1));
      if (aCostPerHit !== bCostPerHit) return aCostPerHit - bCostPerHit;
      if (Number(a.price || 0) !== Number(b.price || 0)) return Number(a.price || 0) - Number(b.price || 0);
      return Number(b.level || 0) - Number(a.level || 0);
    });
  for (const g of openGuards.slice(0, OPPORTUNITIES_BODYGUARD_CAP)) {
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
  const retainerRows = rowsOf('retainers');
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
  const b2bRows = rowsOf('b2b_orders');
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
  const pubFavors = rowsOf('pub_favors');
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
  const escortRows = rowsOf('escorts');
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
  const heistRows = rowsOf('heists');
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

  // 4h. BOXING MAIN EVENTS — open parimutuel main-event cards taking bets.
  const boxingRows = rowsOf('boxing');
  for (const b of boxingRows) {
    if (ch && (b.a_char === ch.id || b.b_char === ch.id)) continue;
    const resolvesInSeconds = Math.max(1, Math.ceil((new Date(String(b.resolves_at)).getTime() - nowMs) / 1000));
    const pot = Math.floor(Number(b.pool || 0));
    opportunities.push({
      type: 'boxing_main_event', reward: null, risk: 'medium',
      action: 'bet',
      boutId: publicView ? null : String(b.id),
      card: `${String(b.a_name)} vs ${String(b.b_name)}`,
      aFighter: publicView ? null : String(b.a_fighter),
      bFighter: publicView ? null : String(b.b_fighter),
      pool: pot,
      resolvesInSeconds,
      endpoint: publicView ? 'POST /v1/boxing/bout/:id/bet' : `POST /v1/boxing/bout/${String(b.id)}/bet`,
      note: `Boxing main event: ${String(b.a_name)} vs ${String(b.b_name)} ($${pot} pool, closes in ${resolvesInSeconds}s)`,
    });
  }

  // 4i. STREET RACES GRAND PRIX — open street racing prize pool accepting entries.
  const gpRows = rowsOf('grand_prix');
  for (const gp of gpRows) {
    const resolvesInSeconds = Math.max(1, Math.ceil((new Date(String(gp.resolves_at)).getTime() - nowMs) / 1000));
    const pot = Math.floor(Number(gp.pool || 0));
    const entries = Math.floor(Number(gp.entries || 0));
    opportunities.push({
      type: 'grand_prix', reward: null, risk: 'medium',
      action: 'enter',
      gpId: publicView ? null : String(gp.id),
      buyin: Number(RACES.GP.BUYIN),
      entries,
      pool: pot,
      resolvesInSeconds,
      endpoint: 'POST /v1/races/gp',
      note: `Street Races Grand Prix: ${entries} entries, $${pot} pool ($${Number(RACES.GP.BUYIN)} buy-in, closes in ${resolvesInSeconds}s)`,
    });
  }

  // 4j. STABLE STAKES — open track stakes race accepting racer entries.
  const stakesRows = rowsOf('stakes_races');
  for (const sr of stakesRows) {
    const resolvesInSeconds = Math.max(1, Math.ceil((new Date(String(sr.resolves_at)).getTime() - nowMs) / 1000));
    const pot = Math.floor(Number(sr.pool || 0));
    const entries = Math.floor(Number(sr.entries || 0));
    opportunities.push({
      type: 'stable_stakes', reward: null, risk: 'medium',
      action: 'enter',
      raceId: publicView ? null : String(sr.id),
      buyin: Number(STABLE.STAKES.BUYIN),
      entries,
      pool: pot,
      resolvesInSeconds,
      endpoint: 'POST /v1/stable/stakes/:racerId',
      note: `Stable Stakes race: ${entries} entries, $${pot} pool ($${Number(STABLE.STAKES.BUYIN)} buy-in, closes in ${resolvesInSeconds}s)`,
    });
  }

  // 4k. LISTED & OPEN SPEAKEASIES — clubs for buyout and unshuttered venues open for rounds.
  const clubRows = rowsOf('speakeasies');
  for (const cl of clubRows) {
    if (ch && cl.owner_character === ch.id) continue;
    const district = String(cl.district_id);
    const clubLabel = cl.name ? String(cl.name) : `${district} club`;
    const tier = Math.floor(Number(cl.tier || 0));
    if (cl.sale_price != null && Number(cl.sale_price) > 0) {
      const price = Math.floor(Number(cl.sale_price));
      opportunities.push({
        type: 'speakeasy_listing', reward: null, risk: 'low',
        action: 'buy',
        district,
        name: clubLabel,
        tier,
        price,
        endpoint: `POST /v1/speakeasy/${district}/buy`,
        note: `Speakeasy for sale in ${district} (${clubLabel}, T${tier}): $${price}`,
      });
    }
    opportunities.push({
      type: 'speakeasy_open', reward: null, risk: 'none',
      action: 'visit',
      district,
      name: clubLabel,
      tier,
      cellarUnits: Math.floor(Number(cl.cellar_units || 0)),
      owner: publicView ? 'club proprietor' : String(cl.owner_name || 'proprietor'),
      endpoint: `POST /v1/speakeasy/${district}/round`,
      note: `Open speakeasy in ${district} (${clubLabel}, T${tier}${Number(cl.cellar_units || 0) > 0 ? ', cellar tonic stocked' : ''})`,
    });
  }

  // 4l. ACTIVE AUCTION LOTS — weekly sit-down lots + live player consignments.
  const weeklyLots = auctionLotsOf(curWeek) as Array<Record<string, unknown>>;
  const auctionRows = rowsOf('auctions');
  const auctionByLot = new Map<string, Record<string, unknown>>(
    auctionRows.map((row) => [String(row.lot_id), row]),
  );
  const auctionClosesInSeconds = Math.max(0, (curWeek + 1) * 7 * 86400 - Math.floor(nowMs / 1000));
  for (const lot of weeklyLots) {
    const lotId = String(lot.id);
    const liveRow = auctionByLot.get(lotId);
    if (liveRow?.status === 'settled') continue;
    const currentBid = liveRow ? Math.floor(Number(liveRow.current_bid || 0)) : 0;
    const minNext = currentBid > 0
      ? Math.ceil(currentBid * (1 + Number(AUCTION.MIN_RAISE_BPS) / 10000))
      : Math.floor(Number(lot.min || 0));
    opportunities.push({
      type: 'auction_lot', reward: null, risk: 'none',
      action: 'bid',
      lotId,
      name: String(lot.name || lotId),
      rarity: lot.rarity ? String(lot.rarity) : null,
      currentBid,
      minNext,
      currency: 'omr',
      closesInSeconds: auctionClosesInSeconds,
      endpoint: `POST /v1/auction/${lotId}/bid`,
      note: `Weekly auction lot: ${String(lot.name || lotId)} — next bid ${minNext} $OMR`,
    });
  }
  const consignmentRows = rowsOf('consignments');
  for (const cs of consignmentRows) {
    if (ch && cs.seller_account === ch.account_id) continue;
    const currentBid = Math.floor(Number(cs.current_bid || 0));
    const minNext = currentBid > 0
      ? Math.ceil(currentBid * (1 + Number(AUCTION.CONSIGN.MIN_RAISE_BPS) / 10000))
      : Number(AUCTION.CONSIGN.MIN_RESERVE);
    const closesInSeconds = Math.max(1, Math.ceil((new Date(String(cs.closes_at)).getTime() - nowMs) / 1000));
    opportunities.push({
      type: 'auction_lot', reward: null, risk: 'none',
      action: 'bid',
      consignment: true,
      lotId: publicView ? null : String(cs.id),
      name: String(cs.name || 'Consignment lot'),
      currentBid,
      minNext,
      currency: 'omr',
      closesInSeconds,
      endpoint: publicView ? 'POST /v1/auction/consign/:id/bid' : `POST /v1/auction/consign/${String(cs.id)}/bid`,
      note: `Consignment auction: ${String(cs.name || 'trophy')} — next bid ${minNext} $OMR (closes in ${closesInSeconds}s)`,
    });
  }

  // 4m. ACTIVE MEGAPROJECT MONUMENT — collective city construction in progress.
  const activeMega = (batch?.active_mega || undefined) as Record<string, unknown> | undefined;
  if (activeMega) {
    const mon = megaMonumentAt(Number(activeMega.seq || 0)) as Record<string, unknown> | null;
    const progress = Math.floor(Number(activeMega.progress || 0));
    const target = Math.max(1, Math.floor(Number(activeMega.target || 1)));
    const pct = Math.min(100, Math.round((progress / target) * 1000) / 10);
    opportunities.push({
      type: 'megaproject', reward: null, risk: 'none',
      action: 'contribute',
      projectId: String(activeMega.id),
      monument: String(mon?.name || activeMega.monument),
      progress,
      target,
      pct,
      endpoint: 'POST /v1/megaproject/cash',
      note: `Active Megaproject: ${String(mon?.name || activeMega.monument)} (${pct}% built, $${progress}/$${target})`,
    });
  }

  // 4n. OPEN CITADEL SIEGE WINDOWS — vulnerable sovereignty strongholds open to family siege.
  const sovRows = rowsOf('sov_structures');
  for (const s of sovRows) {
    if (owned?.gangId && s.gang_id === owned.gangId) continue;
    if (!windowOpen(s, nowMs)) continue;
    const district = String(s.district_id);
    const tier = Math.floor(Number(s.tier || 1));
    opportunities.push({
      type: 'citadel_siege', reward: null, risk: 'high',
      action: 'siege',
      district,
      tier,
      holderTag: s.gang_tag ? String(s.gang_tag) : null,
      holderGang: s.gang_name ? String(s.gang_name) : null,
      windowHour: Number(s.window_hour || 0),
      endpoint: `POST /v1/sov/${district}/siege`,
      note: `Open Citadel siege window in ${district} (T${tier}${s.gang_tag ? ` [${String(s.gang_tag)}]` : ''})`,
    });
  }

  // 4o. OPEN WORLD CO-OP CARTEL RAIDS — forming co-op strikes on apex NPC outfits.
  const raidRows = rowsOf('world_raids');
  for (const rr of raidRows) {
    if (ch && rr.leader_character === ch.id) continue;
    const crewCount = Math.floor(Number(rr.crew_count || 0));
    const crewMax = Math.floor(Number(WORLD.COOP_MAX_CREW || 4));
    if (crewCount >= crewMax) continue;
    const npcSpec = worldNpcOf(String(rr.npc_id)) as Record<string, unknown> | null;
    opportunities.push({
      type: 'cartel_raid', reward: null, risk: 'high',
      action: 'join',
      raidId: publicView ? null : String(rr.id),
      npcId: String(rr.npc_id),
      npcName: String(npcSpec?.name || rr.npc_id),
      crew: crewCount,
      crewMax,
      endpoint: publicView ? 'POST /v1/world/raids/:id/join' : `POST /v1/world/raids/${String(rr.id)}/join`,
      note: `Open Cartel raid on ${String(npcSpec?.name || rr.npc_id)} (${crewCount}/${crewMax} seats${publicView ? '' : `, led by ${String(rr.leader_name)}`})`,
    });
  }

  // 4p. ACTIVE NPC BLOOD WARS — live family blood wars against rival NPC syndicates.
  const bloodWarRows = rowsOf('blood_wars');
  for (const bw of bloodWarRows) {
    const endsInSeconds = Math.max(1, Math.ceil((new Date(String(bw.ends_at)).getTime() - nowMs) / 1000));
    const npcGangId = String(bw.npc_gang);
    opportunities.push({
      type: 'blood_war', reward: null, risk: 'medium',
      action: 'raid',
      npcGangId,
      npcGangName: String(bw.npc_name || npcGangId),
      npcTag: bw.npc_tag ? String(bw.npc_tag) : null,
      attackerGang: publicView ? null : String(bw.attacker_name || ''),
      score: Math.floor(Number(bw.score || 0)),
      endsInSeconds,
      endpoint: `POST /v1/npcfamily/${npcGangId}/raid`,
      note: `Active NPC Blood War vs ${String(bw.npc_name || npcGangId)} (score ${Math.floor(Number(bw.score || 0))}, ${endsInSeconds}s left)`,
    });
  }

  // 4q. LIVE ESTATE GALAS — open high-society parties granting free energy, nerve & respect.
  const galaRows = rowsOf('galas');
  for (const gl of galaRows) {
    if (ch && gl.account_id === ch.account_id) continue;
    const endsInSeconds = Math.max(1, Math.ceil((new Date(String(gl.gala_until)).getTime() - nowMs) / 1000));
    const tier = Math.floor(Number(gl.tier || 0));
    opportunities.push({
      type: 'estate_gala', reward: null, risk: 'none',
      action: 'attend',
      hostId: publicView ? null : String(gl.host_id),
      host: publicView ? 'estate host' : String(gl.host_name || 'host'),
      estateName: gl.estate_name ? String(gl.estate_name) : null,
      tier,
      endsInSeconds,
      endpoint: 'POST /v1/estate/gala/attend',
      note: `Live Estate Gala (T${tier}${publicView ? '' : ` hosted by ${String(gl.host_name)}`}, +energy/+nerve/+respect, ${endsInSeconds}s left)`,
    });
  }

  // 4r. OPEN RING POKER TABLES & POKER TOURNAMENTS — live casino action in Neon Mile.
  const ringRows = rowsOf('ring_tables');
  const maxRingSeats = Number(CASINO.RING?.SEATS || 6);
  for (const rt of ringRows) {
    const seats = Math.floor(Number(rt.seats || 0));
    if (seats >= maxRingSeats) continue;
    const bb = Math.floor(Number(rt.bb || 0));
    opportunities.push({
      type: 'ring_poker', reward: null, risk: 'high',
      action: 'sit',
      tableId: publicView ? null : String(rt.id),
      bb,
      minBuyin: bb * Number(CASINO.RING?.BUYIN_MIN_BB || 20),
      seats,
      maxSeats: maxRingSeats,
      inHand: Boolean(rt.street),
      endpoint: publicView ? 'POST /v1/casino/ring/:id/sit' : `POST /v1/casino/ring/${String(rt.id)}/sit`,
      note: `Open Ring Poker table ($${bb} BB, ${seats}/${maxRingSeats} seated at ${CASINO.DISTRICT})`,
    });
  }
  const pokerTourneyRows = rowsOf('poker_tourneys');
  for (const pt of pokerTourneyRows) {
    const resolvesInSeconds = Math.max(1, Math.ceil((new Date(String(pt.resolves_at)).getTime() - nowMs) / 1000));
    const pot = Math.floor(Number(pt.pool || 0));
    const entries = Math.floor(Number(pt.entries || 0));
    opportunities.push({
      type: 'poker_tournament', reward: null, risk: 'high',
      action: 'enter',
      tournamentId: publicView ? null : String(pt.id),
      buyin: Number(CASINO.TOURNEY.BUYIN),
      entries,
      pool: pot,
      resolvesInSeconds,
      endpoint: 'POST /v1/casino/tournament',
      note: `Poker Tournament: ${entries} entries, $${pot} pool ($${Number(CASINO.TOURNEY.BUYIN)} buy-in, closes in ${resolvesInSeconds}s)`,
    });
  }

  // 4s. BLACK MARKET HOT LOOT + WORLDGRAPH MATERIAL LISTINGS — secondary player item markets.
  const hotLootRows = rowsOf('hot_loot');
  for (const hl of hotLootRows) {
    if (ch && hl.seller_character_id === ch.id) continue;
    const price = Math.floor(Number(hl.price_cash || 0));
    opportunities.push({
      type: 'hot_loot_listing', reward: null, risk: 'none',
      action: 'buy',
      listingId: publicView ? null : String(hl.id),
      itemId: String(hl.item_id),
      tier: String(hl.tier),
      kind: String(hl.kind),
      upgradeLevel: Math.floor(Number(hl.upgrade_level || 0)),
      price,
      endpoint: publicView ? 'POST /v1/hot-loot/market/:listingId/buy' : `POST /v1/hot-loot/market/${String(hl.id)}/buy`,
      note: `Hot Loot listing: ${String(hl.tier)} ${String(hl.item_id)} (+${Math.floor(Number(hl.upgrade_level || 0))}) for $${price}`,
    });
  }
  const wgRows = rowsOf('wg_listings');
  for (const wg of wgRows) {
    if (ch && wg.seller_account_id === ch.account_id) continue;
    const qty = Math.floor(Number(wg.qty || 1));
    const price = Math.floor(Number(wg.price || 0));
    opportunities.push({
      type: 'wg_material_listing', reward: null, risk: 'none',
      action: 'buy',
      listingId: publicView ? null : String(wg.id),
      templateId: String(wg.template_id),
      qty,
      price,
      endpoint: publicView ? 'POST /v1/market/wg/:id/buy' : `POST /v1/market/wg/${String(wg.id)}/buy`,
      note: `WorldGraph material listing: ${qty}× ${String(wg.template_id)} for $${price}`,
    });
  }
  const wgOrderRows = rowsOf('wg_orders');
  for (const wo of wgOrderRows) {
    if (ch && wo.buyer_account_id === ch.account_id) continue;
    const rem = Math.max(0, Math.floor(Number(wo.qty || 0) - Number(wo.filled_qty || 0)));
    const unitPrice = Math.max(0, Math.floor(Number(wo.unit_price || 0)));
    if (rem <= 0 || unitPrice <= 0) continue;
    const gross = rem * unitPrice;
    const netReward = Math.max(1, gross - Math.ceil(gross * 0.02));
    opportunities.push({
      type: 'wg_material_order', reward: netReward, risk: 'none',
      action: 'fill',
      orderId: publicView ? null : String(wo.id),
      buyerName: String(wo.buyer_name || 'Buyer'),
      templateId: String(wo.template_id),
      remainingQty: rem,
      unitPrice,
      endpoint: publicView ? 'POST /v1/market/wg/orders/:id/fill' : `POST /v1/market/wg/orders/${String(wo.id)}/fill`,
      note: `Material buy order (${String(wo.buyer_name || 'Buyer')}): wants ${rem}× ${String(wo.template_id)} @ $${unitPrice}/u (net ~$${netReward})`,
    });
  }

  // 4t. ACT II-IV CROWN ESCALATION — rotating seasonal Cartel bounty (+25% Halftime cartel damage) & exposed hegemon turf.
  if (crownEscalation?.active) {
    if (crownEscalation.cartelTarget) {
      const ct = crownEscalation.cartelTarget;
      opportunities.push({
        type: 'crown_escalation', reward: null, risk: 'high',
        action: 'raid',
        targetKind: 'cartel',
        npcId: ct.npcId,
        district: ct.district,
        hitPrestigeBonus: ct.hitPrestigeBonus,
        routPrestigeBonus: ct.routPrestigeBonus,
        endpoint: ct.endpoint,
        note: `Crown Escalation (${crownEscalation.actName}): Raid ${ct.name} in ${ct.district} for +${ct.hitPrestigeBonus} prestige/hit & +${ct.routPrestigeBonus} rout prestige`,
      });
    }
    if (crownEscalation.hegemonTarget && crownEscalation.hegemonTarget.exposedDistrict) {
      const ht = crownEscalation.hegemonTarget;
      opportunities.push({
        type: 'crown_escalation', reward: null, risk: 'high',
        action: 'claim',
        targetKind: 'hegemon',
        gangName: ht.name,
        gangTag: ht.tag,
        district: ht.exposedDistrict,
        overextended: ht.overextended,
        claimDiscountPct: ht.claimDiscountPct,
        endpoint: ht.endpoint,
        note: `Crown Escalation (${crownEscalation.actName}): Challenge ${ht.name}'s ${ht.overextended ? 'unfortified ' : ''}turf in ${ht.exposedDistrict}${ht.claimDiscountPct > 0 ? ` (${ht.claimDiscountPct}% overextension discount)` : ''}`,
      });
    }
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

  const p2pDemandKinds = new Set(['wg_material_order', 'b2b_order', 'public_favor', 'convoy_escort', 'order']);
  const p2pDemand = opportunities
    .filter((o: DomainValue) => p2pDemandKinds.has(String(o.type || '')) && Number(o.reward || 0) > 0)
    .slice(0, 16)
    .map((o: DomainValue) => ({
      kind: String(o.type),
      payout: Number(o.reward || 0),
      district: o.district || o.origin || null,
      endpoint: String(o.endpoint || ''),
      note: String(o.note || ''),
      id: o.orderId || o.favorId || o.convoyId || o.listingId || o.id || null,
    }));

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
      carAuctions: opportunities.filter((o: Record<string, unknown>) => o.type === 'car_auction').length,
      goodLots: opportunities.filter((o: Record<string, unknown>) => o.type === 'good_lot').length,
      bodyguards: opportunities.filter((o: Record<string, unknown>) => o.type === 'bodyguard').length,
      bodyguardsTotal: openGuards.length,
      retainers: opportunities.filter((o: Record<string, unknown>) => o.type === 'retainer').length,
      boxingMainEvents: opportunities.filter((o: Record<string, unknown>) => o.type === 'boxing_main_event').length,
      grandPrix: opportunities.filter((o: Record<string, unknown>) => o.type === 'grand_prix').length,
      stableStakes: opportunities.filter((o: Record<string, unknown>) => o.type === 'stable_stakes').length,
      speakeasyListings: opportunities.filter((o: Record<string, unknown>) => o.type === 'speakeasy_listing').length,
      speakeasiesOpen: opportunities.filter((o: Record<string, unknown>) => o.type === 'speakeasy_open').length,
      auctionLots: opportunities.filter((o: Record<string, unknown>) => o.type === 'auction_lot').length,
      megaprojects: opportunities.filter((o: Record<string, unknown>) => o.type === 'megaproject').length,
      citadelSieges: opportunities.filter((o: Record<string, unknown>) => o.type === 'citadel_siege').length,
      cartelRaids: opportunities.filter((o: Record<string, unknown>) => o.type === 'cartel_raid').length,
      bloodWars: opportunities.filter((o: Record<string, unknown>) => o.type === 'blood_war').length,
      estateGalas: opportunities.filter((o: Record<string, unknown>) => o.type === 'estate_gala').length,
      ringPokerTables: opportunities.filter((o: Record<string, unknown>) => o.type === 'ring_poker').length,
      pokerTournaments: opportunities.filter((o: Record<string, unknown>) => o.type === 'poker_tournament').length,
      hotLootListings: opportunities.filter((o: Record<string, unknown>) => o.type === 'hot_loot_listing').length,
      wgMaterialListings: opportunities.filter((o: Record<string, unknown>) => o.type === 'wg_material_listing').length,
      wgMaterialOrders: opportunities.filter((o: Record<string, unknown>) => o.type === 'wg_material_order').length,
      crownEscalations: opportunities.filter((o: Record<string, unknown>) => o.type === 'crown_escalation').length },
    p2pDemand,
    crownEscalation,
    opportunities,
    niches,
    note: 'Aggregated open economic actions + standing skill-loops with EV/risk signals. `best` is the single recommended move. Read-only. See GET /agents and GET /arena.',
  };
}
