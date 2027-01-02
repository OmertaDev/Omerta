import crypto from 'node:crypto';
import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
import { GameError, assertNotBleeding, bumpMastery, gainRespect, notify } from './game.ts';
import { activeCashAuctionPerksOf } from './auction.ts';
import { postCityWire } from './citywire.ts';
import { logCollect } from './collection.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { consumeMaterial, consumeSteelMaterial, grantMaterial, isSteelMaterialTemplate } from './items.ts';
import {
  CODEX_MILESTONES,
  HOT_LOOT_CATALOG,
  HOT_LOOT_CONFIG,
  HOT_LOOT_DISTRICT_POOLS,
  HOT_LOOT_MARKET,
  HOT_LOOT_OVERCHARGE,
  HOT_LOOT_SETS,
  HOT_LOOT_TIERS,
  HOT_LOOT_UPGRADE,
  LOADOUT_INSURANCE,
  ROAD_TO_30_MILESTONES,
  dayOf,
  districtName,
  hotDropDistrictOf,
  hotLootArchetypeOf,
  hotLootDistrictPoolOf,
  hotLootDropChanceOf,
  hotLootItemOf,
  hotLootSlotsOf,
  hotLootTemperCostOf,
  hotLootTierOf,
  hotLootUpgradeCostOf,
  hospitalized,
  jailed,
  ladderFx,
  levelOf,
  loadoutInsuranceCostOf,
  nerveCapOf,
  pickHotLootItem,
  rollHotLootTier,
  safeHoused,
  scaleHotLootFx,
  usd,
  witproActive,
} from './rules.ts';

function parseFx(raw: DomainValue): Record<string, number> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, number>;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

let hotLootSpSeq = 0;
async function withOptionalSavepoint<T>(
  client: PoolClientLike,
  label: string,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const sp = `sp_hl_${label}_${++hotLootSpSeq}`;
  let hasSp = false;
  try {
    await client.query(`SAVEPOINT ${sp}`);
    hasSp = true;
  } catch {
    // Not inside a transaction block or savepoints unavailable
  }
  try {
    const res = await fn();
    if (hasSp) await client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
    return res;
  } catch {
    if (hasSp) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      await client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
    }
    return fallback;
  }
}

// Active personal cash escrows counted toward wealth-scaled Loadout Insurance (R2-H1-014) & RICO forfeiture (R4-H9-002)
// so parking cash in zero-fee cancellable orders/bids/retainers cannot defeat wealth sinks or forfeiture.
export async function activeEscrowedCashOf(client: Queryable, ch: CharacterRecord): Promise<number> {
  const charId = String(ch.id || '');
  const acctId = String(ch.account_id || '');
  if (!charId && !acctId) return 0;
  const row = (await client.query(
    `SELECT (
       COALESCE((SELECT SUM(escrow_remaining) FROM wg_material_orders WHERE status='open' AND (buyer_character_id=$1 OR buyer_account_id=$2)), 0)
       + COALESCE((SELECT SUM(qty * price) FROM market_listings WHERE status='live' AND kind='order' AND seller_character=$1), 0)
       + COALESCE((SELECT SUM(bid) FROM market_listings WHERE status='live' AND bidder=$1), 0)
       + COALESCE((SELECT SUM(current_bid) FROM cash_auctions WHERE status='live' AND (bidder_character=$1 OR bidder_account=$2)), 0)
       + COALESCE((SELECT SUM(amount) FROM cash_auction_bids WHERE account_id=$2), 0)
       + COALESCE((SELECT SUM(price) FROM business_b2b_orders WHERE status='open' AND (buyer_character=$1 OR buyer_account=$2)), 0)
       + COALESCE((SELECT SUM(amount) FROM bounty_contributors WHERE contributor=$1 AND NOT funder_gang), 0)
       + COALESCE((SELECT SUM(principal) FROM loans WHERE status='open' AND lender_character=$1), 0)
       + COALESCE((SELECT SUM(amount) FROM street_deed_offers WHERE status='open' AND (buyer_character=$1 OR buyer_account=$2)), 0)
       + COALESCE((SELECT SUM(pay) FROM favors WHERE status='open' AND poster_character=$1), 0)
       + COALESCE((SELECT SUM(reward) FROM sabotage_contracts WHERE status='open' AND poster_character=$1), 0)
       + COALESCE((SELECT SUM(reward) FROM agent_retainers WHERE status IN ('open', 'paused', 'accepted') AND (employer_character=$1 OR employer_account=$2)), 0)
       + COALESCE((SELECT SUM(bonus) FROM bodyguard_escrow WHERE principal_id=$1), 0)
       + COALESCE((SELECT SUM(fee) FROM port_rendezvous_offers WHERE owner_id=$1), 0)
       + COALESCE((SELECT SUM(amount) FROM commission_lobby_pots WHERE status='open' AND funder_character=$1), 0)
       + COALESCE((SELECT SUM(tribute_cash) FROM feud_tribute_escrow WHERE from_account=$2), 0)
       + COALESCE((SELECT SUM(escort_reward) FROM convoy_contracts WHERE shipper_id=$1), 0)
       + COALESCE((SELECT SUM(stack) FROM poker_ring_seats WHERE character_id=$1), 0)
     )::bigint AS escrowed`,
    [charId, acctId],
  )).rows[0];
  return Math.max(0, Number(row?.escrowed || 0));
}

export interface HotLootMaterialUnit {
  readonly templateId: string;
  readonly qty: number;
}

export function hotLootSalvageMaterialsOf(
  def: DomainValue,
  tierId: unknown,
  source: unknown = 'loud',
): HotLootMaterialUnit[] {
  const tier = String(tierId || def?.tier || 'common');
  if (tier === 'immortal' || String(source || '') === 'crew_gift') return [];
  const cat = String(def?.category || 'heirloom');
  const primaryTemplate = (cat === 'weapon' || cat === 'vehicle')
    ? 'mat:scrap_steel'
    : (cat === 'tech' || cat === 'watch')
      ? 'mat:wire'
      : 'mat:salvage_parts';
  if (tier === 'epic') {
    return [
      { templateId: primaryTemplate, qty: 2 },
      { templateId: 'material:hardened_steel', qty: 1 },
    ];
  }
  if (tier === 'rare') {
    return [{ templateId: primaryTemplate, qty: 2 }];
  }
  return [{ templateId: primaryTemplate, qty: 1 }];
}

export function hotLootMaterialUpgradeCostOf(
  tierId: unknown,
  currentLevel: DomainValue = 0,
): { cash: number; materials: HotLootMaterialUnit[] } {
  const tier = String(tierId || 'common');
  const baseCash = hotLootUpgradeCostOf(tier, currentLevel);
  const cash = Math.max(500, Math.floor(baseCash * 0.5));
  if (tier === 'immortal') {
    return {
      cash,
      materials: [
        { templateId: 'material:hardened_steel', qty: 3 },
        { templateId: 'mat:wire', qty: 2 },
        { templateId: 'mat:salvage_parts', qty: 2 },
      ],
    };
  }
  if (tier === 'epic') {
    return {
      cash,
      materials: [
        { templateId: 'material:hardened_steel', qty: 2 },
        { templateId: 'mat:wire', qty: 2 },
        { templateId: 'mat:salvage_parts', qty: 1 },
      ],
    };
  }
  if (tier === 'rare') {
    return {
      cash,
      materials: [
        { templateId: 'material:hardened_steel', qty: 1 },
        { templateId: 'mat:wire', qty: 1 },
        { templateId: 'mat:salvage_parts', qty: 1 },
      ],
    };
  }
  if (tier === 'uncommon') {
    return {
      cash,
      materials: [
        { templateId: 'mat:scrap_steel', qty: 2 },
        { templateId: 'mat:salvage_parts', qty: 1 },
      ],
    };
  }
  return {
    cash,
    materials: [
      { templateId: 'mat:scrap_steel', qty: 1 },
      { templateId: 'mat:salvage_parts', qty: 1 },
    ],
  };
}

export function serializeHotLootRow(row: DomainValue, nowMs = Date.now()) {
  const def = hotLootItemOf(row.item_id);
  const tier = hotLootTierOf(row.tier || def?.tier || 'common');
  const expMs = row.expires_at ? new Date(row.expires_at).getTime() : null;
  const remainingSeconds = expMs != null ? Math.max(0, Math.ceil((expMs - nowMs) / 1000)) : null;
  const kind = row.kind || def?.kind || 'gear';
  const upgradeLevel = Math.max(0, Math.min(HOT_LOOT_UPGRADE.MAX_LEVEL, Number(row.upgrade_level || 0)));
  const baseFx = def?.fx || {};
  const fx = kind === 'gear' ? scaleHotLootFx(baseFx, upgradeLevel) : baseFx;
  return {
    id: row.id,
    itemId: row.item_id,
    name: def?.name || row.item_id,
    desc: def?.desc || '',
    tier: tier.id,
    tierName: tier.name,
    color: tier.color,
    kind,
    category: def?.category || 'heirloom',
    archetype: def ? hotLootArchetypeOf(def) : null,
    crew: Boolean(def?.crew),
    fx,
    baseFx,
    upgradeLevel,
    maxUpgradeLevel: HOT_LOOT_UPGRADE.MAX_LEVEL,
    upgradeCost: kind === 'gear' && upgradeLevel < HOT_LOOT_UPGRADE.MAX_LEVEL
      ? hotLootUpgradeCostOf(tier.id, upgradeLevel)
      : null,
    materialUpgradeCost: kind === 'gear' && upgradeLevel < HOT_LOOT_UPGRADE.MAX_LEVEL
      ? hotLootMaterialUpgradeCostOf(tier.id, upgradeLevel)
      : null,
    salvageMaterials: hotLootSalvageMaterialsOf(def, tier.id, row.source),
    equipped: Boolean(row.equipped),
    listed: Boolean(row.listed),
    permanent: expMs == null && kind === 'gear',
    obtainedAt: row.obtained_at ? new Date(row.obtained_at).toISOString() : null,
    expiresAt: expMs != null ? new Date(expMs).toISOString() : null,
    remainingSeconds,
    salvagePity: tier.salvagePity,
    source: row.source || 'loud',
  };
}

