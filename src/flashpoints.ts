import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from './types.ts';
import { GameError, bus, ledger } from './game.ts';
import { FLASHPOINT_MERC_FEE, flashpointOf, hospitalized, jailed, levelOf, safeHoused, usd, witproActive } from './rules.ts';
import { activeReferendumEffects } from './referendum.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { recordInfrastructureWarPoints, warActive, warPairId } from './social/shared.ts';

export interface FlashpointRoleDef {
  readonly id: 'lookout' | 'wheelman' | 'muscle' | 'fixer';
  readonly name: string;
  readonly stat: 'cunning' | 'speed' | 'muscle';
  readonly desc: string;
}

export const FLASHPOINT_ROLES: readonly FlashpointRoleDef[] = Object.freeze([
  Object.freeze({ id: 'lookout', name: 'Lookout', stat: 'cunning', desc: 'Watches precinct traffic and calls the clean window.' }),
  Object.freeze({ id: 'wheelman', name: 'Wheelman', stat: 'speed', desc: 'Stages getaway lanes out of the flashpoint district.' }),
  Object.freeze({ id: 'muscle', name: 'Heavy Muscle', stat: 'muscle', desc: 'Locks the room down so the crew clears the take.' }),
  Object.freeze({ id: 'fixer', name: 'Street Fixer', stat: 'cunning', desc: 'Bribing block contacts and fencing the take fast.' }),
]);

export const FLASHPOINT_COOP_NERVE = 8;
export const FLASHPOINT_COOP_MIN_CREW = 2;

export function currentFlashpointSlot(): number {
  return flashpointOf().slot;
}

// Canonical lock-hook helper for Flashpoint Co-op joins (R2-H4-003):
// ALWAYS acquires pg_advisory_xact_lock('flashpoint_coop:' || slot) BEFORE locking sorted characters,
// matching settleClosedFlashpoints -> settleSlotInClient across HTTP routes and /v1/agent/act.
export function createFlashpointCoopLockHooks(accountId?: string, slot = currentFlashpointSlot()) {
  const lockedIds = new Set<string>();
  return {
    slot,
    lockedIds,
    beforeCharacterLock: async (client: PoolClientLike, hookAccountId?: string) => {
      const targetAccountId = String(accountId || hookAccountId || '');
      lockedIds.clear();
      await client.query("SELECT pg_advisory_xact_lock(hashtext('flashpoint_coop:' || $1::text))", [String(slot)]);
      const meRow = targetAccountId
        ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [targetAccountId])).rows[0] as { id?: string } | undefined
        : undefined;
      const peerRows = (await client.query(
        'SELECT character_id FROM flashpoint_contributions WHERE slot=$1 AND NOT settled',
        [slot],
      )).rows as Array<{ character_id?: string }>;
      const ids = [...new Set([meRow?.id, ...peerRows.map((r) => r.character_id)].filter((x): x is string => Boolean(x)))].sort();
      for (const cid of ids) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        lockedIds.add(cid);
      }
      return { slot, lockedIds: ids };
    },
  };
}

interface ContribRow {
  slot: number | string;
  role_id: string;
  character_id: string;
  account_id: string;
  character_name: string;
  district: string;
  power: number | string;
  contributed_at: string | Date;
  settled: boolean;
  payout_cash: number | string;
  payout_respect: number | string;
}

export interface FlashpointCoopBoard {
  slot: number;
  districtId: string;
  districtName: string;
  title: string;
  summary: string;
  endsAt: string;
  remainingSeconds: number;
  nerveCost: number;
  minCrew: number;
  here: boolean;
  settled: boolean;
  weekendSurgeActive: boolean;
  joinedRole: string | null;
  filledCount: number;
  totalRoles: number;
  estimatedShareCash: number;
  mercFee: number;
  canHireMerc: boolean;
  roles: Array<{
    id: string;
    name: string;
    stat: string;
    desc: string;
    takenBy: string | null;
    isMine: boolean;
    payoutCash: number;
    payoutRespect: number;
  }>;
  lastWindow: {
    slot: number;
    district: string;
    crewCount: number;
    settled: boolean;
    totalCash: number;
  } | null;
}

function roleDefOf(roleId: unknown): FlashpointRoleDef | null {
  const key = String(roleId || '').trim().toLowerCase();
  return FLASHPOINT_ROLES.find((r) => r.id === key) || null;
}

