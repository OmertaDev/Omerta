import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// Shared predicates and the house take — the leaf of the social package.
import crypto from 'node:crypto';
import { GameError } from '../game.ts';
import { LOAN, M3, levelOf } from '../rules.ts';

export const uid = () => crypto.randomUUID();

export const now = () => new Date();

export { jailed, safeHoused, hospitalized } from '../rules.ts';

export const isWanted = (ch: DomainValue) => ch && ch.wanted_until && new Date(ch.wanted_until) > new Date(); // LOAN step 4: a WANTED defaulter forfeits omertà (the rat precedent)

export const sleepWindowActive = (ch: DomainValue, acct?: DomainValue) =>
  Boolean(
    ch
    && ch.sleep_until
    && new Date(ch.sleep_until).getTime() > Date.now()
    && !isWanted(ch)
    && !acct?.rat,
  );

export const rookieShielded = (victim: DomainValue, victimAcct?: DomainValue) =>
  Boolean(
    victim
    && !victim.is_npc
    && !victimAcct?.npc_flag
    && levelOf(Number(victim.respect || 0)) < M3.ROOKIE_SHIELD_LVL
    && !isWanted(victim)
    && !victimAcct?.rat,
  );

export async function isBleedingOut(q: Queryable, charId: DomainValue): Promise<boolean> {
  if (!charId) return false;
  const r = (await q.query(
    `SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1`,
    [charId],
  )).rows[0];
  return Boolean(r);
}

export const rand = (a: DomainValue, b: DomainValue) => Math.floor(Math.random() * (b - a + 1)) + a;

export async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ═══════════════════ GANGS (§5.5) ═══════════════════

export const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';
export const canFieldCommand = (h: ActionContext) => canCommand(h) || h.owned.gangRole === 'capo';

export async function assertNoPendingTruceOffer(client: PoolClientLike, gangId: unknown) {
  if (!gangId) return;
  const row = (await client.query(
    'SELECT truce_bps FROM family_war_ops WHERE truce_by=$1 AND truce_bps > 0 LIMIT 1',
    [gangId],
  )).rows[0];
  if (row) {
    throw new GameError('truce_pending', 'Withdraw or settle your pending war truce reparations offer before spending treasury cash.');
  }
}

// ═══════════════════ WARS (§5.5) ═══════════════════
export const warActive = (g: DomainValue) => g && g.war_with && new Date(g.war_until) > new Date();

export async function gangsAtWar(q: Queryable, gangA: DomainValue, gangB: DomainValue): Promise<boolean> {
  if (!gangA || !gangB || String(gangA) === String(gangB)) return false;
  const g = (await q.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [gangA])).rows[0];
  return Boolean(warActive(g) && String(g.war_with) === String(gangB));
}

export const warPairId = (a: DomainValue, b: DomainValue) => [String(a || ''), String(b || '')].sort().join(':');

