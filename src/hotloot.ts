import crypto from 'node:crypto';
import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
import { GameError, notify } from './game.ts';
import { postCityWire } from './citywire.ts';
import { logCollect } from './collection.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import {
  CODEX_MILESTONES,
  HOT_LOOT_CATALOG,
  HOT_LOOT_CONFIG,
  HOT_LOOT_SETS,
  HOT_LOOT_TIERS,
  ROAD_TO_30_MILESTONES,
  dayOf,
  hotDropDistrictOf,
  hotLootArchetypeOf,
  hotLootDropChanceOf,
  hotLootItemOf,
  hotLootSlotsOf,
  hotLootTierOf,
  ladderFx,
  levelOf,
  nerveCapOf,
  pickHotLootItem,
  rollHotLootTier,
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

export function serializeHotLootRow(row: DomainValue, nowMs = Date.now()) {
  const def = hotLootItemOf(row.item_id);
  const tier = hotLootTierOf(row.tier || def?.tier || 'common');
  const expMs = row.expires_at ? new Date(row.expires_at).getTime() : null;
  const remainingSeconds = expMs != null ? Math.max(0, Math.ceil((expMs - nowMs) / 1000)) : null;
  return {
    id: row.id,
    itemId: row.item_id,
    name: def?.name || row.item_id,
    desc: def?.desc || '',
    tier: tier.id,
    tierName: tier.name,
    color: tier.color,
    kind: row.kind || def?.kind || 'gear',
    archetype: def ? hotLootArchetypeOf(def) : null,
    crew: Boolean(def?.crew),
    fx: def?.fx || {},
    equipped: Boolean(row.equipped),
    permanent: expMs == null && (row.kind || def?.kind) === 'gear',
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
    if (!row?.equipped || row?.consumed) continue;
    const expMs = row.expires_at ? new Date(row.expires_at).getTime() : null;
    if (expMs != null && expMs <= nowMs) continue;
    const def = hotLootItemOf(row.item_id || row.itemId);
    if (def?.fx) apply(def.fx);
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
  try {
    await logCollect(client, ch.account_id, 'hotloot', itemDef.id);
  } catch { /* codex log is non-blocking */ }
  // Keep inventory tidy: if over cap, drop oldest unequipped non-immortal common/uncommon item
  const countRes = await client.query(
    `SELECT id FROM character_hot_loot
      WHERE character_id=$1 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      ORDER BY obtained_at DESC`,
    [ch.id],
  );
  if (countRes.rows.length > HOT_LOOT_CONFIG.MAX_INVENTORY) {
    await client.query(
      `DELETE FROM character_hot_loot
        WHERE id IN (
          SELECT id FROM character_hot_loot
           WHERE character_id=$1 AND id <> $3 AND NOT consumed AND NOT equipped AND tier <> 'immortal'
             AND (expires_at IS NULL OR expires_at > now())
           ORDER BY obtained_at ASC
           LIMIT $2
        )`,
      [ch.id, countRes.rows.length - HOT_LOOT_CONFIG.MAX_INVENTORY, id],
    );
  }
  return serializeHotLootRow(res.rows[0], nowMs);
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
    nowMs = Date.now(),
  }: DomainValue,
) {
  const tacRes = await client.query(
    'SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1',
    [String(ch.id)],
  );
  const prevPity = Math.max(0, Number(tacRes.rows[0]?.hot_loot_pity || 0));

  if (!won) {
    const nextPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, prevPity + 1);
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
  const pityReady = prevPity + 1 >= HOT_LOOT_CONFIG.PITY_MAX;
  const overrideP = process.env.HOT_LOOT_DROP_P != null ? Number(process.env.HOT_LOOT_DROP_P) : null;
  const dropP = overrideP != null
    ? Math.max(0, Math.min(1, overrideP))
    : hotLootDropChanceOf({ heat, crimeStreak, isHuman, inHotDropDistrict });
  const roll = Math.random();
  const dropped = pityReady || (dropP > 0 && roll < dropP);

  if (!dropped) {
    const nextPity = Math.min(HOT_LOOT_CONFIG.PITY_MAX, prevPity + 1);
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
  });
  const drop = await grantHotLootItem(client, ch, itemDef, { source: pityReady ? 'loud_pity' : 'loud', nowMs });

  let resetPity = 0;
  try {
    const headStart = (await client.query(
      'SELECT 1 FROM account_codex_milestones WHERE account_id=$1 AND count_req=10 LIMIT 1',
      [ch.account_id],
    )).rows[0];
    if (headStart) resetPity = 1;
  } catch { /* pre-schema fallback */ }
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, $2)
     ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
    [String(ch.id), resetPity],
  );
  if (h.owned?.tactical) h.owned.tactical.hotLootPity = resetPity;

  await h.rngLog(client, ch.id, 'crime:hot_loot', roll, `${drop.tier}:${drop.itemId}${pityReady ? ' (pity)' : ''}`);
  await h.track(client, ch.account_id, 'hot_loot_drop', { tier: drop.tier, itemId: drop.itemId, kind: drop.kind, pityTriggered: pityReady, inHotDropDistrict });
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

  return { drop, pity: resetPity, pityMax: HOT_LOOT_CONFIG.PITY_MAX, pityTriggered: pityReady, inHotDropDistrict };
}