function powerOf(ch: CharacterRecord, role: FlashpointRoleDef): number {
  const raw = Number(ch[role.stat] || 5);
  return Math.max(5, Math.min(500, Math.floor(raw)));
}

function isWeekendUtc(nowMs = Date.now()): boolean {
  const dow = new Date(nowMs).getUTCDay();
  return dow === 0 || dow === 5 || dow === 6;
}

function computePool(
  rows: readonly ContribRow[],
  weekendSurge = false,
): { perHeadCash: number; perHeadRespect: number; pityBonus: number; steelBonus: number } {
  const count = Math.max(1, rows.length);
  const totalPower = rows.reduce((sum, r) => sum + Math.max(5, Number(r.power || 10)), 0);
  const avgPower = totalPower / count;
  const powerScale = Math.min(1, Math.pow(Math.max(0, avgPower) / 30, 1.5));
  const fullCrew = count >= FLASHPOINT_ROLES.length;
  const fullBonus = fullCrew ? 1.25 : 1.0;
  const baseCash = Math.floor(36_000 * powerScale);
  const totalCash = Math.floor((baseCash + Math.min(120_000, totalPower * 120)) * fullBonus);
  const perHeadCash = Math.floor(totalCash / count);
  const powerRepBonus = Math.min(40, Math.floor(Math.max(0, totalPower - 120) / 10));
  const baseRep = Math.max(4, Math.round((fullCrew ? 28 : 16) * powerScale)) + powerRepBonus;
  const perHeadRespect = Math.round(baseRep * (weekendSurge ? 1.5 : 1));
  const pityBonus = avgPower >= 15 ? (fullCrew ? 2 : 1) + (weekendSurge ? 1 : 0) : 0;
  const steelBonus = fullCrew ? 1 : 0;
  return { perHeadCash, perHeadRespect, pityBonus, steelBonus };
}