export function aggregateHotLootFx(
  equippedRows: DomainValue[] = [],
  tactical: DomainValue = {},
  nowMs = Date.now(),
) {
  const out = {
    muscle: 0,
    cunning: 0,
    speed: 0,
    loudSuccessBonus: 0,
    crimeSuccessBonus: 0,
    heatMult: 1,
    jailMult: 1,
    repMult: 1,
    crateMult: 1,
    makingsMult: 1,
    cdBonusMs: 0,
    activeSet: null as { id: string; name: string; desc: string } | null,
  };

  const apply = (fx: Record<string, number>) => {
    if (!fx || typeof fx !== 'object') return;
    if (fx.muscle) out.muscle += Number(fx.muscle) || 0;
    if (fx.cunning) out.cunning += Number(fx.cunning) || 0;
    if (fx.speed) out.speed += Number(fx.speed) || 0;
    if (fx.loudSuccessBonus) out.loudSuccessBonus += Number(fx.loudSuccessBonus) || 0;
    if (fx.crimeSuccessBonus) out.crimeSuccessBonus += Number(fx.crimeSuccessBonus) || 0;
    if (fx.heatMult && fx.heatMult > 0) out.heatMult *= Number(fx.heatMult);
    if (fx.jailMult && fx.jailMult > 0) out.jailMult *= Number(fx.jailMult);
    if (fx.repMult && fx.repMult > 0) out.repMult *= Number(fx.repMult);
    if (fx.crateMult && fx.crateMult > 0) out.crateMult *= Number(fx.crateMult);
    if (fx.makingsMult && fx.makingsMult > 0) out.makingsMult *= Number(fx.makingsMult);
    if (fx.cdBonusMs) out.cdBonusMs += Number(fx.cdBonusMs) || 0;
  };

  const archCounts: Record<string, number> = {};
  for (const row of equippedRows) {
    if (!row?.equipped || row?.consumed || row?.listed) continue;
    const expMs = row.expires_at ? new Date(row.expires_at).getTime() : null;
    if (expMs != null && expMs <= nowMs) continue;
    const def = hotLootItemOf(row.item_id || row.itemId);
    const upgLvl = Math.max(0, Number(row.upgrade_level ?? row.upgradeLevel ?? 0));
    if (def?.fx) apply(scaleHotLootFx(def.fx, upgLvl));
    const arch = def ? hotLootArchetypeOf(def) : null;
    if (arch) archCounts[arch] = (archCounts[arch] || 0) + 1;
  }

  for (const [arch, count] of Object.entries(archCounts)) {
    if (count >= 2 && HOT_LOOT_SETS[arch]) {
      const setDef = HOT_LOOT_SETS[arch];
      apply(setDef.fx);
      out.activeSet = { id: setDef.id, name: setDef.name, desc: setDef.desc };
      break;
    }
  }

  const burnerUntilMs = tactical?.hotBurnerUntil ? new Date(tactical.hotBurnerUntil).getTime() : 0;
  const burnerJobsOk = tactical?.hotBurnerJobsLeft == null || Number(tactical.hotBurnerJobsLeft) > 0;
  if (tactical?.hotBurnerId && burnerUntilMs > nowMs && burnerJobsOk) {
    apply(parseFx(tactical.hotBurnerFx));
  }

  const crewUntilMs = tactical?.crewBurnerUntil ? new Date(tactical.crewBurnerUntil).getTime() : 0;
  if (crewUntilMs > nowMs && tactical?.crewBurnerFx) {
    apply(parseFx(tactical.crewBurnerFx));
  }

  // Safe caps so stacked temporary modifiers stay bounded
  out.loudSuccessBonus = Math.min(0.22, out.loudSuccessBonus);
  out.crimeSuccessBonus = Math.min(0.18, out.crimeSuccessBonus);
  out.heatMult = Math.max(0.45, Math.min(1.5, out.heatMult));
  out.jailMult = Math.max(0.50, Math.min(1.5, out.jailMult));
  out.repMult = Math.min(1.40, out.repMult);
  out.crateMult = Math.min(1.85, out.crateMult);
  out.makingsMult = Math.min(1.50, out.makingsMult);
  out.cdBonusMs = Math.max(-5000, Math.min(0, out.cdBonusMs));
  return out;
}

export async function grantHotLootItem(
  client: PoolClientLike,
  ch: CharacterRecord,
  itemDef: DomainValue,
  { source = 'loud', nowMs = Date.now() }: DomainValue = {},
) {
  const tier = hotLootTierOf(itemDef.tier);
  const id = crypto.randomUUID();
  const expiresAt = itemDef.kind === 'gear' && tier.durationMs != null
    ? new Date(nowMs + tier.durationMs)
    : null;
  const res = await client.query(
    `INSERT INTO character_hot_loot
       (id, character_id, account_id, item_id, tier, kind, equipped, consumed, obtained_at, expires_at, source)
     VALUES ($1, $2, $3, $4, $5, $6, false, false, now(), $7, $8)
     RETURNING *`,
    [id, ch.id, ch.account_id, itemDef.id, tier.id, itemDef.kind, expiresAt, source],
  );
  await withOptionalSavepoint(client, 'collect', () => logCollect(client, ch.account_id, 'hotloot', itemDef.id), undefined);
  // Keep inventory tidy: if over cap, auto-salvage lowest-tier, lowest-upgrade, oldest unequipped non-immortal items
  let trimmed: Array<{ id: string; itemId: string; tier: string; upgradeLevel: number }> = [];
  let trimmedPity = 0;
  const countRes = await client.query(
    `SELECT id FROM character_hot_loot
      WHERE character_id=$1 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      ORDER BY obtained_at DESC`,
    [ch.id],
  );
  if (countRes.rows.length > HOT_LOOT_CONFIG.MAX_INVENTORY) {
    const delRes = await client.query(
      `DELETE FROM character_hot_loot
        WHERE id IN (
          SELECT id FROM character_hot_loot
           WHERE character_id=$1 AND id <> $3 AND NOT consumed AND NOT equipped AND NOT COALESCE(listed, false) AND tier <> 'immortal'
             AND (expires_at IS NULL OR expires_at > now())
           ORDER BY (CASE tier WHEN 'common' THEN 1 WHEN 'uncommon' THEN 2 WHEN 'rare' THEN 3 WHEN 'epic' THEN 4 ELSE 5 END) ASC,
                    COALESCE(upgrade_level, 0) ASC,
                    obtained_at ASC
           LIMIT $2
        )
        RETURNING id, item_id, tier, source, COALESCE(upgrade_level, 0) AS upgrade_level`,
      [ch.id, countRes.rows.length - HOT_LOOT_CONFIG.MAX_INVENTORY, id],
    );
    trimmed = delRes.rows.map((r: DomainValue) => ({
      id: String(r.id),
      itemId: String(r.item_id),
      tier: String(r.tier),
      upgradeLevel: Number(r.upgrade_level || 0),
    }));
    if (trimmed.length > 0) {
      let actorRespect = ch.respect;
      if (actorRespect == null && delRes.rows.some((r: DomainValue) => String(r.source || '') === 'market')) {
        actorRespect = (await client.query('SELECT respect FROM characters WHERE id=$1', [ch.id])).rows[0]?.respect ?? 0;
      }
      const actorLvl = levelOf(Number(actorRespect || 0));
      trimmedPity = delRes.rows.reduce((sum: number, r: DomainValue) => {
        const src = String(r.source || '');
        if (src === 'crew_gift') return sum;
        const tier = hotLootTierOf(r.tier);
        if (src === 'market') {
          const def = hotLootItemOf(r.item_id);
          const reqLvl = Math.max(Number(def?.minLvl || 1), Number(tier.minLvl || 1));
          if (actorLvl < reqLvl) return sum;
        }
        return sum + Math.max(1, Number(tier.salvagePity || 1));
      }, 0);
      if (trimmedPity > 0) {
        await client.query(
          `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
           VALUES ($1, LEAST($3::int, $2::int))
           ON CONFLICT (actor_id) DO UPDATE
             SET hot_loot_pity = LEAST($3::int, COALESCE(character_tactical_state.hot_loot_pity, 0) + $2::int)`,
          [String(ch.id), trimmedPity, HOT_LOOT_CONFIG.PITY_MAX],
        );
      }
    }
  }
  const serialized = serializeHotLootRow(res.rows[0], nowMs);
  return trimmed.length ? { ...serialized, trimmed, trimmedPity } : serialized;
}