export async function getHotLootBoard(ch: CharacterRecord, client: Queryable, h: ActionContext) {
  const nowMs = Date.now();
  const lvl = levelOf(Number(ch.respect || 0));
  const maxSlots = hotLootSlotsOf(lvl);
  const today = dayOf();
  const [itemsRes, tacRes, msRes, colRes, codexMsRes, giftRes] = await Promise.all([
    client.query(
      `SELECT * FROM character_hot_loot
        WHERE character_id=$1 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
        ORDER BY equipped DESC, obtained_at DESC`,
      [ch.id],
    ),
    client.query(
      `SELECT hot_loot_pity, hot_burner_id, hot_burner_until, hot_burner_jobs_left, hot_burner_fx,
              crew_burner_until, crew_burner_by, crew_burner_fx
         FROM character_tactical_state WHERE actor_id=$1`,
      [String(ch.id)],
    ),
    client.query(
      'SELECT level_req, claimed_at FROM character_road_milestones WHERE character_id=$1',
      [ch.id],
    ),
    client.query(
      "SELECT item_id FROM collection_log WHERE account_id=$1 AND category='hotloot'",
      [ch.account_id],
    ),
    client.query(
      'SELECT count_req FROM account_codex_milestones WHERE account_id=$1',
      [ch.account_id],
    ),
    client.query(
      "SELECT COUNT(*)::int AS n FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='hot_loot_gift'",
      [ch.account_id, today],
    ),
  ]);
  const gangId = h.owned?.gang?.id || h.owned?.gangId || null;
  const crewId = h.owned?.crewId || null;
  let crewMates: { id: string; name: string; level: number }[] = [];
  if (gangId) {
    const mRes = await client.query(
      `SELECT c.id, c.name, c.respect FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1 AND c.id <> $2
        ORDER BY c.respect DESC LIMIT 25`,
      [gangId, ch.id],
    );
    crewMates = mRes.rows.map((r: DomainValue) => ({ id: r.id, name: r.name, level: levelOf(Number(r.respect || 0)) }));
  } else if (crewId) {
    const mRes = await client.query(
      `SELECT c.id, c.name, c.respect FROM crew_members cm
         JOIN characters c ON c.account_id = cm.account_id AND c.alive
        WHERE cm.crew_id=$1 AND c.id <> $2
        ORDER BY c.respect DESC LIMIT 25`,
      [crewId, ch.id],
    );
    crewMates = mRes.rows.map((r: DomainValue) => ({ id: r.id, name: r.name, level: levelOf(Number(r.respect || 0)) }));
  }
  const giftsUsedToday = Number(giftRes.rows[0]?.n || 0);
  const giftsLeftToday = Math.max(0, HOT_LOOT_CONFIG.GIFT_MAX_DAY - giftsUsedToday);
  const claimedCodexSet = new Set(codexMsRes.rows.map((r: DomainValue) => Number(r.count_req)));
  const hotDrop = hotDropDistrictOf(nowMs);
  const inHotDropDistrict = ch.loc === hotDrop.districtId;
  const tacRow = tacRes.rows[0] || {};
  const claimedSet = new Set(msRes.rows.map((r: DomainValue) => Number(r.level_req)));
  const items = itemsRes.rows.map((r: DomainValue) => serializeHotLootRow(r, nowMs));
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
      .filter((r: DomainValue) => Boolean(r.equipped))
      .map((r: DomainValue) => ({
        id: r.id,
        item_id: r.item_id,
        equipped: true,
        consumed: false,
        expires_at: r.expires_at,
      }));
    const unequippedCounts: Record<string, number> = {};
    for (const r of itemsRes.rows) {
      if (!r.equipped && r.kind) {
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
  const codexItems = HOT_LOOT_CATALOG.map((item) => {
    const tier = hotLootTierOf(item.tier);
    const discovered = discoveredSet.has(item.id);
    const minLvl = Number(item.minLvl || 1);
    return {
      id: item.id,
      name: discovered ? item.name : '???',
      tier: tier.id,
      tierName: tier.name,
      color: tier.color,
      kind: item.kind,
      archetype: hotLootArchetypeOf(item),
      minLvl,
      discovered,
      unlocked: lvl >= minLvl,
      desc: discovered ? item.desc : `Undiscovered — Go Loud at Level ${minLvl}+`,
    };
  });

  return {
    level: lvl,
    slots: { used: equipped.length, max: maxSlots, nextSlotLevel: maxSlots < 2 ? HOT_LOOT_CONFIG.SLOT2_MIN_LVL : null },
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
    codexItems,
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
  const lvl = levelOf(Number(ch.respect || 0));
  const maxSlots = hotLootSlotsOf(lvl);
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or has cooled off.');
  if (row.kind !== 'gear') throw new GameError('not_gear', 'Burners cannot be equipped — activate them instead.');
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
  const nowMs = Date.now();
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That burner is missing or already spent.');
  if (row.kind !== 'burner') throw new GameError('not_burner', 'Equip Hot Gear instead of activating it.');
  const def = hotLootItemOf(row.item_id);
  if (!def) throw new GameError('not_found', 'Unknown burner item.');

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
      // Apply to self + all living family/crew members
      const gangId = h.owned?.gang?.id || null;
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
      } else if (crewId) {
        const members = (await client.query(
          `SELECT c.id FROM crew_members cm
             JOIN characters c ON c.account_id = cm.account_id AND c.alive
            WHERE cm.crew_id=$1`,
          [crewId],
        )).rows;
        for (const m of members) targetIds.add(String(m.id));
      }
      for (const tid of targetIds) {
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
  const row = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE id=$1 AND character_id=$2 AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      FOR UPDATE`,
    [String(lootId || ''), ch.id],
  )).rows[0];
  if (!row) throw new GameError('not_found', 'That Hot Loot piece is missing or already gone.');
  if (row.tier === 'immortal') throw new GameError('immortal_permanent', 'Immortal pieces cannot be salvaged.');

  const tier = hotLootTierOf(row.tier);
  const pityGain = Math.max(1, Number(tier.salvagePity || 1));
  await client.query('UPDATE character_hot_loot SET consumed=true, equipped=false WHERE id=$1', [row.id]);
  const tacRes = await client.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
     VALUES ($1, LEAST($3::int, $2::int))
     ON CONFLICT (actor_id) DO UPDATE
       SET hot_loot_pity = LEAST($3::int, character_tactical_state.hot_loot_pity + $2::int)
     RETURNING hot_loot_pity`,
    [String(ch.id), pityGain, HOT_LOOT_CONFIG.PITY_MAX],
  );
  const pity = Number(tacRes.rows[0]?.hot_loot_pity || 0);
  return {
    ok: true,
    salvagedId: row.id,
    pityGain,
    pity,
    pityMax: HOT_LOOT_CONFIG.PITY_MAX,
    board: await getHotLootBoard(ch, client, h),
  };
}

export async function claimRoadMilestone(ch: CharacterRecord, levelReq: DomainValue, client: PoolClientLike, h: ActionContext) {
  const targetLvl = Number(levelReq);
  const milestone = ROAD_TO_30_MILESTONES.find((m) => m.level === targetLvl);
  if (!milestone) throw new GameError('bad_milestone', 'Unknown Road to 30 milestone.');
  const curLvl = levelOf(Number(ch.respect || 0));
  if (curLvl < milestone.level) {
    throw new GameError('level_locked', `Reach level ${milestone.level} to claim ${milestone.title}.`);
  }
  const ins = await client.query(
    `INSERT INTO character_road_milestones (character_id, level_req)
     VALUES ($1, $2)
     ON CONFLICT (character_id, level_req) DO NOTHING
     RETURNING level_req`,
    [ch.id, milestone.level],
  );
  if (!ins.rows.length) throw new GameError('already_claimed', 'You already claimed that Road to 30 milestone.');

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
  const targetCount = Number(countReq);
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
    const mainDef = pickHotLootItem(grantTier, Math.random(), { kind: milestone.kind, level: Math.max(curLvl, 20) });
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
      `SELECT c.id, c.account_id, c.name FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1 AND c.id=$2 LIMIT 1`,
      [gangId, targetId],
    )).rows[0];
  }
  if (!targetRow && crewId) {
    targetRow = (await client.query(
      `SELECT c.id, c.account_id, c.name FROM crew_members cm
         JOIN characters c ON c.account_id = cm.account_id AND c.alive
        WHERE cm.crew_id=$1 AND c.id=$2 LIMIT 1`,
      [crewId, targetId],
    )).rows[0];
  }
  if (!targetRow) {
    throw new GameError('not_crewmate', 'That player is not a living member of your Family or Crew.');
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
  const def = hotLootItemOf(row.item_id);
  try { await logCollect(client, targetRow.account_id, 'hotloot', row.item_id); } catch { /* non-blocking */ }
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