async function settleSlotInClient(
  client: PoolClientLike,
  slot: number,
  activeCh: CharacterRecord | null,
  notifyFn?: ActionContext['notify'],
  prelockedCharIds?: ReadonlySet<string> | null,
): Promise<{ settled: boolean; payoutCash: number; payoutRespect: number; paidCount: number }> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('flashpoint_coop:' || $1::text))", [String(slot)]);
  const rows = (await client.query(
    'SELECT * FROM flashpoint_contributions WHERE slot=$1 AND NOT settled ORDER BY role_id ASC FOR UPDATE',
    [slot],
  )).rows as ContribRow[];

  if (rows.length < FLASHPOINT_COOP_MIN_CREW) {
    return { settled: false, payoutCash: 0, payoutRespect: 0, paidCount: 0 };
  }

  const refEffects = await activeReferendumEffects(client);
  const weekendSurge = Boolean(refEffects.weekendFlashpointSurge && isWeekendUtc());
  const { perHeadCash, perHeadRespect, pityBonus, steelBonus } = computePool(rows, weekendSurge);
  const charIds = [...new Set(rows.map((r) => String(r.character_id)))].sort();
  const livingIds = new Set<string>();
  const charLvlById = new Map<string, number>();
  const gangCounts = new Map<string, number>();
  for (const cid of charIds) {
    if (cid.startsWith('MERC:')) continue;
    if (activeCh && String(activeCh.id) === cid) {
      if (activeCh.alive !== false) {
        livingIds.add(cid);
        charLvlById.set(cid, levelOf(Number(activeCh.respect || 0)));
      }
      continue;
    }
    if (prelockedCharIds && !prelockedCharIds.has(cid)) {
      throw new GameError('contention', 'Flashpoint crew shifted while settling — retry.');
    }
    const cRes = await client.query('SELECT id, respect FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
    if (cRes.rows.length > 0) {
      livingIds.add(cid);
      charLvlById.set(cid, levelOf(Number(cRes.rows[0].respect || 0)));
    }
  }
  if (livingIds.size >= 2) {
    await client.query('SAVEPOINT fp_gm_lookup');
    try {
      const gmRows = (await client.query(
        'SELECT character_id, gang_id FROM gang_members WHERE character_id = ANY($1::text[])',
        [[...livingIds]],
      )).rows as Array<{ character_id: string; gang_id: string }>;
      for (const gm of gmRows) {
        gangCounts.set(gm.gang_id, (gangCounts.get(gm.gang_id) || 0) + 1);
      }
      await client.query('RELEASE SAVEPOINT fp_gm_lookup');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT fp_gm_lookup').catch(() => {});
    }
  }

  let paidCount = 0;
  for (const row of rows) {
    const cid = String(row.character_id);
    const isLiving = livingIds.has(cid);
    const cashAward = isLiving ? perHeadCash : 0;
    const repAward = isLiving ? perHeadRespect : 0;
    const steelAward = isLiving && steelBonus > 0 && (charLvlById.get(cid) || 1) >= 30 ? steelBonus : 0;
    if (isLiving) {
      paidCount++;
      if (activeCh && String(activeCh.id) === cid) {
        activeCh.cash = Number(activeCh.cash || 0) + cashAward;
        activeCh.respect = Number(activeCh.respect || 0) + repAward;
        if (steelAward > 0) activeCh.shipment = Number(activeCh.shipment || 0) + steelAward;
      } else {
        const updatedCh = (await client.query(
          'UPDATE characters SET cash = cash + $2, respect = respect + $3, shipment = COALESCE(shipment, 0) + $4 WHERE id=$1 AND alive RETURNING id, alive, respect',
          [cid, cashAward, repAward, steelAward],
        )).rows[0] as CharacterRecord | undefined;
        if (updatedCh && repAward > 0) {
          await recordDeedBenefitEligibility(client, updatedCh);
        }
      }
      await ledger(client, {
        characterId: cid,
        currency: 'cash',
        amount: cashAward,
        reason: 'heist:flashpoint',
        counterparty: `slot:${slot}`,
      });
      await client.query('SAVEPOINT fp_tactical_pity');
      try {
        await client.query(
          `INSERT INTO character_tactical_state (actor_id, hot_loot_pity)
           VALUES ($1, $2)
           ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity = character_tactical_state.hot_loot_pity + $2`,
          [cid, pityBonus],
        );
        await client.query('RELEASE SAVEPOINT fp_tactical_pity');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT fp_tactical_pity').catch(() => {});
      }
      if (notifyFn) {
        await notifyFn(client, cid, 'flashpoint_coop', {
          slot,
          district: row.district,
          cash: cashAward,
          respect: repAward,
          pityBonus,
          ...(steelAward > 0 ? { steel: steelAward } : {}),
          crewCount: rows.length,
        });
      }
      bus.emit(`me:${cid}`, {
        type: 'flashpoint_coop',
        slot,
        district: row.district,
        cash: cashAward,
        respect: repAward,
      });
    }
    await client.query(
      'UPDATE flashpoint_contributions SET settled=true, payout_cash=$3, payout_respect=$4 WHERE slot=$1 AND role_id=$2',
      [slot, row.role_id, cashAward, repAward],
    );
  }
  const eligibleGangs = [...gangCounts.entries()]
    .filter(([, n]) => n >= 2)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const warUpdates: Array<{ gangId: string; warWith: string; pairId: string }> = [];
  for (const [gid] of eligibleGangs) {
    const gRow = (await client.query('SELECT id, war_with, war_until FROM gangs WHERE id=$1', [gid])).rows[0];
    if (gRow && warActive(gRow) && gRow.war_with) {
      const idStr = String(gRow.id);
      const enemyStr = String(gRow.war_with);
      warUpdates.push({ gangId: idStr, warWith: enemyStr, pairId: warPairId(idStr, enemyStr) });
    }
  }
  warUpdates.sort((a, b) => (a.pairId < b.pairId ? -1 : a.pairId > b.pairId ? 1 : a.gangId < b.gangId ? -1 : a.gangId > b.gangId ? 1 : 0));
  for (const wu of warUpdates) {
    await client.query('SAVEPOINT fp_war_pts');
    try {
      await recordInfrastructureWarPoints(client, wu.gangId, wu.warWith, 2);
      await client.query('RELEASE SAVEPOINT fp_war_pts');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT fp_war_pts').catch(() => {});
    }
  }

  bus.emit('streets', {
    type: 'flashpoint_coop_done',
    slot,
    district: rows[0]?.district || 'docks',
    crewCount: rows.length,
    perHeadCash,
  });

  return { settled: true, payoutCash: perHeadCash, payoutRespect: perHeadRespect, paidCount };
}