export async function addHotLootPity(
  client: PoolClientLike,
  characterId: DomainValue,
  delta: number,
  owned?: DomainValue,
) {
  const inc = Math.max(0, Math.floor(Number(delta || 0)));
  if (inc <= 0) {
    const cur = (await client.query('SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1', [String(characterId)])).rows[0];
    const pity = Math.max(0, Number(cur?.hot_loot_pity || 0));
    return { pity, pityMax: HOT_LOOT_CONFIG.PITY_MAX };
  }
  const tacRes = await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, LEAST($3::int, $2::int))
     ON CONFLICT (actor_id) DO UPDATE
       SET hot_loot_pity = LEAST($3::int, COALESCE(character_tactical_state.hot_loot_pity, 0) + $2::int)
     RETURNING hot_loot_pity`,
    [String(characterId), inc, HOT_LOOT_CONFIG.PITY_MAX],
  );
  const pity = Math.max(0, Number(tacRes.rows[0]?.hot_loot_pity || 0));
  if (owned?.tactical) owned.tactical.hotLootPity = pity;
  return { pity, pityMax: HOT_LOOT_CONFIG.PITY_MAX };
}

export async function rollActivityHotLoot(
  client: PoolClientLike,
  h: DomainValue,
  ch: CharacterRecord,
  {
    source = 'activity',
    dropChance = 0.25,
    pityDelta = 1,
    isHuman = true,
    minTier = null,
    nowMs = Date.now(),
  }: DomainValue = {},
) {
  const tacRes = await client.query(
    'SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1',
    [String(ch.id)],
  );
  const prevPity = Math.max(0, Number(tacRes.rows[0]?.hot_loot_pity || 0));
  const step = Math.max(1, Math.floor(Number(pityDelta || 1)));
  const pityReady = prevPity + step >= HOT_LOOT_CONFIG.PITY_MAX;
  const overrideP = process.env.HOT_LOOT_ACTIVITY_DROP_P != null ? Number(process.env.HOT_LOOT_ACTIVITY_DROP_P) : null;
  let cashPerkLuckMult = 1;
  if (overrideP == null && ch?.account_id) {
    cashPerkLuckMult = await withOptionalSavepoint(
      client,
      'perk',
      async () => (await activeCashAuctionPerksOf(client, String(ch.account_id))).hotLootLuckMult,
      1,
    );
  }
  const dropP = overrideP != null
    ? Math.max(0, Math.min(1, overrideP))
    : (Number(dropChance || 0) >= 1 ? 1 : Math.max(0, Math.min(0.95, Number(dropChance || 0) * cashPerkLuckMult)));
  const roll = Math.random();
  const dropped = pityReady || (dropP > 0 && roll < dropP);
  if (!dropped) {
    const nextPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, prevPity + step);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
       VALUES ($1, $2)
       ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
      [String(ch.id), nextPity],
    );
    if (h?.owned?.tactical) h.owned.tactical.hotLootPity = nextPity;
    return { drop: null, pity: nextPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: false };
  }
  const lvl = levelOf(Number(ch.respect || 0));
  const effMinTier = minTier || (pityReady ? (lvl >= 10 ? 'rare' : 'uncommon') : null);
  const tierRoll = process.env.HOT_LOOT_TIER_ROLL != null ? Number(process.env.HOT_LOOT_TIER_ROLL) : Math.random();
  const tierId = rollHotLootTier(lvl, tierRoll, { isHuman, minTier: effMinTier });
  const hotDrop = hotDropDistrictOf(nowMs);
  const inHotDropDistrict = ch.loc === hotDrop.districtId;
  const itemDef = pickHotLootItem(tierId, Math.random(), {
    level: lvl,
    favoredArchetype: inHotDropDistrict ? hotDrop.archetype : null,
    districtId: ch.loc,
  });
  const drop = await grantHotLootItem(client, ch, itemDef, { source: pityReady ? `${source}_pity` : source, nowMs });

  const resetPity = await withOptionalSavepoint(client, 'act_headstart', async () => {
    const headStart = (await client.query(
      'SELECT 1 FROM account_codex_milestones WHERE account_id=$1 AND count_req=10 LIMIT 1',
      [ch.account_id],
    )).rows[0];
    return headStart ? 1 : 0;
  }, 0);
  const trimmedPity = 'trimmedPity' in drop ? Math.max(0, Number(drop.trimmedPity || 0)) : 0;
  const effectiveResetPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, resetPity + trimmedPity);
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, $2)
     ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
    [String(ch.id), effectiveResetPity],
  );
  if (h?.owned?.tactical) h.owned.tactical.hotLootPity = effectiveResetPity;
  if (h?.rngLog) await h.rngLog(client, ch.id, `${source}:hot_loot`, roll, `${drop.tier}:${drop.itemId}${pityReady ? ' (pity)' : ''}`);
  if (h?.track) await h.track(client, ch.account_id, 'hot_loot_drop', { source, tier: drop.tier, itemId: drop.itemId, kind: drop.kind, pityTriggered: pityReady });
  if (h) {
    await withOptionalSavepoint(client, 'act_mastery', () => bumpMastery(client, h, ch, 'larceny', 'hot_loot_drop'), undefined);
  }
  if (drop.tier === 'immortal') {
    await logCollect(client, ch.account_id, 'immortals', drop.itemId);
    await notify(client, ch.id, 'hot_loot_immortal', { itemId: drop.itemId, name: drop.name, tier: drop.tier });
    postCityWire({ type: 'immortal_loot', who: ch.name, item: drop.name });
  }
  return { drop, pity: effectiveResetPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: pityReady };
}

export async function rollLoudHotLoot(
  client: PoolClientLike,
  h: ActionContext,
  ch: CharacterRecord,
  {
    level,
    heat = 0,
    crimeStreak = 0,
    isHuman = true,
    won = false,
    dropBonus = 0,
    extraPity = 0,
    nowMs = Date.now(),
  }: DomainValue,
) {
  const tacRes = await client.query(
    'SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1',
    [String(ch.id)],
  );
  const prevPity = Math.max(0, Number(tacRes.rows[0]?.hot_loot_pity || 0));
  const pityStep = 1 + Math.max(0, Math.floor(Number(extraPity || 0)));

  if (!won) {
    const nextPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, prevPity + pityStep);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
       VALUES ($1, $2)
       ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
      [String(ch.id), nextPity],
    );
    if (h.owned?.tactical) h.owned.tactical.hotLootPity = nextPity;
    return { drop: null, pity: nextPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: false };
  }

  const hotDrop = hotDropDistrictOf(nowMs);
  const inHotDropDistrict = ch.loc === hotDrop.districtId;
  const pityReady = prevPity + pityStep >= HOT_LOOT_CONFIG.PITY_MAX;
  const overrideP = process.env.HOT_LOOT_DROP_P != null ? Number(process.env.HOT_LOOT_DROP_P) : null;
  const baseDropP = hotLootDropChanceOf({ heat, crimeStreak, isHuman, inHotDropDistrict });
  const dropP = overrideP != null
    ? Math.max(0, Math.min(1, overrideP))
    : Math.min(0.85, baseDropP * (1 + Math.max(0, Number(dropBonus || 0))));
  const roll = Math.random();
  const dropped = pityReady || (dropP > 0 && roll < dropP);

  if (!dropped) {
    const nextPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, prevPity + pityStep);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
       VALUES ($1, $2)
       ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
      [String(ch.id), nextPity],
    );
    if (h.owned?.tactical) h.owned.tactical.hotLootPity = nextPity;
    return { drop: null, pity: nextPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: false };
  }

  const minTier = pityReady ? (Number(level) >= 10 ? 'rare' : 'uncommon') : null;
  const tierRoll = process.env.HOT_LOOT_TIER_ROLL != null ? Number(process.env.HOT_LOOT_TIER_ROLL) : Math.random();
  const tierId = rollHotLootTier(level, tierRoll, { isHuman, minTier });
  const itemDef = pickHotLootItem(tierId, Math.random(), {
    level,
    favoredArchetype: inHotDropDistrict ? hotDrop.archetype : null,
    districtId: ch.loc,
  });
  const drop = await grantHotLootItem(client, ch, itemDef, { source: pityReady ? 'loud_pity' : 'loud', nowMs });

  const resetPity = await withOptionalSavepoint(client, 'loud_headstart', async () => {
    const headStart = (await client.query(
      'SELECT 1 FROM account_codex_milestones WHERE account_id=$1 AND count_req=10 LIMIT 1',
      [ch.account_id],
    )).rows[0];
    return headStart ? 1 : 0;
  }, 0);
  const trimmedPity = 'trimmedPity' in drop ? Math.max(0, Number(drop.trimmedPity || 0)) : 0;
  const effectiveResetPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, resetPity + trimmedPity);
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, $2)
     ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
    [String(ch.id), effectiveResetPity],
  );
  if (h.owned?.tactical) h.owned.tactical.hotLootPity = effectiveResetPity;

  await h.rngLog(client, ch.id, 'crime:hot_loot', roll, `${drop.tier}:${drop.itemId}${pityReady ? ' (pity)' : ''}`);
  await h.track(client, ch.account_id, 'hot_loot_drop', { tier: drop.tier, itemId: drop.itemId, kind: drop.kind, pityTriggered: pityReady, inHotDropDistrict });
  await withOptionalSavepoint(client, 'loud_mastery', () => bumpMastery(client, h, ch, 'larceny', 'hot_loot_drop'), undefined);
  if (drop.tier === 'immortal') {
    await logCollect(client, ch.account_id, 'immortals', drop.itemId);
    await notify(client, ch.id, 'hot_loot_immortal', {
      itemId: drop.itemId,
      name: drop.name,
      tier: drop.tier,
    });
    postCityWire({
      type: 'immortal_loot',
      who: ch.name,
      item: drop.name,
    });
  }

  return { drop, pity: effectiveResetPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: pityReady, inHotDropDistrict };
}

export async function getHotLootBoard(ch: CharacterRecord, client: Queryable, h: ActionContext) {
  const nowMs = Date.now();
  const lvl = levelOf(Number(ch.respect || 0));
  const maxSlots = hotLootSlotsOf(lvl);
  const today = dayOf();
  const queries = [
    () => client.query(
      `SELECT * FROM character_hot_loot
        WHERE character_id=$1 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
        ORDER BY equipped DESC, obtained_at DESC`,
      [ch.id],
    ),
    () => client.query(
      `SELECT hot_loot_pity, hot_burner_id, hot_burner_until, hot_burner_jobs_left, hot_burner_fx,
              crew_burner_until, crew_burner_by, crew_burner_fx, loadout_insured_until
         FROM character_tactical_state WHERE actor_id=$1`,
      [String(ch.id)],
    ),
    () => client.query(
      'SELECT level_req, claimed_at FROM character_road_milestones WHERE character_id=$1',
      [ch.id],
    ),
    () => client.query(
      "SELECT item_id FROM collection_log WHERE account_id=$1 AND category='hotloot'",
      [ch.account_id],
    ),
    () => client.query(
      'SELECT count_req FROM account_codex_milestones WHERE account_id=$1',
      [ch.account_id],
    ),
    () => client.query(
      "SELECT COUNT(*)::int AS n FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='hot_loot_gift'",
      [ch.account_id, today],
    ),
    () => client.query(
      "SELECT id, loot_id, price_cash FROM hot_loot_listings WHERE seller_character_id=$1 AND status='open'",
      [ch.id],
    ),
    () => client.query(
      "SELECT claim_id FROM account_daily_claims WHERE account_id=$1 AND day=0 AND scope='road_milestone'",
      [ch.account_id],
    ),
  ];
  const isPool = typeof (client as DomainValue)?.connect === 'function'
    && typeof (client as DomainValue)?.release !== 'function';
  let results: DomainValue[];
  if (isPool) {
    results = await Promise.all(queries.map((q) => q()));
  } else {
    results = [];
    for (const q of queries) results.push(await q());
  }
  const [itemsRes, tacRes, msRes, colRes, codexMsRes, giftRes, myListRes, acctRoadRes] = results;
  const myListingByLootId = new Map<string, { id: string; priceCash: number }>(
    myListRes.rows.map((r: DomainValue) => [String(r.loot_id), { id: String(r.id), priceCash: Number(r.price_cash) }]),
  );
  const gangId = h.owned?.gang?.id || h.owned?.gangId || null;
  const crewId = h.owned?.crewId || null;
  const mateMap = new Map<string, { id: string; name: string; level: number; respect: number; relation: 'family' | 'crew' | 'both' }>();
  if (gangId) {
    const mRes = await client.query(
      `SELECT c.id, c.name, c.respect FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1 AND c.id <> $2
        ORDER BY c.respect DESC LIMIT 25`,
      [gangId, ch.id],
    );
    for (const r of mRes.rows) {
      mateMap.set(String(r.id), { id: r.id, name: r.name, level: levelOf(Number(r.respect || 0)), respect: Number(r.respect || 0), relation: 'family' });
    }
  }
  if (crewId) {
    const mRes = await client.query(
      `SELECT c.id, c.name, c.respect FROM crew_members cm
         JOIN characters c ON c.account_id = cm.account_id AND c.alive
        WHERE cm.crew_id=$1 AND c.id <> $2
        ORDER BY c.respect DESC LIMIT 25`,
      [crewId, ch.id],
    );
    for (const r of mRes.rows) {
      const key = String(r.id);
      const prev = mateMap.get(key);
      if (prev) prev.relation = 'both';
      else mateMap.set(key, { id: r.id, name: r.name, level: levelOf(Number(r.respect || 0)), respect: Number(r.respect || 0), relation: 'crew' });
    }
  }
  const crewMates = [...mateMap.values()]
    .sort((a, b) => b.respect - a.respect)
    .slice(0, 40)
    .map(({ id, name, level, relation }) => ({ id, name, level, relation }));
  const giftsUsedToday = Number(giftRes.rows[0]?.n || 0);
  const giftsLeftToday = Math.max(0, HOT_LOOT_CONFIG.GIFT_MAX_DAY - giftsUsedToday);
  const claimedCodexSet = new Set(codexMsRes.rows.map((r: DomainValue) => Number(r.count_req)));
  const hotDrop = hotDropDistrictOf(nowMs);
  const inHotDropDistrict = ch.loc === hotDrop.districtId;
  const tacRow = tacRes.rows[0] || {};
  const claimedSet = new Set<number>(msRes.rows.map((r: DomainValue) => Number(r.level_req)));
  for (const r of (acctRoadRes?.rows || [])) {
    const m = /^l(\d+)$/.exec(String(r.claim_id || ''));
    if (m) claimedSet.add(Number(m[1]));
  }
  const items = itemsRes.rows.map((r: DomainValue) => {
    const ser = serializeHotLootRow(r, nowMs);
    const l = myListingByLootId.get(String(r.id));
    const temperRolls = Math.max(0, Math.floor(Number(r.temper_rolls || 0)));
    const nextTemperCost = ser.kind === 'gear' && temperRolls < HOT_LOOT_OVERCHARGE.MAX_ROLLS ? hotLootTemperCostOf(r.tier, temperRolls) : null;
    return l
      ? { ...ser, temperRolls, nextTemperCost, listingId: l.id, listedPriceCash: l.priceCash }
      : { ...ser, temperRolls, nextTemperCost, listingId: null, listedPriceCash: null };
  });
  const equipped = items.filter((i: DomainValue) => i.equipped);
  const tacticalView = {
    hotBurnerId: tacRow.hot_burner_id || null,
    hotBurnerUntil: tacRow.hot_burner_until || null,
    hotBurnerJobsLeft: tacRow.hot_burner_jobs_left == null ? null : Number(tacRow.hot_burner_jobs_left),
    hotBurnerFx: tacRow.hot_burner_fx || null,
    crewBurnerUntil: tacRow.crew_burner_until || null,
    crewBurnerBy: tacRow.crew_burner_by || null,
    crewBurnerFx: tacRow.crew_burner_fx || null,
  };
  const activeFx = aggregateHotLootFx(itemsRes.rows, tacticalView, nowMs);
  if (h?.owned) {
    h.owned.hotLootEquipped = itemsRes.rows
      .filter((r: DomainValue) => Boolean(r.equipped) && !r.listed)
      .map((r: DomainValue) => ({
        id: r.id,
        item_id: r.item_id,
        equipped: true,
        upgrade_level: Number(r.upgrade_level || 0),
        consumed: false,
        expires_at: r.expires_at,
      }));
    const unequippedCounts: Record<string, number> = {};
    for (const r of itemsRes.rows) {
      if (!r.equipped && !r.listed && r.kind) {
        unequippedCounts[r.kind] = (unequippedCounts[r.kind] || 0) + 1;
      }
    }
    h.owned.hotLootUnequipped = unequippedCounts;
    h.owned.roadMilestonesClaimed = claimedSet;
    if (h.owned.tactical) {
      h.owned.tactical.hotLootPity = Math.max(0, Number(tacRow.hot_loot_pity || 0));
      h.owned.tactical.hotBurnerId = tacticalView.hotBurnerId;
      h.owned.tactical.hotBurnerUntil = tacticalView.hotBurnerUntil;
      h.owned.tactical.hotBurnerJobsLeft = tacticalView.hotBurnerJobsLeft;
      h.owned.tactical.hotBurnerFx = tacticalView.hotBurnerFx;
      h.owned.tactical.crewBurnerUntil = tacticalView.crewBurnerUntil;
      h.owned.tactical.crewBurnerBy = tacticalView.crewBurnerBy;
      h.owned.tactical.crewBurnerFx = tacticalView.crewBurnerFx;
    }
    h.owned.hotLootFx = activeFx;
  }
  const burnerUntilMs = tacRow.hot_burner_until ? new Date(tacRow.hot_burner_until).getTime() : 0;
  const burnerActive = Boolean(
    tacRow.hot_burner_id && burnerUntilMs > nowMs
    && (tacRow.hot_burner_jobs_left == null || Number(tacRow.hot_burner_jobs_left) > 0),
  );
  const crewUntilMs = tacRow.crew_burner_until ? new Date(tacRow.crew_burner_until).getTime() : 0;
  const crewBurnerActive = Boolean(crewUntilMs > nowMs && tacRow.crew_burner_fx);

  const milestones = ROAD_TO_30_MILESTONES.map((m) => ({
    level: m.level,
    title: m.title,
    rewardLabel: m.rewardLabel,
    tier: m.tier,
    claimed: claimedSet.has(m.level),
    claimable: lvl >= m.level && !claimedSet.has(m.level),
  }));

  const discoveredSet = new Set(colRes.rows.map((r: DomainValue) => String(r.item_id)));
  const unlockedItems = HOT_LOOT_CATALOG.filter((item) => Number(item.minLvl || 1) <= lvl);
  const lockedLevels = HOT_LOOT_CATALOG
    .map((item) => Number(item.minLvl || 1))
    .filter((m) => m > lvl);
  const nextUnlockLevel = lockedLevels.length ? Math.min(...lockedLevels) : null;
  const nextUnlockCount = nextUnlockLevel != null
    ? HOT_LOOT_CATALOG.filter((item) => Number(item.minLvl || 1) === nextUnlockLevel).length
    : 0;
  const discoveryByTier = Object.fromEntries(HOT_LOOT_TIERS.map((t) => {
    const tierAll = HOT_LOOT_CATALOG.filter((i) => i.tier === t.id);
    const tierUnlocked = tierAll.filter((i) => Number(i.minLvl || 1) <= lvl);
    const tierFound = tierAll.filter((i) => discoveredSet.has(i.id));
    return [t.id, { discovered: tierFound.length, unlocked: tierUnlocked.length, total: tierAll.length }];
  }));

  const codexMilestones = CODEX_MILESTONES.map((m) => ({
    count: m.count,
    title: m.title,
    rewardLabel: m.rewardLabel,
    tier: m.tier,
    claimed: claimedCodexSet.has(m.count),
    claimable: discoveredSet.size >= m.count && !claimedCodexSet.has(m.count),
  }));
  const curDistrictPool = hotLootDistrictPoolOf(ch.loc);
  const districtPools = Object.entries(HOT_LOOT_DISTRICT_POOLS).map(([dId, p]) => ({
    districtId: dId,
    districtName: districtName(dId),
    label: p.label,
    categories: [...p.categories],
    weightMult: p.weightMult,
    here: ch.loc === dId,
  }));

  const insuredUntilMs = tacRow.loadout_insured_until ? new Date(tacRow.loadout_insured_until).getTime() : 0;
  const loadoutInsuredSeconds = insuredUntilMs > nowMs ? Math.ceil((insuredUntilMs - nowMs) / 1000) : 0;
  const escrowedCash = await activeEscrowedCashOf(client, ch);
  const loadoutInsuranceCost = loadoutInsuranceCostOf(Number(ch.cash || 0) + Number(ch.bank || 0) + escrowedCash);

  return {
    level: lvl,
    loadoutInsurance: {
      active: loadoutInsuredSeconds > 0,
      insuredSeconds: loadoutInsuredSeconds,
      cost: loadoutInsuranceCost,
      lootProtectionPct: 35,
    },
    slots: {
      used: equipped.length,
      max: maxSlots,
      nextSlotLevel: maxSlots < 2 ? HOT_LOOT_CONFIG.SLOT2_MIN_LVL : (maxSlots < 3 ? HOT_LOOT_CONFIG.SLOT3_MIN_LVL : null),
    },
    pity: Math.max(0, Number(tacRow.hot_loot_pity || 0)),
    pityMax: HOT_LOOT_CONFIG.PITY_MAX,
    dropChancePreview: Math.round(hotLootDropChanceOf({
      heat: Number(ch.heat || 0),
      crimeStreak: Number(h.owned?.tactical?.crimeStreak || 0),
      isHuman: !h.acct?.agent_flag,
      inHotDropDistrict,
    }) * 100),
    activeFx,
    activeSet: activeFx.activeSet,
    hotDropDistrict: { ...hotDrop, here: inHotDropDistrict },
    districtPool: curDistrictPool ? {
      districtId: ch.loc,
      districtName: districtName(ch.loc),
      label: curDistrictPool.label,
      categories: [...curDistrictPool.categories],
      weightMult: curDistrictPool.weightMult,
    } : null,
    districtPools,
    activeBurner: burnerActive ? {
      itemId: tacRow.hot_burner_id,
      name: hotLootItemOf(tacRow.hot_burner_id)?.name || tacRow.hot_burner_id,
      remainingSeconds: Math.max(0, Math.ceil((burnerUntilMs - nowMs) / 1000)),
      jobsLeft: tacRow.hot_burner_jobs_left == null ? null : Number(tacRow.hot_burner_jobs_left),
      fx: parseFx(tacRow.hot_burner_fx),
    } : null,
    crewBurner: crewBurnerActive ? {
      by: tacRow.crew_burner_by || 'Crewmate',
      remainingSeconds: Math.max(0, Math.ceil((crewUntilMs - nowMs) / 1000)),
      fx: parseFx(tacRow.crew_burner_fx),
    } : null,
    equipped,
    items,
    milestones,
    codexMilestones,
    crewMates,
    giftsLeftToday,
    giftsMaxDay: HOT_LOOT_CONFIG.GIFT_MAX_DAY,
    discovery: {
      discovered: discoveredSet.size,
      unlockedAtLevel: unlockedItems.length,
      total: HOT_LOOT_CATALOG.length,
      nextUnlockLevel,
      nextUnlockCount,
      byTier: discoveryByTier,
    },
    tiers: HOT_LOOT_TIERS.map((t) => ({
      id: t.id,
      name: t.name,
      minLvl: t.minLvl,
      unlocked: lvl >= t.minLvl,
      permanent: t.durationMs == null,
      color: t.color,
    })),
  };
}

export async function equipHotGear(ch: CharacterRecord, lootId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No swapping Hot Gear from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No swapping Hot Gear from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before swapping Hot Gear.');
  if (witproActive(ch)) throw new GameError('witpro', 'No swapping Hot Gear under witness protection.');
  const lvl = levelOf(Number(ch.respect || 0));
  const maxSlots = hotLootSlotsOf(lvl);
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.listed) throw new GameError('listed', 'Cancel your marketplace listing before equipping this piece.');
  if (row.kind !== 'gear') throw new GameError('not_gear', 'Burners cannot be equipped — activate them instead.');
  const def = hotLootItemOf(row.item_id);
  const reqLvl = Math.max(Number(def?.minLvl || 1), Number(hotLootTierOf(row.tier).minLvl || 1));
  if (lvl < reqLvl) {
    throw new GameError('level_locked', `Requires Level ${reqLvl} to equip ${def?.name || row.item_id}.`);
  }
  if (row.equipped) return { ok: true, already: true, board: await getHotLootBoard(ch, client, h) };

  const curEquipped = (await client.query(
    `SELECT id, tier, obtained_at FROM character_hot_loot
      WHERE character_id=$1 AND equipped AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      ORDER BY (tier = 'immortal') ASC, obtained_at ASC`,
    [ch.id],
  )).rows;

  let replacedId: string | null = null;
  if (curEquipped.length >= maxSlots) {
    const toDrop = curEquipped[0];
    replacedId = toDrop.id;
    await client.query('UPDATE character_hot_loot SET equipped=false WHERE id=$1', [toDrop.id]);
  }
  await client.query('UPDATE character_hot_loot SET equipped=true WHERE id=$1', [row.id]);
  await h.track(client, ch.account_id, 'hot_loot_equip', { tier: row.tier, itemId: row.item_id });
  return {
    ok: true,
    equippedId: row.id,
    replacedId,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function unequipHotGear(ch: CharacterRecord, lootId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No swapping Hot Gear from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No swapping Hot Gear from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before swapping Hot Gear.');
  if (witproActive(ch)) throw new GameError('witpro', 'No swapping Hot Gear under witness protection.');
  const res = await client.query(
    `UPDATE character_hot_loot SET equipped=false
      WHERE id=$1 AND character_id=$2 AND NOT consumed
      RETURNING id`,
    [String(lootId || ''), ch.id],
  );
  if (!res.rows.length) throw new GameError('not_found', 'Hot Gear piece not found.');
  return { ok: true, unequippedId: res.rows[0].id, board: await getHotLootBoard(ch, client, h) };
}

export async function activateHotBurner(ch: CharacterRecord, lootId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No firing Hot Burners from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No firing Hot Burners from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before firing Hot Burners.');
  if (witproActive(ch)) throw new GameError('witpro', 'No firing Hot Burners under witness protection.');
  const nowMs = Date.now();
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That burner is missing or already spent.');
  if (row.listed) throw new GameError('listed', 'Cancel your marketplace listing before activating this burner.');
  if (row.kind !== 'burner') throw new GameError('not_burner', 'Equip Hot Gear instead of activating it.');
  const def = hotLootItemOf(row.item_id);
  if (!def) throw new GameError('not_found', 'Unknown burner item.');
  const actorLvl = levelOf(Number(ch.respect || 0));
  const reqLvl = Math.max(Number(def.minLvl || 1), Number(hotLootTierOf(row.tier).minLvl || 1));
  if (actorLvl < reqLvl) {
    throw new GameError('level_locked', `Requires Level ${reqLvl} to activate ${def.name || row.item_id}.`);
  }

  await client.query(
    'UPDATE character_hot_loot SET consumed=true, equipped=false, activated_at=now() WHERE id=$1',
    [row.id],
  );

  const fx = def.fx || {};
  let instant: Record<string, number> = {};
  if (fx.cool) {
    const prevHeat = Number(ch.heat || 0);
    ch.heat = Math.max(0, prevHeat - Number(fx.cool));
    instant.heatReduced = prevHeat - ch.heat;
  }
  if (fx.nerve) {
    const lvl = levelOf(Number(ch.respect || 0));
    const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve'))
      + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
    const prevN = Number(ch.nerve || 0);
    ch.nerve = Math.max(prevN, Math.min(maxN, prevN + Number(fx.nerve)));
    instant.nerveGained = Math.max(0, ch.nerve - prevN);
  }

  let crewBuffedCount = 0;
  if (def.durationMs > 0) {
    const until = new Date(nowMs + Number(def.durationMs));
    const fxJson = JSON.stringify(fx);
    if (def.crew) {
      // Apply to self + union of all living family AND crew members
      const gangId = h.owned?.gang?.id || h.owned?.gangId || null;
      const crewId = h.owned?.crewId || null;
      const targetIds = new Set<string>([String(ch.id)]);
      if (gangId) {
        const members = (await client.query(
          `SELECT gm.character_id FROM gang_members gm
             JOIN characters c ON c.id = gm.character_id AND c.alive
            WHERE gm.gang_id=$1`,
          [gangId],
        )).rows;
        for (const m of members) targetIds.add(String(m.character_id));
      }
      if (crewId) {
        const members = (await client.query(
          `SELECT c.id FROM crew_members cm
             JOIN characters c ON c.account_id = cm.account_id AND c.alive
            WHERE cm.crew_id=$1`,
          [crewId],
        )).rows;
        for (const m of members) targetIds.add(String(m.id));
      }
      for (const tid of [...targetIds].sort()) {
        await client.query(
          `INSERT INTO character_tactical_state (actor_id, crew_burner_until, crew_burner_by, crew_burner_fx)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (actor_id) DO UPDATE SET crew_burner_until=$2, crew_burner_by=$3, crew_burner_fx=$4`,
          [tid, until, ch.name, fxJson],
        );
        if (tid !== String(ch.id)) {
          crewBuffedCount += 1;
          await notify(client, tid, 'crew_burner', { by: ch.name, item: def.name, until: until.toISOString() });
        }
      }
    } else {
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, hot_burner_id, hot_burner_until, hot_burner_jobs_left, hot_burner_fx)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (actor_id) DO UPDATE SET hot_burner_id=$2, hot_burner_until=$3, hot_burner_jobs_left=$4, hot_burner_fx=$5`,
        [String(ch.id), def.id, until, def.jobs ?? null, fxJson],
      );
    }
  }

  await h.track(client, ch.account_id, 'hot_loot_activate', { tier: row.tier, itemId: def.id, crew: Boolean(def.crew), crewBuffedCount });
  return {
    ok: true,
    activated: def.id,
    name: def.name,
    crew: Boolean(def.crew),
    crewBuffedCount,
    instant,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function salvageHotLoot(ch: CharacterRecord, lootId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No salvaging Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No salvaging Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before salvaging Hot Loot.');
  if (witproActive(ch)) throw new GameError('witpro', 'No salvaging Hot Loot under witness protection.');
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or already gone.');
  if (row.listed) throw new GameError('listed', 'Cancel your marketplace listing before salvaging this piece.');
  if (row.tier === 'immortal') throw new GameError('immortal_permanent', 'Immortal pieces cannot be salvaged.');

  const tier = hotLootTierOf(row.tier);
  const def = hotLootItemOf(row.item_id);
  const actorLvl = levelOf(Number(ch.respect || 0));
  const reqLvl = Math.max(Number(def?.minLvl || 1), Number(tier.minLvl || 1));
  if (String(row.source || '') === 'market' && actorLvl < reqLvl) {
    throw new GameError('level_locked', `Requires Level ${reqLvl} to salvage market-bought ${def?.name || row.item_id}.`);
  }
  const pityGain = String(row.source || '') === 'crew_gift' ? 0 : Math.max(1, Number(tier.salvagePity || 1));
  const salvageMaterials = hotLootSalvageMaterialsOf(def, tier.id, row.source);
  await client.query('UPDATE character_hot_loot SET consumed=true, equipped=false WHERE id=$1', [row.id]);
  if (salvageMaterials.length > 0 && ch.account_id) {
    const owner = { scope: 'account' as const, id: String(ch.account_id) };
    for (const mat of salvageMaterials) {
      await grantMaterial(client, owner, mat.templateId, mat.qty);
    }
  }
  let pity = 0;
  if (pityGain > 0) {
    const tacRes = await client.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
       VALUES ($1, LEAST($3::int, $2::int))
       ON CONFLICT (actor_id) DO UPDATE
         SET hot_loot_pity = LEAST($3::int, character_tactical_state.hot_loot_pity + $2::int)
       RETURNING hot_loot_pity`,
      [String(ch.id), pityGain, HOT_LOOT_CONFIG.PITY_MAX],
    );
    pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  } else {
    const tacRes = await client.query(
      'SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1',
      [String(ch.id)],
    );
    pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  }
  try { await bumpMastery(client, h, ch, 'craft', 'hot_loot_salvage'); } catch { /* non-blocking trade XP */ }
  return {
    ok: true,
    salvagedId: row.id,
    pityGain,
    pity,
    pityMax: HOT_LOOT_CONFIG.PITY_MAX,
    materialsGained: salvageMaterials,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function salvageBulkHotLoot(
  ch: CharacterRecord,
  { maxTier = 'common' }: DomainValue = {},
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No salvaging Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No salvaging Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before salvaging Hot Loot.');
  if (witproActive(ch)) throw new GameError('witpro', 'No salvaging Hot Loot under witness protection.');
  const tierLimit = String(maxTier || 'common').trim().toLowerCase();
  if (tierLimit !== 'common' && tierLimit !== 'uncommon') {
    throw new GameError('bad_tier', "Bulk salvage supports 'common' or 'uncommon' tiers only.");
  }
  const allowedTiers = tierLimit === 'uncommon' ? ['common', 'uncommon'] : ['common'];
  const rawRows = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE character_id=$1
        AND NOT consumed
        AND NOT equipped
        AND NOT COALESCE(listed, false)
        AND tier = ANY($2::text[])
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY obtained_at ASC
      LIMIT 50
      FOR UPDATE`,
    [ch.id, allowedTiers],
  )).rows;
  const actorLvl = levelOf(Number(ch.respect || 0));
  const rows = rawRows.filter((row: DomainValue) => {
    if (String(row.source || '') !== 'market') return true;
    const tier = hotLootTierOf(row.tier);
    const def = hotLootItemOf(row.item_id);
    const reqLvl = Math.max(Number(def?.minLvl || 1), Number(tier.minLvl || 1));
    return actorLvl >= reqLvl;
  });
  if (!rows.length) {
    throw new GameError('none', `No unequipped, unlisted ${tierLimit === 'uncommon' ? 'Common/Uncommon' : 'Common'} Hot Loot pieces to salvage.`);
  }
  const salvagedIds = rows.map((r: DomainValue) => String(r.id));
  await client.query(
    'UPDATE character_hot_loot SET consumed=true, equipped=false WHERE id = ANY($1::text[])',
    [salvagedIds],
  );
  const matTotals = new Map<string, number>();
  let pityGain = 0;
  for (const row of rows) {
    const tier = hotLootTierOf(row.tier);
    const def = hotLootItemOf(row.item_id);
    if (String(row.source || '') !== 'crew_gift') {
      pityGain += Math.max(1, Number(tier.salvagePity || 1));
    }
    for (const mat of hotLootSalvageMaterialsOf(def, tier.id, row.source)) {
      matTotals.set(mat.templateId, (matTotals.get(mat.templateId) || 0) + mat.qty);
    }
  }
  const materialsGained: HotLootMaterialUnit[] = [];
  if (ch.account_id) {
    const owner = { scope: 'account' as const, id: String(ch.account_id) };
    for (const [templateId, qty] of matTotals.entries()) {
      if (qty > 0) {
        await grantMaterial(client, owner, templateId, qty);
        materialsGained.push({ templateId, qty });
      }
    }
  }
  let pity = 0;
  if (pityGain > 0) {
    const tacRes = await client.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
       VALUES ($1, LEAST($3::int, $2::int))
       ON CONFLICT (actor_id) DO UPDATE
         SET hot_loot_pity = LEAST($3::int, COALESCE(character_tactical_state.hot_loot_pity, 0) + $2::int)
       RETURNING hot_loot_pity`,
      [String(ch.id), pityGain, HOT_LOOT_CONFIG.PITY_MAX],
    );
    pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  } else {
    const tacRes = await client.query(
      'SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1',
      [String(ch.id)],
    );
    pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  }
  try { await bumpMastery(client, h, ch, 'craft', 'hot_loot_salvage'); } catch { /* non-blocking trade XP */ }
  await h.track(client, ch.account_id, 'hot_loot_salvage_bulk', { maxTier: tierLimit, count: salvagedIds.length, materialsCount: materialsGained.length });
  return {
    ok: true,
    maxTier: tierLimit,
    count: salvagedIds.length,
    salvagedIds,
    pityGain,
    pity,
    pityMax: HOT_LOOT_CONFIG.PITY_MAX,
    materialsGained,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function claimRoadMilestone(ch: CharacterRecord, levelReq: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming Road to 30 milestones from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No claiming Road to 30 milestones from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before claiming Road to 30 milestones.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming Road to 30 milestones under witness protection.');
  const targetLvl = parseStrictInt(levelReq, 'bad_milestone', 'Unknown Road to 30 milestone.');
  const milestone = ROAD_TO_30_MILESTONES.find((m) => m.level === targetLvl);
  if (!milestone) throw new GameError('bad_milestone', 'Unknown Road to 30 milestone.');
  const curLvl = levelOf(Number(ch.respect || 0));
  if (curLvl < milestone.level) {
    throw new GameError('level_locked', `Reach level ${milestone.level} to claim ${milestone.title}.`);
  }
  // Key Road-to-30 milestones by account_id (surviving heir death/respawn, R4-H7-014) while honoring legacy character rows.
  const existingCharClaim = (await client.query(
    'SELECT 1 FROM character_road_milestones WHERE character_id=$1 AND level_req=$2',
    [ch.id, milestone.level],
  )).rows[0];
  if (existingCharClaim) {
    await takeAccountDailyClaim(client, ch.account_id, 0, 'road_milestone', `l${milestone.level}`);
    throw new GameError('already_claimed', 'You already claimed that Road to 30 milestone.');
  }
  const claimedForAccount = await takeAccountDailyClaim(client, ch.account_id, 0, 'road_milestone', `l${milestone.level}`);
  if (!claimedForAccount) throw new GameError('already_claimed', 'You already claimed that Road to 30 milestone.');
  await client.query(
    `INSERT INTO character_road_milestones (character_id, level_req)
     VALUES ($1, $2)
     ON CONFLICT (character_id, level_req) DO NOTHING`,
    [ch.id, milestone.level],
  );

  const granted: DomainValue[] = [];
  const mainDef = pickHotLootItem(milestone.tier, Math.random(), { kind: milestone.kind, level: curLvl });
  granted.push(await grantHotLootItem(client, ch, mainDef, { source: `road_l${milestone.level}` }));
  if (milestone.bonusItemId) {
    const bonusDef = hotLootItemOf(milestone.bonusItemId);
    if (bonusDef) {
      granted.push(await grantHotLootItem(client, ch, bonusDef, { source: `road_l${milestone.level}` }));
    }
  }
  await h.track(client, ch.account_id, 'road_milestone_claim', { level: milestone.level });
  return {
    ok: true,
    milestone: { level: milestone.level, title: milestone.title, rewardLabel: milestone.rewardLabel },
    granted,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function awardCrewHeistLoot(client: PoolClientLike, member: DomainValue) {
  const pityGain = 2;
  const tacRes = await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, LEAST($3::int, $2::int))
     ON CONFLICT (actor_id) DO UPDATE
       SET hot_loot_pity = LEAST($3::int, character_tactical_state.hot_loot_pity + $2::int)
     RETURNING hot_loot_pity`,
    [String(member.id), pityGain, HOT_LOOT_CONFIG.PITY_MAX],
  );
  const pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  let burner: DomainValue = null;
  const firstToday = await takeAccountDailyClaim(client, member.account_id, dayOf(), 'heist_loot', 'crew_burner');
  if (firstToday) {
    const def = hotLootItemOf('hl_crewrye');
    if (def) {
      burner = await grantHotLootItem(client, member, def, { source: 'crew_heist' });
    }
  }
  return { pityGain, pity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, burner };
}