export async function recordWarBelligerentAccount(
  client: PoolClientLike,
  poolId: string,
  warId: string,
  gangId: string,
  accountId: string,
  warUntilIso: string | null = null,
) {
  if (!poolId || !accountId) return;
  const key = `war_book_roster:${poolId}:${accountId}`;
  const props = JSON.stringify({
    scope: poolId,
    poolId,
    refId: warId,
    warId,
    gangId,
    ...(warUntilIso ? { warUntil: warUntilIso } : {}),
  });
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props)
     VALUES ($1, $2, 'war_book_roster', $3)
     ON CONFLICT (id) DO NOTHING`,
    [key, accountId, props],
  );
  if (gangId) {
    await client.query(
      `INSERT INTO bounty_gang_roster (target_character, kind, gang_id, character_id)
       VALUES ($1, 'war_book', $2, $3)
       ON CONFLICT (target_character, kind, character_id) DO NOTHING`,
      [poolId, gangId, accountId],
    );
  }
}

export async function recordWarContribution(
  client: PoolClientLike,
  gangId: DomainValue,
  enemyGangId: DomainValue,
  characterId: DomainValue,
  pts: DomainValue,
) {
  const add = Math.floor(Number(pts) || 0);
  if (!gangId || !enemyGangId || gangId === enemyGangId || !characterId || add <= 0) return;
  const wid = warPairId(gangId, enemyGangId);
  await client.query(
    `INSERT INTO family_war_contributions (war_id, gang_id, character_id, points, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (war_id, gang_id, character_id)
     DO UPDATE SET points = family_war_contributions.points + EXCLUDED.points, updated_at = now()`,
    [wid, String(gangId), String(characterId), add],
  );
  const openPools = (await client.query(
    "SELECT id FROM war_book_pools WHERE ref_id=$1 AND event_kind='war' AND status='open'",
    [wid],
  )).rows as Array<{ id: string }>;
  if (openPools.length) {
    const cRow = (await client.query('SELECT account_id FROM characters WHERE id=$1', [characterId])).rows[0] as { account_id?: string | null } | undefined;
    if (cRow?.account_id) {
      for (const op of openPools) {
        await recordWarBelligerentAccount(client, String(op.id), wid, String(gangId), String(cRow.account_id));
      }
    }
  }
}

// Wave 7 — Infrastructure War Operations: racket raids (+2), front arson (+2),
// wartime front takeovers (+4), stronghold sieges (+5), and district seizures (+8)
// contribute points to an active war between the two families. `family_war_ops`
// always locks last and stores absolute JS integers.
export async function recordInfrastructureWarPoints(
  client: PoolClientLike,
  attackerGangId: DomainValue,
  defenderGangId: DomainValue,
  pts: DomainValue,
  actorCharId?: DomainValue,
) {
  const add = Math.floor(Number(pts) || 0);
  if (!attackerGangId || !defenderGangId || attackerGangId === defenderGangId || add <= 0) return 0;
  const g = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [attackerGangId])).rows[0];
  if (!warActive(g) || g.war_with !== defenderGangId) return 0;
  const [id1, id2] = [String(attackerGangId), String(defenderGangId)].sort();
  const wid = `${id1}:${id2}`;
  await client.query(
    `INSERT INTO family_war_ops (war_id, mode, pts_a, pts_b, updated_at)
     VALUES ($1, 'skirmish', 0, 0, now())
     ON CONFLICT (war_id) DO NOTHING`,
    [wid],
  );
  const row = (await client.query('SELECT * FROM family_war_ops WHERE war_id=$1 FOR UPDATE', [wid])).rows[0];
  if (!row) return 0;
  if (actorCharId) {
    await recordWarContribution(client, attackerGangId, defenderGangId, actorCharId, add);
  }
  if (String(attackerGangId) === id1) {
    const nextA = Math.floor(Number(row.pts_a || 0)) + add;
    await client.query('UPDATE family_war_ops SET pts_a=$2, updated_at=now() WHERE war_id=$1', [wid, nextA]);
    return nextA;
  }
  const nextB = Math.floor(Number(row.pts_b || 0)) + add;
  await client.query('UPDATE family_war_ops SET pts_b=$2, updated_at=now() WHERE war_id=$1', [wid, nextB]);
  return nextB;
}

// ── FAMILY MATERIAL LOCKER & WAR FOUNDRY ─────────────────────────────────────────────────────────
export const GANG_LOCKER_MATERIALS: Readonly<Record<string, string>> = Object.freeze({
  'mat:scrap_steel': 'Scrap Steel',
  'material:salvaged_steel': 'Salvaged Steel',
  'material:hardened_steel': 'Hardened Steel',
  'mat:wire': 'Copper Wire',
  'mat:salvage_parts': 'Salvage Parts',
});

export const GANG_FOUNDRY_AMMO_PER_STEEL = 40;

const STEEL_LOCKER_KEYS = ['mat:scrap_steel', 'material:salvaged_steel'] as const;

export async function gangMaterialLockerBoard(db: PoolClientLike | { query: PoolClientLike['query'] }, gangId: DomainValue) {
  if (!gangId) return { stocks: {}, totalUnits: 0, topDonors: [], ammoPerSteel: GANG_FOUNDRY_AMMO_PER_STEEL };
  const rows = (await db.query(
    'SELECT template_id, qty FROM gang_material_locker WHERE gang_id=$1 AND qty > 0 ORDER BY template_id ASC',
    [String(gangId)],
  )).rows as Array<{ template_id: string; qty: number | string }>;
  const stocks: Record<string, number> = {};
  let totalUnits = 0;
  for (const r of rows) {
    const q = Math.max(0, Number(r.qty || 0));
    if (q > 0) {
      stocks[String(r.template_id)] = q;
      totalUnits += q;
    }
  }
  const donorRows = (await db.query(
    `SELECT d.account_id, d.total_units,
            COALESCE((SELECT c.name FROM characters c WHERE c.account_id = d.account_id AND c.alive LIMIT 1), 'Legacy Member') AS name
       FROM gang_material_donations d
      WHERE d.gang_id=$1 AND d.total_units > 0
      ORDER BY d.total_units DESC, d.account_id ASC
      LIMIT 8`,
    [String(gangId)],
  )).rows as Array<{ account_id: string; total_units: number | string; name: string }>;
  return {
    stocks,
    totalUnits,
    ammoPerSteel: GANG_FOUNDRY_AMMO_PER_STEEL,
    topDonors: donorRows.map((d) => ({
      accountId: String(d.account_id),
      name: String(d.name),
      totalUnits: Number(d.total_units || 0),
    })),
  };
}

export async function consumeGangLockerMaterial(
  client: PoolClientLike,
  gangId: string,
  templateId: string,
  qty: number,
): Promise<void> {
  const need = Math.floor(Number(qty));
  if (!Number.isFinite(need) || need < 1) throw new GameError('qty', 'Material quantity must be at least 1.');
  if (templateId === 'mat:scrap_steel' || templateId === 'material:salvaged_steel') {
    const order = templateId === 'mat:scrap_steel'
      ? STEEL_LOCKER_KEYS
      : (['material:salvaged_steel', 'mat:scrap_steel'] as const);
    const rows = (await client.query(
      'SELECT template_id, qty FROM gang_material_locker WHERE gang_id=$1 AND template_id = ANY($2::text[]) ORDER BY template_id ASC FOR UPDATE',
      [gangId, [...STEEL_LOCKER_KEYS]],
    )).rows as Array<{ template_id: string; qty: number | string }>;
    const byTpl = new Map(rows.map((r) => [String(r.template_id), Math.max(0, Number(r.qty || 0))]));
    const total = (byTpl.get('mat:scrap_steel') || 0) + (byTpl.get('material:salvaged_steel') || 0);
    if (total < need) {
      throw new GameError('locker_materials', `Family Material Locker needs ${need}× Scrap/Salvaged Steel (holds ${total}).`);
    }
    let rem = need;
    for (const k of order) {
      const avail = byTpl.get(k) || 0;
      const take = Math.min(avail, rem);
      if (take > 0) {
        await client.query(
          'UPDATE gang_material_locker SET qty = qty - $3, updated_at=now() WHERE gang_id=$1 AND template_id=$2',
          [gangId, k, take],
        );
        rem -= take;
      }
      if (rem <= 0) break;
    }
    return;
  }
  const row = (await client.query(
    'SELECT qty FROM gang_material_locker WHERE gang_id=$1 AND template_id=$2 FOR UPDATE',
    [gangId, templateId],
  )).rows[0] as { qty?: number | string } | undefined;
  const avail = Math.max(0, Number(row?.qty || 0));
  if (avail < need) {
    const label = GANG_LOCKER_MATERIALS[templateId] || templateId;
    throw new GameError('locker_materials', `Family Material Locker needs ${need}× ${label} (holds ${avail}).`);
  }
  await client.query(
    'UPDATE gang_material_locker SET qty = qty - $3, updated_at=now() WHERE gang_id=$1 AND template_id=$2',
    [gangId, templateId, need],
  );
}