export async function settleClosedFlashpoints(pool: DbPool): Promise<number> {
  const currentSlot = flashpointOf().slot;
  const pendingSlots = (await pool.query(
    `SELECT slot, COUNT(*)::int AS n
       FROM flashpoint_contributions
      WHERE NOT settled AND slot < $1
      GROUP BY slot
     HAVING COUNT(*) >= $2
      ORDER BY slot ASC
      LIMIT 6`,
    [currentSlot, FLASHPOINT_COOP_MIN_CREW],
  )).rows as Array<{ slot: number | string; n: number | string }>;

  let settledSlots = 0;
  for (const ps of pendingSlots) {
    const slotNum = Number(ps.slot);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await settleSlotInClient(client, slotNum, null);
      await client.query('COMMIT');
      if (res.settled) settledSlots++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return settledSlots;
}

export async function flashpointCoopBoard(
  client: PoolClientLike,
  ch: CharacterRecord,
  accountId: string,
): Promise<FlashpointCoopBoard> {
  const fp = flashpointOf();
  const rows = (await client.query(
    'SELECT * FROM flashpoint_contributions WHERE slot=$1 ORDER BY contributed_at ASC',
    [fp.slot],
  )).rows as ContribRow[];

  const prevRows = (await client.query(
    'SELECT slot, district, settled, payout_cash FROM flashpoint_contributions WHERE slot=$1',
    [fp.slot - 1],
  )).rows as Array<{ slot: number | string; district: string; settled: boolean; payout_cash: number | string }>;

  const byRole = new Map<string, ContribRow>();
  let joinedRole: string | null = null;
  let settled = false;
  for (const r of rows) {
    byRole.set(String(r.role_id), r);
    if (String(r.account_id) === accountId) joinedRole = String(r.role_id);
    if (r.settled) settled = true;
  }

  const previewRows: ContribRow[] = rows.length
    ? rows
    : [{
      slot: fp.slot,
      role_id: 'lookout',
      character_id: String(ch.id),
      account_id: accountId,
      character_name: String(ch.name),
      district: fp.districtId,
      power: Math.max(10, Number(ch.cunning || 10)),
      contributed_at: new Date(),
      settled: false,
      payout_cash: 0,
      payout_respect: 0,
    }];
  const refEffects = await activeReferendumEffects(client);
  const weekendSurgeActive = Boolean(refEffects.weekendFlashpointSurge && isWeekendUtc());
  const { perHeadCash } = computePool(previewRows, weekendSurgeActive);

  return {
    slot: fp.slot,
    districtId: fp.districtId,
    districtName: fp.districtName,
    title: fp.title,
    summary: fp.summary,
    endsAt: fp.endsAt,
    remainingSeconds: fp.remainingSeconds,
    nerveCost: FLASHPOINT_COOP_NERVE,
    minCrew: FLASHPOINT_COOP_MIN_CREW,
    here: String(ch.loc || '') === fp.districtId,
    settled,
    weekendSurgeActive,
    joinedRole,
    filledCount: rows.length,
    totalRoles: FLASHPOINT_ROLES.length,
    estimatedShareCash: perHeadCash,
    mercFee: FLASHPOINT_MERC_FEE,
    canHireMerc: Boolean(joinedRole && !settled && rows.length < FLASHPOINT_ROLES.length && String(ch.loc || '') === fp.districtId),
    roles: FLASHPOINT_ROLES.map((role) => {
      const taken = byRole.get(role.id) || null;
      return {
        id: role.id,
        name: role.name,
        stat: role.stat,
        desc: role.desc,
        takenBy: taken ? String(taken.character_name) : null,
        isMine: Boolean(taken && String(taken.account_id) === accountId),
        payoutCash: taken ? Number(taken.payout_cash || 0) : 0,
        payoutRespect: taken ? Number(taken.payout_respect || 0) : 0,
      };
    }),
    lastWindow: prevRows.length
      ? {
        slot: fp.slot - 1,
        district: String(prevRows[0].district),
        crewCount: prevRows.length,
        settled: prevRows.some((r) => Boolean(r.settled)),
        totalCash: prevRows.reduce((s, r) => s + Number(r.payout_cash || 0), 0),
      }
      : null,
  };
}

export async function joinFlashpointCoop(
  ch: CharacterRecord,
  roleIdInput: unknown,
  client: PoolClientLike,
  h: ActionContext,
  opts: { expectedSlot?: number; prelockedCharIds?: ReadonlySet<string> | null } = {},
) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot join a Flashpoint Co-op from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before joining a Flashpoint Co-op.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot work a Flashpoint Co-op from witness protection.');

  if (typeof roleIdInput === 'string' && roleIdInput.includes('\0')) {
    throw new GameError('bad_request', 'Invalid control character in input.');
  }
  const role = roleDefOf(roleIdInput);
  if (!role) {
    throw new GameError('bad_role', `Valid Flashpoint roles: ${FLASHPOINT_ROLES.map((r) => r.id).join(', ')}.`);
  }

  const fp = flashpointOf();
  if (opts.expectedSlot !== undefined && fp.slot !== opts.expectedSlot) {
    throw new GameError('contention', 'Flashpoint window just rotated — retry.');
  }
  if (String(ch.loc || '') !== fp.districtId) {
    throw new GameError('district', `Travel to ${fp.districtName} to join the live Flashpoint Co-op.`, { district: fp.districtId });
  }
  if (Number(ch.nerve || 0) < FLASHPOINT_COOP_NERVE) {
    throw new GameError('nerve', `Joining the Flashpoint Co-op takes ${FLASHPOINT_COOP_NERVE} nerve.`);
  }

  await client.query("SELECT pg_advisory_xact_lock(hashtext('flashpoint_coop:' || $1::text))", [String(fp.slot)]);
  const existing = (await client.query(
    'SELECT * FROM flashpoint_contributions WHERE slot=$1 ORDER BY role_id ASC FOR UPDATE',
    [fp.slot],
  )).rows as ContribRow[];

  if (existing.some((r) => Boolean(r.settled))) {
    throw new GameError('flashpoint_settled', 'This 2-hour Flashpoint Co-op has already been pulled — wait for the next window.');
  }
  if (existing.some((r) => String(r.account_id) === String(h.accountId))) {
    throw new GameError('already_joined', 'Your account already holds a seat on this Flashpoint Co-op.');
  }
  if (existing.some((r) => String(r.role_id) === role.id)) {
    throw new GameError('role_taken', `${role.name} is already claimed — pick another open role.`);
  }

  const power = powerOf(ch, role);

  await client.query('SAVEPOINT fp_coop_ins');
  try {
    await client.query(
      `INSERT INTO flashpoint_contributions
         (slot, role_id, character_id, account_id, character_name, district, power)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [fp.slot, role.id, String(ch.id), String(h.accountId), String(ch.name), fp.districtId, power],
    );
    await client.query('RELEASE SAVEPOINT fp_coop_ins');
  } catch (err: unknown) {
    await client.query('ROLLBACK TO SAVEPOINT fp_coop_ins').catch(() => {});
    const pgCode = (err as { code?: string } | null)?.code;
    if (pgCode === '23505') {
      throw new GameError('role_taken', `${role.name} was just claimed — pick another open role.`);
    }
    throw err;
  }
  ch.nerve = Number(ch.nerve || 0) - FLASHPOINT_COOP_NERVE;

  const filled = existing.length + 1;
  let settled = false;
  let payoutCash = 0;
  let payoutRespect = 0;

  if (filled >= FLASHPOINT_ROLES.length) {
    const res = await settleSlotInClient(client, fp.slot, ch, h.notify, opts.prelockedCharIds || null);
    settled = res.settled;
    payoutCash = res.payoutCash;
    payoutRespect = res.payoutRespect;
  }

  return {
    ok: true,
    flashpointCoop: true,
    slot: fp.slot,
    roleId: role.id,
    roleName: role.name,
    districtId: fp.districtId,
    districtName: fp.districtName,
    nerveSpent: FLASHPOINT_COOP_NERVE,
    filled,
    totalRoles: FLASHPOINT_ROLES.length,
    settled,
    payoutCash,
    payoutRespect,
    summary: settled
      ? `Flashpoint Co-op pulled in ${fp.districtName}! Your share: ${usd(payoutCash)} + ${payoutRespect} respect.`
      : `Locked in ${role.name} for ${fp.districtName} Flashpoint (${filled}/${FLASHPOINT_ROLES.length} roles filled).`,
  };
}

// Wave 12 — Paid AI Syndicate Mercenary seat-fill for District Flashpoint Co-op.
// Lets a committed player fill an open role for $25,000 pocket cash (burned as heist:flashpoint_merc,
// merc takes $0 payout -> zero minting) so solo / off-peak players can always settle a Flashpoint.
export async function hireFlashpointMerc(
  ch: CharacterRecord,
  optsInput: { roleId?: unknown; settleNow?: boolean } | string | null | undefined,
  client: PoolClientLike,
  h: ActionContext,
  opts: { expectedSlot?: number; prelockedCharIds?: ReadonlySet<string> | null } = {},
) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot hire a Flashpoint mercenary from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before hiring a Flashpoint mercenary.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot hire a Flashpoint mercenary under witness protection.');

  const parsed = typeof optsInput === 'string'
    ? { roleId: optsInput, settleNow: false }
    : (optsInput && typeof optsInput === 'object' ? optsInput : {});
  const fp = flashpointOf();
  if (opts.expectedSlot !== undefined && fp.slot !== opts.expectedSlot) {
    throw new GameError('contention', 'Flashpoint window just rotated — retry.');
  }
  if (String(ch.loc || '') !== fp.districtId) {
    throw new GameError('district', `Travel to ${fp.districtName} to hire a Flashpoint mercenary.`, { district: fp.districtId });
  }
  if (Number(ch.cash || 0) < FLASHPOINT_MERC_FEE) {
    throw new GameError('cash', `Hiring a Syndicate Mercenary costs ${usd(FLASHPOINT_MERC_FEE)} in pocket cash.`);
  }

  await client.query("SELECT pg_advisory_xact_lock(hashtext('flashpoint_coop:' || $1::text))", [String(fp.slot)]);
  const existing = (await client.query(
    'SELECT * FROM flashpoint_contributions WHERE slot=$1 ORDER BY role_id ASC FOR UPDATE',
    [fp.slot],
  )).rows as ContribRow[];

  if (existing.some((r) => Boolean(r.settled))) {
    throw new GameError('flashpoint_settled', 'This 2-hour Flashpoint Co-op has already settled.');
  }
  if (!existing.some((r) => String(r.account_id) === String(h.accountId))) {
    throw new GameError('not_joined', 'Join a Flashpoint role first before hiring a Syndicate Mercenary.');
  }
  const takenRoles = new Set(existing.map((r) => String(r.role_id)));
  const wantedRole = parsed.roleId ? roleDefOf(parsed.roleId) : FLASHPOINT_ROLES.find((r) => !takenRoles.has(r.id)) || null;
  if (!wantedRole) {
    throw new GameError('full', 'All four Flashpoint roles are already filled.');
  }
  if (takenRoles.has(wantedRole.id)) {
    throw new GameError('role_taken', `${wantedRole.name} is already claimed — pick another open role.`);
  }

  const mercId = `MERC:${fp.slot}:${wantedRole.id}`;
  ch.cash = Number(ch.cash || 0) - FLASHPOINT_MERC_FEE;
  await ledger(client, {
    characterId: ch.id,
    currency: 'cash',
    amount: -FLASHPOINT_MERC_FEE,
    reason: 'heist:flashpoint_merc',
    counterparty: `slot:${fp.slot}`,
  });

  await client.query(
    `INSERT INTO flashpoint_contributions
       (slot, role_id, character_id, account_id, character_name, district, power)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [fp.slot, wantedRole.id, mercId, mercId, 'Syndicate Mercenary [AI]', fp.districtId, 28],
  );

  const filled = existing.length + 1;
  let settled = false;
  let payoutCash = 0;
  let payoutRespect = 0;
  if (filled >= FLASHPOINT_ROLES.length || (Boolean(parsed.settleNow) && filled >= FLASHPOINT_COOP_MIN_CREW)) {
    const res = await settleSlotInClient(client, fp.slot, ch, h.notify, opts.prelockedCharIds || null);
    settled = res.settled;
    payoutCash = res.payoutCash;
    payoutRespect = res.payoutRespect;
  }

  return {
    ok: true,
    op: 'flashpoint_merc',
    slot: fp.slot,
    roleId: wantedRole.id,
    roleName: wantedRole.name,
    fee: FLASHPOINT_MERC_FEE,
    filled,
    totalRoles: FLASHPOINT_ROLES.length,
    settled,
    payoutCash,
    payoutRespect,
    summary: settled
      ? `Syndicate Mercenary locked ${wantedRole.name} and pulled the ${fp.districtName} Flashpoint! Your share: ${usd(payoutCash)} + ${payoutRespect} respect.`
      : `Hired Syndicate Mercenary (${usd(FLASHPOINT_MERC_FEE)}) for ${wantedRole.name} (${filled}/${FLASHPOINT_ROLES.length} roles filled).`,
  };
}