export async function claimCodexMilestone(ch: CharacterRecord, countReq: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming Codex milestones from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No claiming Codex milestones from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before claiming Codex milestones.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming Codex milestones under witness protection.');
  const targetCount = parseStrictInt(countReq, 'bad_milestone', 'Unknown Codex milestone.');
  const milestone = CODEX_MILESTONES.find((m) => m.count === targetCount);
  if (!milestone) throw new GameError('bad_milestone', 'Unknown Codex milestone.');
  const colRes = await client.query(
    "SELECT COUNT(*)::int AS n FROM collection_log WHERE account_id=$1 AND category='hotloot'",
    [ch.account_id],
  );
  const discovered = Number(colRes.rows[0]?.n || 0);
  if (discovered < milestone.count) {
    throw new GameError('codex_locked', `Discover ${milestone.count} Hot Loot items to claim ${milestone.title} (${discovered}/${milestone.count}).`);
  }
  const ins = await client.query(
    `INSERT INTO account_codex_milestones (account_id, count_req)
     VALUES ($1, $2)
     ON CONFLICT (account_id, count_req) DO NOTHING
     RETURNING count_req`,
    [ch.account_id, milestone.count],
  );
  if (!ins.rows.length) throw new GameError('already_claimed', 'You already claimed that Codex milestone.');

  const curLvl = levelOf(Number(ch.respect || 0));
  const isHuman = !h.acct?.agent_flag;
  const grantTier = milestone.tier === 'immortal' && !isHuman ? 'epic' : milestone.tier;
  const granted: DomainValue[] = [];
  if (milestone.count !== 10) {
    const mainDef = pickHotLootItem(grantTier, Math.random(), {
      kind: milestone.kind,
      level: grantTier === 'immortal' ? Math.max(curLvl, 20) : curLvl,
    });
    granted.push(await grantHotLootItem(client, ch, mainDef, { source: `codex_${milestone.count}` }));
    if (grantTier === 'immortal') await logCollect(client, ch.account_id, 'immortals', mainDef.id);
  }
  if (milestone.bonusItemId) {
    const bonusDef = hotLootItemOf(milestone.bonusItemId);
    if (bonusDef) granted.push(await grantHotLootItem(client, ch, bonusDef, { source: `codex_${milestone.count}` }));
  }
  await h.track(client, ch.account_id, 'codex_milestone_claim', { count: milestone.count });
  return {
    ok: true,
    milestone: { count: milestone.count, title: milestone.title, rewardLabel: milestone.rewardLabel },
    granted,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function giftHotLoot(
  ch: CharacterRecord,
  lootId: DomainValue,
  targetCharacterId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No passing Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No passing Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before passing Hot Loot.');
  if (witproActive(ch)) throw new GameError('witpro', 'No passing Hot Loot under witness protection.');
  const targetId = String(targetCharacterId || '').trim();
  if (!targetId || targetId === String(ch.id)) {
    throw new GameError('bad_target', 'Choose a living family or crew member to pass this piece to.');
  }
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.listed) throw new GameError('listed', 'Cancel your marketplace listing before passing this piece.');
  if (row.equipped) throw new GameError('equipped', 'Unequip Hot Gear before passing it to a crewmate.');
  if (row.tier === 'immortal') throw new GameError('immortal_bound', 'Immortal Relics are permanently bound to their finder.');

  const gangId = h.owned?.gang?.id || h.owned?.gangId || null;
  const crewId = h.owned?.crewId || null;
  if (!gangId && !crewId) {
    throw new GameError('no_crew', 'Join a Family or Crew to pass Hot Loot to crewmates.');
  }
  let targetRow: DomainValue = null;
  if (gangId) {
    targetRow = (await client.query(
      `SELECT c.id, c.account_id, c.name, c.respect, c.alive, COALESCE(ap.agent_flag, false) AS agent_flag
         FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE gm.gang_id=$1 AND c.id=$2 LIMIT 1`,
      [gangId, targetId],
    )).rows[0];
  }
  if (!targetRow && crewId) {
    targetRow = (await client.query(
      `SELECT c.id, c.account_id, c.name, c.respect, c.alive, COALESCE(ap.agent_flag, false) AS agent_flag
         FROM crew_members cm
         JOIN characters c ON c.account_id = cm.account_id AND c.alive
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE cm.crew_id=$1 AND c.id=$2 LIMIT 1`,
      [crewId, targetId],
    )).rows[0];
  }
  if (!targetRow || !targetRow.alive) {
    throw new GameError('not_crewmate', 'That player is not a living member of your Family or Crew.');
  }
  if (Boolean(h.acct?.agent_flag) && !targetRow.agent_flag) {
    throw new GameError('agent_gift', 'Agents cannot pass Hot Loot pieces to human accounts.');
  }
  const def = hotLootItemOf(row.item_id);
  const reqLvl = Math.max(Number(def?.minLvl || 1), Number(hotLootTierOf(row.tier).minLvl || 1));
  if (levelOf(Number(targetRow.respect || 0)) < reqLvl) {
    throw new GameError('level_locked', `${targetRow.name} needs Level ${reqLvl} to receive ${def?.name || row.item_id}.`);
  }

  const today = dayOf();
  let slotClaimed = false;
  for (let slot = 1; slot <= HOT_LOOT_CONFIG.GIFT_MAX_DAY; slot++) {
    if (await takeAccountDailyClaim(client, ch.account_id, today, 'hot_loot_gift', `slot_${slot}`)) {
      slotClaimed = true;
      break;
    }
  }
  if (!slotClaimed) {
    throw new GameError('gift_limit', `You can pass at most ${HOT_LOOT_CONFIG.GIFT_MAX_DAY} Hot Loot pieces per day.`);
  }

  await client.query(
    `UPDATE character_hot_loot SET character_id=$2, account_id=$3, equipped=false, source='crew_gift' WHERE id=$1`,
    [row.id, targetRow.id, targetRow.account_id],
  );
  // Codex discovery is restricted to earned drops/milestones (not P2P gifts) to prevent wash-trading milestones.
  await notify(client, targetRow.id, 'hot_loot_gift', {
    from: ch.name,
    itemId: row.item_id,
    name: def?.name || row.item_id,
    tier: row.tier,
  });
  await h.track(client, ch.account_id, 'hot_loot_gift', { tier: row.tier, itemId: row.item_id, to: targetRow.id });
  return {
    ok: true,
    giftedId: row.id,
    to: { id: targetRow.id, name: targetRow.name },
    item: def?.name || row.item_id,
    board: await getHotLootBoard(ch, client, h),
  };
}

const TIER_RANK: Record<string, number> = { common: 1, uncommon: 2, rare: 3, epic: 4, immortal: 5 };

export async function upgradeHotLoot(
  ch: CharacterRecord,
  lootId: DomainValue,
  { catalystLootId = null, useMaterials = false }: DomainValue = {},
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No forging Hot Gear from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No forging Hot Gear from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before forging Hot Gear.');
  if (witproActive(ch)) throw new GameError('witpro', 'No forging Hot Gear under witness protection.');
  const nowMs = Date.now();
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.listed) throw new GameError('listed', 'Cancel your marketplace listing before upgrading this piece.');
  if (row.kind !== 'gear') throw new GameError('not_gear', 'Only Hot Gear can be upgraded — burners are single-use.');

  const curLevel = Math.max(0, Number(row.upgrade_level || 0));
  if (curLevel >= HOT_LOOT_UPGRADE.MAX_LEVEL) {
    throw new GameError('max_upgrade', `This piece is already maxed at +${HOT_LOOT_UPGRADE.MAX_LEVEL}.`);
  }

  let method: 'cash' | 'catalyst' | 'materials' = 'cash';
  let cashSpent = 0;
  let catalystUsedId: string | null = null;
  let materialsSpent: HotLootMaterialUnit[] = [];

  const catId = catalystLootId ? String(catalystLootId).trim() : '';
  if (catId) {
    if (catId === String(row.id)) {
      throw new GameError('bad_catalyst', 'Cannot sacrifice a piece to upgrade itself.');
    }
    const catRow = (await client.query(
      `SELECT * FROM character_hot_loot
        WHERE id=$1 AND character_id=$2 AND NOT consumed AND NOT equipped AND NOT COALESCE(listed, false)
          AND (expires_at IS NULL OR expires_at > now())
        FOR UPDATE`,
      [catId, ch.id],
    )).rows[0];
    if (!catRow) {
      throw new GameError('bad_catalyst', 'Catalyst item must be an unequipped, unlisted piece you own.');
    }
    if ((TIER_RANK[catRow.tier] || 0) < (TIER_RANK[row.tier] || 0)) {
      throw new GameError('tier_too_low', `Catalyst must be ${row.tier} tier or higher.`);
    }
    await client.query('UPDATE character_hot_loot SET consumed=true, equipped=false WHERE id=$1', [catRow.id]);
    method = 'catalyst';
    catalystUsedId = catRow.id;
  } else if (useMaterials === true) {
    const matSpec = hotLootMaterialUpgradeCostOf(row.tier, curLevel);
    if (Number(ch.cash || 0) < matSpec.cash) {
      throw new GameError('no_cash', `Material tempering to +${curLevel + 1} needs $${matSpec.cash.toLocaleString()} cash plus materials.`);
    }
    const owner = { scope: 'account' as const, id: String(ch.account_id) };
    for (const mat of matSpec.materials) {
      if (isSteelMaterialTemplate(mat.templateId)) {
        await consumeSteelMaterial(client, owner, mat.templateId, mat.qty);
      } else {
        await consumeMaterial(client, owner, mat.templateId, mat.qty);
      }
    }
    ch.cash = Number(ch.cash) - matSpec.cash;
    cashSpent = matSpec.cash;
    materialsSpent = matSpec.materials;
    method = 'materials';
    await h.ledger(client, {
      characterId: ch.id,
      currency: 'cash',
      amount: -matSpec.cash,
      reason: 'hotloot:upgrade',
    });
  } else {
    const cost = hotLootUpgradeCostOf(row.tier, curLevel);
    if (Number(ch.cash || 0) < cost) {
      throw new GameError('no_cash', `Need $${cost.toLocaleString()} cash to upgrade to +${curLevel + 1}.`);
    }
    ch.cash = Number(ch.cash) - cost;
    cashSpent = cost;
    await h.ledger(client, {
      characterId: ch.id,
      currency: 'cash',
      amount: -cost,
      reason: 'hotloot:upgrade',
    });
  }

  const nextLevel = curLevel + 1;
  let nextExpiresAt: Date | null = row.expires_at ? new Date(row.expires_at) : null;
  if (nextExpiresAt) {
    const remMs = Math.max(0, nextExpiresAt.getTime() - nowMs);
    const bonusMs = Math.max(HOT_LOOT_UPGRADE.EXTEND_MS, Math.round(remMs * HOT_LOOT_UPGRADE.EXTEND_PCT));
    const maxCapMs = nowMs + 7 * 24 * 3600 * 1000;
    nextExpiresAt = new Date(Math.min(maxCapMs, nextExpiresAt.getTime() + bonusMs));
  }

  const upd = (await client.query(
    `UPDATE character_hot_loot
        SET upgrade_level = $2,
            expires_at = $3
      WHERE id = $1
      RETURNING *`,
    [row.id, nextLevel, nextExpiresAt],
  )).rows[0];

  await h.track(client, ch.account_id, 'hot_loot_upgrade', {
    itemId: row.item_id,
    tier: row.tier,
    fromLevel: curLevel,
    toLevel: nextLevel,
    method,
    cashSpent,
  });

  try { await bumpMastery(client, h, ch, 'craft', 'hot_loot_upgrade'); } catch { /* non-blocking trade XP */ }
  return {
    ok: true,
    method,
    cashSpent,
    catalystUsedId,
    ...(materialsSpent.length > 0 ? { materialsSpent } : {}),
    item: serializeHotLootRow(upd, nowMs),
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function getHotLootMarket(
  ch: CharacterRecord,
  { tier = null, category = null, q = null }: DomainValue = {},
  client: Queryable,
) {
  const nowMs = Date.now();
  const params: DomainValue[] = [];
  const where: string[] = [
    "l.status = 'open'",
    "l.tier <> 'immortal'",
    'sc.alive',
    'NOT hl.consumed',
    'hl.listed',
    '(hl.expires_at IS NULL OR hl.expires_at > now())',
    '(l.expires_at IS NULL OR l.expires_at > now())',
  ];
  const tierStr = tier ? String(tier).trim().toLowerCase() : '';
  if (tierStr && tierStr !== 'all' && TIER_RANK[tierStr]) {
    params.push(tierStr);
    where.push(`l.tier = $${params.length}`);
  }
  const rows = (await client.query(
    `SELECT l.*, hl.expires_at AS item_expires_at, hl.obtained_at, hl.source
       FROM hot_loot_listings l
       JOIN character_hot_loot hl ON hl.id = l.loot_id
       JOIN characters sc ON sc.id = l.seller_character_id
      WHERE ${where.join(' AND ')}
      ORDER BY l.created_at DESC
      LIMIT ${HOT_LOOT_MARKET.LISTING_LIMIT}`,
    params,
  )).rows;

  const qStr = q ? String(q).trim().toLowerCase() : '';
  const catStr = category ? String(category).trim().toLowerCase() : '';
  const listings = rows
    .map((r: DomainValue) => {
      const def = hotLootItemOf(r.item_id);
      const tierMeta = hotLootTierOf(r.tier || def?.tier || 'common');
      const expMs = r.item_expires_at ? new Date(r.item_expires_at).getTime() : null;
      const listExpMs = r.expires_at ? new Date(r.expires_at).getTime() : null;
      const upgradeLevel = Math.max(0, Number(r.upgrade_level || 0));
      const kind = r.kind || def?.kind || 'gear';
      return {
        id: r.id,
        lootId: r.loot_id,
        itemId: r.item_id,
        name: def?.name || r.item_id,
        desc: def?.desc || '',
        tier: tierMeta.id,
        tierName: tierMeta.name,
        color: tierMeta.color,
        kind,
        category: def?.category || 'heirloom',
        archetype: def ? hotLootArchetypeOf(def) : null,
        minLvl: Number(def?.minLvl || 1),
        upgradeLevel,
        fx: kind === 'gear' ? scaleHotLootFx(def?.fx || {}, upgradeLevel) : (def?.fx || {}),
        permanent: expMs == null && kind === 'gear',
        remainingSeconds: expMs != null ? Math.max(0, Math.ceil((expMs - nowMs) / 1000)) : null,
        listingExpiresSeconds: listExpMs != null ? Math.max(0, Math.ceil((listExpMs - nowMs) / 1000)) : null,
        priceCash: Number(r.price_cash),
        sellerId: r.seller_character_id,
        sellerName: r.seller_name,
        isMine: String(r.seller_character_id) === String(ch.id),
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
      };
    })
    .filter((entry: DomainValue) => {
      if (catStr && catStr !== 'all' && entry.category !== catStr) return false;
      if (qStr && !entry.name.toLowerCase().includes(qStr) && !entry.desc.toLowerCase().includes(qStr) && !entry.category.toLowerCase().includes(qStr)) {
        return false;
      }
      return true;
    });

  return {
    listings,
    feeBps: HOT_LOOT_MARKET.FEE_BPS,
    minPrice: HOT_LOOT_MARKET.MIN_PRICE,
    maxPrice: HOT_LOOT_MARKET.MAX_PRICE,
    maxListingsPerChar: HOT_LOOT_MARKET.MAX_LISTINGS_PER_CHAR,
  };
}

const HOT_LOOT_TIER_MAX_PRICE: Readonly<Record<string, number>> = Object.freeze({
  common: 250_000,
  uncommon: 750_000,
  rare: 2_500_000,
  epic: 10_000_000,
});

function hotLootMaxPriceFor(tierId: unknown, upgradeLevel: unknown): number {
  const base = HOT_LOOT_TIER_MAX_PRICE[String(tierId || 'common')] ?? HOT_LOOT_TIER_MAX_PRICE.common;
  const lvl = Math.max(0, Math.min(HOT_LOOT_UPGRADE.MAX_LEVEL, Number(upgradeLevel || 0)));
  return Math.min(HOT_LOOT_MARKET.MAX_PRICE, Math.floor(base * (1 + lvl * 0.5)));
}

export async function listHotLootOnMarket(
  ch: CharacterRecord,
  lootId: DomainValue,
  priceCashRaw: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No listing Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No listing Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'No listing Hot Loot from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', 'No listing Hot Loot under witness protection.');
  const priceCash = parseStrictInt(
    priceCashRaw,
    'bad_price',
    `Listing price must be a whole dollar amount between $${HOT_LOOT_MARKET.MIN_PRICE.toLocaleString()} and $${HOT_LOOT_MARKET.MAX_PRICE.toLocaleString()}.`,
  );
  if (priceCash < HOT_LOOT_MARKET.MIN_PRICE || priceCash > HOT_LOOT_MARKET.MAX_PRICE) {
    throw new GameError(
      'bad_price',
      `Listing price must be between $${HOT_LOOT_MARKET.MIN_PRICE.toLocaleString()} and $${HOT_LOOT_MARKET.MAX_PRICE.toLocaleString()}.`,
    );
  }

  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.tier === 'immortal') {
    throw new GameError('immortal_bound', 'Immortal Relics are permanently bound to their finder and cannot be listed.');
  }
  if (String(row.source || '') === 'crew_gift') {
    throw new GameError('crew_gift_bound', 'Crew-gifted Hot Loot pieces are bound to the recipient and cannot be listed on the marketplace.');
  }
  const tierMaxPrice = hotLootMaxPriceFor(row.tier, row.upgrade_level);
  if (priceCash > tierMaxPrice) {
    throw new GameError(
      'bad_price',
      `${hotLootTierOf(row.tier).name} pieces (+${Number(row.upgrade_level || 0)}) cap at $${tierMaxPrice.toLocaleString()} on the marketplace.`,
    );
  }
  if (row.equipped) throw new GameError('equipped', 'Unequip Hot Gear before listing it on the market.');
  if (row.listed) throw new GameError('already_listed', 'That piece is already listed on the marketplace.');

  const openCountRes = await client.query(
    `SELECT COUNT(*)::int AS n FROM hot_loot_listings l
       JOIN character_hot_loot hl ON hl.id = l.loot_id
      WHERE l.seller_character_id=$1 AND l.status='open' AND NOT hl.consumed
        AND (hl.expires_at IS NULL OR hl.expires_at > now())
        AND (l.expires_at IS NULL OR l.expires_at > now())`,
    [ch.id],
  );
  if (Number(openCountRes.rows[0]?.n || 0) >= HOT_LOOT_MARKET.MAX_LISTINGS_PER_CHAR) {
    throw new GameError('listing_limit', `You can have at most ${HOT_LOOT_MARKET.MAX_LISTINGS_PER_CHAR} active marketplace listings.`);
  }

  const listingId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 72 * 3600 * 1000);
  await client.query('UPDATE character_hot_loot SET listed=true, equipped=false WHERE id=$1', [row.id]);
  await client.query(
    `INSERT INTO hot_loot_listings
       (id, loot_id, seller_character_id, seller_account_id, seller_name, item_id, tier, kind, upgrade_level, price_cash, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open', $11)`,
    [
      listingId,
      row.id,
      ch.id,
      ch.account_id,
      ch.name,
      row.item_id,
      row.tier,
      row.kind,
      Number(row.upgrade_level || 0),
      priceCash,
      expiresAt,
    ],
  );

  await h.track(client, ch.account_id, 'hot_loot_list', {
    listingId,
    itemId: row.item_id,
    tier: row.tier,
    upgradeLevel: Number(row.upgrade_level || 0),
    priceCash,
  });

  return {
    ok: true,
    listingId,
    lootId: row.id,
    priceCash,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function buyHotLootListing(
  ch: CharacterRecord,
  listingId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: { allowHouseLiquidity?: boolean } = {},
) {
  if (jailed(ch)) throw new GameError('jailed', 'No buying Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No buying Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'No buying Hot Loot from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', 'No buying Hot Loot under witness protection.');
  const listing = (await client.query(
    `SELECT * FROM hot_loot_listings WHERE id=$1 AND status='open' FOR UPDATE`,
    [String(listingId || '')],
  )).rows[0];
  if (!listing) throw new GameError('not_found', 'That marketplace listing is no longer available.');
  if (listing.expires_at && new Date(listing.expires_at).getTime() <= Date.now()) {
    throw new GameError('expired', 'That marketplace listing has expired.');
  }
  if (listing.tier === 'immortal') {
    throw new GameError('immortal_bound', 'Immortal Relics are permanently bound to their finder.');
  }
  if (String(listing.seller_character_id) === String(ch.id) || String(listing.seller_account_id) === String(ch.account_id)) {
    throw new GameError('own_listing', 'You cannot buy your own marketplace listing.');
  }

  const sellerRow = (await client.query(
    `SELECT c.id, c.alive, COALESCE(ap.agent_flag, false) AS agent_flag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.id=$1`,
    [listing.seller_character_id],
  )).rows[0];
  if (!sellerRow?.alive) {
    throw new GameError('seller_dead', 'That seller is no longer among the living.');
  }
  await assertNotBleeding(client, listing.seller_character_id, "They're bleeding out — wait until the street settles.");
  if (!opts.allowHouseLiquidity && Boolean(h.acct?.agent_flag) !== Boolean(sellerRow.agent_flag)) {
    throw new GameError('agent_market', 'Agent and human accounts cannot cross-trade on the Hot Loot marketplace.');
  }

  const lootRow = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND listed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [listing.loot_id, listing.seller_character_id],
  )).rows[0];
  if (!lootRow) {
    throw new GameError('expired', 'That item cooled off before the sale closed.');
  }
  if (lootRow.tier === 'immortal') {
    throw new GameError('immortal_bound', 'Immortal Relics are permanently bound to their finder.');
  }

  const invCount = Number((await client.query(
    `SELECT COUNT(*)::int AS n FROM character_hot_loot
      WHERE character_id=$1 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())`,
    [ch.id],
  )).rows[0]?.n || 0);
  if (invCount >= HOT_LOOT_CONFIG.MAX_INVENTORY) {
    throw new GameError(
      'inventory_full',
      `Your Hot Loot stash is full (${HOT_LOOT_CONFIG.MAX_INVENTORY} items max) — salvage, activate, or list a piece before buying more.`,
    );
  }

  const priceCash = Number(listing.price_cash);
  if (Number(ch.cash || 0) < priceCash) {
    throw new GameError('no_cash', `Need $${priceCash.toLocaleString()} cash to buy this piece.`);
  }

  const fee = Math.floor(priceCash * HOT_LOOT_MARKET.FEE_BPS / 10000);
  const sellerNet = Math.max(0, priceCash - fee);

  // Credit seller only while alive (guarded by beforeCharacterLock sorted participant lock)
  const sellerPaid = await client.query(
    'UPDATE characters SET cash = cash + $1 WHERE id=$2 AND alive RETURNING id',
    [sellerNet, listing.seller_character_id],
  );
  if (!sellerPaid.rowCount) {
    throw new GameError('seller_dead', 'That seller is no longer among the living.');
  }

  // Debit buyer (persisted by withCharacter) + ledger
  ch.cash = Number(ch.cash) - priceCash;
  await h.ledger(client, {
    characterId: ch.id,
    currency: 'cash',
    amount: -priceCash,
    reason: 'hotloot:market:buy',
    counterparty: listing.seller_character_id,
  });

  if (sellerNet > 0) {
    await h.ledger(client, {
      characterId: listing.seller_character_id,
      currency: 'cash',
      amount: sellerNet,
      reason: 'hotloot:market:sell',
      counterparty: ch.id,
    });
  }
  let houseShare = 0;
  if (fee > 0) {
    await h.ledger(client, {
      currency: 'cash',
      amount: -fee,
      reason: 'hotloot:market:fee',
    });
    houseShare = Math.floor(fee / 2);
  }

  // Transfer item ownership & mark listing sold (preserve crew_gift non-salvageable provenance)
  await client.query(
    `UPDATE character_hot_loot
        SET character_id=$2, account_id=$3, equipped=false, listed=false,
            source = CASE WHEN source = 'crew_gift' THEN 'crew_gift' ELSE 'market' END
      WHERE id=$1`,
    [lootRow.id, ch.id, ch.account_id],
  );
  await client.query(
    `UPDATE hot_loot_listings
        SET status='sold', buyer_character_id=$2, sold_at=now()
      WHERE id=$1`,
    [listing.id, ch.id],
  );

  const def = hotLootItemOf(lootRow.item_id);
  // Codex discovery is restricted to earned drops/milestones (not marketplace transfers) to prevent wash-trading.

  await notify(client, listing.seller_character_id, 'hot_loot_sold', {
    buyer: ch.name,
    itemId: lootRow.item_id,
    name: def?.name || lootRow.item_id,
    upgradeLevel: Number(lootRow.upgrade_level || 0),
    priceCash,
    sellerNet,
    fee,
  });

  await h.track(client, ch.account_id, 'hot_loot_buy', {
    listingId: listing.id,
    itemId: lootRow.item_id,
    tier: lootRow.tier,
    upgradeLevel: Number(lootRow.upgrade_level || 0),
    priceCash,
    fee,
  });
  if (houseShare > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [houseShare]);
  }

  return {
    ok: true,
    listingId: listing.id,
    lootId: lootRow.id,
    item: def?.name || lootRow.item_id,
    priceCash,
    fee,
    sellerNet,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function cancelHotLootListing(
  ch: CharacterRecord,
  listingId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No cancelling Hot Loot listings from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No cancelling Hot Loot listings from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'No cancelling Hot Loot listings from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', 'No cancelling Hot Loot listings under witness protection.');
  const listing = (await client.query(
    `SELECT * FROM hot_loot_listings
      WHERE id=$1 AND seller_character_id=$2 AND status='open'
      FOR UPDATE`,
    [String(listingId || ''), ch.id],
  )).rows[0];
  if (!listing) throw new GameError('not_found', 'Open listing not found.');

  await client.query(
    "UPDATE hot_loot_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
    [listing.id],
  );
  await client.query(
    'UPDATE character_hot_loot SET listed=false WHERE id=$1 AND character_id=$2',
    [listing.loot_id, ch.id],
  );

  await h.track(client, ch.account_id, 'hot_loot_cancel', {
    listingId: listing.id,
    itemId: listing.item_id,
  });

  return {
    ok: true,
    cancelledId: listing.id,
    lootId: listing.loot_id,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function sweepExpiredHotLootListings(pool: Queryable) {
  // Single atomic statement (R2-H4-011): cancels expired/invalid listings and clears character_hot_loot.listed
  // in one snapshot + reconciles any previously orphaned listed=true rows with no open listing.
  const res = await pool.query(
    `WITH expired AS (
       UPDATE hot_loot_listings l
          SET status = 'cancelled', cancelled_at = now()
        WHERE l.status = 'open'
          AND (
            (l.expires_at IS NOT NULL AND l.expires_at <= now())
            OR NOT EXISTS (
              SELECT 1 FROM characters c
               WHERE c.id = l.seller_character_id AND c.alive
            )
            OR NOT EXISTS (
              SELECT 1 FROM character_hot_loot hl
               WHERE hl.id = l.loot_id AND NOT hl.consumed
                 AND (hl.expires_at IS NULL OR hl.expires_at > now())
            )
          )
        RETURNING l.loot_id
     ),
     cleared AS (
       UPDATE character_hot_loot hl
          SET listed = false
        WHERE hl.listed
          AND (
            hl.id IN (SELECT loot_id FROM expired)
            OR NOT EXISTS (
              SELECT 1 FROM hot_loot_listings ol
               WHERE ol.loot_id = hl.id AND ol.status = 'open'
            )
          )
        RETURNING hl.id
     )
     SELECT (SELECT COUNT(*)::int FROM expired) AS cancelled,
            (SELECT COUNT(*)::int FROM cleared) AS cleared`,
  );
  const row = res.rows[0] || {};
  return {
    cancelled: Number(row.cancelled || 0),
    cleared: Number(row.cleared || 0),
  };
}

export async function getHotLootCodex(
  ch: CharacterRecord,
  { tier = 'all', category = 'all', q = '', discovered = 'all', page = 1, limit = 60 }: DomainValue = {},
  client: Queryable,
) {
  const lvl = levelOf(Number(ch.respect || 0));
  const colRes = await client.query(
    "SELECT item_id FROM collection_log WHERE account_id=$1 AND category='hotloot'",
    [ch.account_id],
  );
  const discoveredSet = new Set(colRes.rows.map((r: DomainValue) => String(r.item_id)));

  const tierStr = String(tier || 'all').trim().toLowerCase();
  const catStr = String(category || 'all').trim().toLowerCase();
  const qStr = String(q || '').trim().toLowerCase();
  const discStr = String(discovered || 'all').trim().toLowerCase();
  const safeLimit = Math.max(1, Math.min(120, Math.floor(Number(limit) || 60)));

  const matched: DomainValue[] = [];
  for (const item of HOT_LOOT_CATALOG) {
    if (tierStr && tierStr !== 'all' && item.tier !== tierStr) continue;
    const itemCat = String(item.category || 'heirloom');
    if (catStr && catStr !== 'all' && itemCat !== catStr) continue;
    const isDisc = discoveredSet.has(item.id);
    if (discStr === 'only' && !isDisc) continue;
    if (discStr === 'missing' && isDisc) continue;
    if (qStr) {
      const hay = isDisc
        ? `${item.name} ${item.desc} ${itemCat} ${item.tier}`.toLowerCase()
        : `${itemCat} ${item.tier} l${item.minLvl || 1}`.toLowerCase();
      if (!hay.includes(qStr)) continue;
    }
    matched.push(item);
  }

  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(Number(page) || 1)));
  const start = (safePage - 1) * safeLimit;
  const slice = matched.slice(start, start + safeLimit).map((item) => {
    const tierMeta = hotLootTierOf(item.tier);
    const isDisc = discoveredSet.has(item.id);
    const minLvl = Number(item.minLvl || 1);
    return {
      id: item.id,
      name: isDisc ? item.name : '???',
      tier: tierMeta.id,
      tierName: tierMeta.name,
      color: tierMeta.color,
      kind: item.kind,
      category: item.category || 'heirloom',
      archetype: hotLootArchetypeOf(item),
      minLvl,
      discovered: isDisc,
      unlocked: lvl >= minLvl,
      desc: isDisc ? item.desc : `Undiscovered — Go Loud at Level ${minLvl}+`,
    };
  });

  return {
    items: slice,
    page: safePage,
    limit: safeLimit,
    total,
    totalPages,
    discoveredCount: discoveredSet.size,
    catalogTotal: HOT_LOOT_CATALOG.length,
  };
}

export function pickHotLootItemFromRoll({ isHuman = true, minTier = 'epic', level = 25, kind = 'gear' }: { isHuman?: boolean; minTier?: string; level?: number; kind?: string | null } = {}) {
  const tierId = rollHotLootTier(level, Math.random(), { isHuman, minTier });
  return pickHotLootItem(tierId, Math.random(), { level, kind });
}

// Wave 10: Escalating cash-only Hot Loot Overcharge (Temper) — extends expiry +48h (capped at 7d) and upgrades/grants pity.
export async function temperHotLoot(
  ch: CharacterRecord,
  lootId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No tempering Hot Loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No tempering Hot Loot from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before tempering gear.');
  if (witproActive(ch)) throw new GameError('witpro', 'No tempering Hot Loot under witness protection.');
  const nowMs = Date.now();
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.listed) throw new GameError('listed', 'Cancel the market listing before tempering this piece.');
  if (row.kind !== 'gear') {
    throw new GameError('not_gear', 'Only Hot Gear can be tempered — burners are single-use.');
  }
  const curRolls = Math.max(0, Math.floor(Number(row.temper_rolls || 0)));
  if (curRolls >= HOT_LOOT_OVERCHARGE.MAX_ROLLS) {
    throw new GameError('max_temper', `That piece has reached maximum temper (${HOT_LOOT_OVERCHARGE.MAX_ROLLS} rolls).`);
  }
  const cost = hotLootTemperCostOf(row.tier, curRolls);
  if (Number(ch.cash || 0) < cost) {
    throw new GameError('cash', `Tempering costs ${usd(cost)} in pocket cash.`);
  }
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'hotloot:temper' });

  const curUpgrade = Math.max(0, Math.floor(Number(row.upgrade_level || 0)));
  const nextUpgrade = Math.min(HOT_LOOT_UPGRADE.MAX_LEVEL, curUpgrade + 1);
  const nextRolls = curRolls + 1;
  const extendMs = HOT_LOOT_OVERCHARGE.EXTEND_HOURS * 3600 * 1000;
  const maxCapMs = nowMs + 7 * 86400_000;
  const prevExpMs = row.expires_at ? Math.max(nowMs, new Date(row.expires_at).getTime()) : null;
  const nextExpires = prevExpMs != null
    ? new Date(Math.min(maxCapMs, prevExpMs + extendMs))
    : null;
  const extendedHours = nextExpires != null && prevExpMs != null
    ? Math.max(0, Math.round((nextExpires.getTime() - prevExpMs) / 3600000))
    : 0;

  await client.query(
    'UPDATE character_hot_loot SET temper_rolls=$2, upgrade_level=$3, expires_at=$4 WHERE id=$1',
    [row.id, nextRolls, nextUpgrade, nextExpires],
  );
  let bonusRespect = 0;
  if (nextUpgrade === curUpgrade) {
    bonusRespect = 150;
    gainRespect(h, ch, bonusRespect);
    await addHotLootPity(client, ch.id, 1, h.owned);
  }
  await h.track(client, ch.account_id, 'hotloot_temper', { lootId: row.id, tier: row.tier, rolls: nextRolls, cost });
  return {
    ok: true,
    op: 'hotloot_temper',
    lootId: String(row.id),
    cost,
    temperRolls: nextRolls,
    maxTemperRolls: HOT_LOOT_OVERCHARGE.MAX_ROLLS,
    upgradeLevel: nextUpgrade,
    extendedHours,
    expiresAt: nextExpires ? nextExpires.toISOString() : null,
    nextCost: nextRolls < HOT_LOOT_OVERCHARGE.MAX_ROLLS ? hotLootTemperCostOf(row.tier, nextRolls) : null,
    ...(bonusRespect > 0 ? { bonusRespect, pityBonus: 1 } : {}),
  };
}

// Wave 10: Wealth-scaled 24h Loadout & Pocket Insurance (1% of liquid + escrowed wealth, $25k-$2.5M).
export async function insureLoadout(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No writing street insurance from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No writing street insurance from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before writing street insurance.');
  if (witproActive(ch)) throw new GameError('witpro', 'No street insurance under witness protection.');
  const escrowedWealth = await activeEscrowedCashOf(client, ch);
  const liquidWealth = Number(ch.cash || 0) + Number(ch.bank || 0) + escrowedWealth;
  const cost = loadoutInsuranceCostOf(liquidWealth);
  if (Number(ch.cash || 0) < cost) {
    throw new GameError('cash', `24h Loadout Insurance costs ${usd(cost)} in pocket cash.`);
  }
  const nowMs = Date.now();
  const curRow = (await client.query(
    'SELECT loadout_insured_until FROM character_tactical_state WHERE actor_id=$1',
    [String(ch.id)],
  )).rows[0];
  const baseMs = curRow?.loadout_insured_until ? Math.max(nowMs, new Date(curRow.loadout_insured_until).getTime()) : nowMs;
  const maxMs = nowMs + 48 * 3600 * 1000;
  if (baseMs >= maxMs - 3600 * 1000) {
    throw new GameError('already', 'Your loadout insurance policy is already topped up (48h max).');
  }
  const until = new Date(Math.min(maxMs, baseMs + LOADOUT_INSURANCE.HOURS * 3600 * 1000));
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'hotloot:insure' });
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, loadout_insured_until)
     VALUES ($1, $2)
     ON CONFLICT (actor_id) DO UPDATE SET loadout_insured_until = $2`,
    [String(ch.id), until],
  );
  await h.track(client, ch.account_id, 'hotloot_insure', { cost, until: until.toISOString() });
  return {
    ok: true,
    op: 'hotloot_insure',
    cost,
    insuredUntil: until.toISOString(),
    insuredSeconds: Math.max(0, Math.ceil((until.getTime() - nowMs) / 1000)),
    lootProtectionPct: 35,
  };
}
