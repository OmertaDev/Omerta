import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// Families — founding, membership, tribute, wars and turf.
import { GameError, bumpFamilyTask, bumpMastery, masteryFx, bus, ledger, cleanText, notify } from '../game.ts';
import { DISTRICTS, M3, M8, MAP, SOV, TURF_PAYROLL, districtNeighbours, ROSTER_POSTS, rosterPostOf, rosterMult, levelOf, dayOf, seasonIdxOf, territoryBuildCost, territoryTierOf, worldNpcOf, liberationCost, DIPLOMACY, cityHourOf, seasonFx, CHARTERS, familyCharterOf, charterFx, FAMILY_CHARTER, FAMILY_CHARTER_CASH_REFOUND, inHole, witproActive, usd , coolLeft, coolWait, hasMasteryUnlock } from '../rules.ts';
import { seizeTerritoryRackets, releaseTerritoryRackets, empireOverextensionOf } from '../territory.ts';
import { releaseFrontierHolds, outfitStrengthFrac } from '../world.ts';
import { releaseFamilyHolds } from '../npcwar.ts';
import { activeDecree } from '../commission.ts';
import { pactActive, coalitionDiscountActive, dissolveDiplomacy, sharedActiveCoalition } from '../diplomacy.ts';
import { sovGarrisonBonus, razeSov, dissolveSov, windowOpen } from '../sov.ts';
import { runEstate } from './estate.ts';
import { assertNoPendingTruceOffer, canCommand, canFieldCommand, consumeGangLockerMaterial, gangMaterialLockerBoard, GANG_FOUNDRY_AMMO_PER_STEEL, GANG_LOCKER_MATERIALS, hospitalized, isBleedingOut, jailed, now, recordInfrastructureWarPoints, recordWarBelligerentAccount, safeHoused, uid, warActive, warPairId } from './shared.ts';
import { consumeMaterial, consumeSteelMaterial, isSteelMaterialTemplate } from '../items.ts';
import { postPower, rosterBoard, rosterEffects } from '../roster.ts';
import { openWarBookPool, settleWarBookPool } from '../casino.ts';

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

// ═══════════════════ GANGS (§5.5) ═══════════════════
async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  if (!gangId) return null;
  const row = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0];
  return row ? String(row.role) : null;
}

function assertGangCommandActor(ch: CharacterRecord, verb: string) {
  if (inHole(ch)) throw new GameError('hole', `You're in the hole — cannot ${verb} from solitary.`);
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${verb} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${verb}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${verb}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${verb} under witness protection.`);
}

async function recordBossPairWarTruce(
  client: PoolClientLike,
  gangAId: DomainValue,
  gangBId: DomainValue,
  truceUntil: Date,
  explicitBossAccountA: string | null = null,
) {
  if (!gangAId || !gangBId || String(gangAId) === String(gangBId)) return;
  const rows = (await client.query(
    `SELECT gm.gang_id, c.account_id
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id IN ($1, $2) AND gm.role = 'boss'`,
    [String(gangAId), String(gangBId)],
  )).rows as Array<{ gang_id: string; account_id: string }>;
  const bossA = explicitBossAccountA
    || rows.find((r) => String(r.gang_id) === String(gangAId))?.account_id
    || null;
  const bossB = rows.find((r) => String(r.gang_id) === String(gangBId))?.account_id || null;
  if (!bossA || !bossB || String(bossA) === String(bossB)) return;
  const [ba1, ba2] = [String(bossA), String(bossB)].sort();
  await client.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id, claimed_at)
     VALUES ($1, 0, 'war_boss_truce', $2, $3)
     ON CONFLICT (account_id, day, scope, claim_id)
     DO UPDATE SET claimed_at = GREATEST(account_daily_claims.claimed_at, EXCLUDED.claimed_at)`,
    [ba1, ba2, truceUntil],
  );
}

async function discoverWarMvpCandidates(
  client: PoolClientLike,
  refIds: readonly string[],
  warGangIds: readonly string[],
): Promise<{ charIds: string[]; accountIds: string[] }> {
  const charIds = new Set<string>();
  const accountIds = new Set<string>();
  if (refIds.length) {
    const contribRows = (await client.query(
      `SELECT DISTINCT fwc.character_id, c.account_id
         FROM family_war_contributions fwc
         JOIN characters c ON c.id = fwc.character_id AND c.alive
        WHERE fwc.war_id = ANY($1::text[]) AND fwc.points > 0`,
      [refIds],
    )).rows as Array<{ character_id?: unknown; account_id?: unknown }>;
    for (const r of contribRows) {
      if (r.character_id) charIds.add(String(r.character_id));
      if (r.account_id) accountIds.add(String(r.account_id));
    }
  }
  if (warGangIds.length) {
    const memberRows = (await client.query(
      `SELECT DISTINCT c.id AS character_id, c.account_id
         FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id = ANY($1::text[])`,
      [warGangIds],
    )).rows as Array<{ character_id?: unknown; account_id?: unknown }>;
    for (const r of memberRows) {
      if (r.character_id) charIds.add(String(r.character_id));
      if (r.account_id) accountIds.add(String(r.account_id));
    }
  }
  return { charIds: [...charIds], accountIds: [...accountIds] };
}

async function preLockWarBookBettors(
  client: PoolClientLike,
  refId: string | readonly string[],
  inMemoryActor: CharacterRecord | CharacterRecord[] | null = null,
  prelockedCharIds: ReadonlySet<string> | null = null,
  mvpGangIds: readonly string[] = [],
  prelockedAccountIds: ReadonlySet<string> | null = null,
): Promise<{ lockedChars: Set<string>; lockedAccounts: Set<string> }> {
  const actors = Array.isArray(inMemoryActor) ? inMemoryActor : (inMemoryActor ? [inMemoryActor] : []);
  const actorIds = new Set(actors.filter(Boolean).map((a) => String(a.id)));
  const actorAcctIds = new Set(actors.filter((a) => a && a.account_id).map((a) => String(a.account_id)));
  const refIds = [...new Set((Array.isArray(refId) ? refId : [refId]).filter(Boolean).map(String))];
  const lockedChars = new Set<string>(actorIds);
  const lockedAccounts = new Set<string>(actorAcctIds);
  if (prelockedCharIds) {
    for (const cid of prelockedCharIds) lockedChars.add(String(cid));
  }
  if (prelockedAccountIds) {
    for (const aid of prelockedAccountIds) lockedAccounts.add(String(aid));
  }
  if (!refIds.length) return { lockedChars, lockedAccounts };
  const bettorIds = (await client.query(
    `SELECT DISTINCT b.character_id
       FROM war_book_bets b
       JOIN war_book_pools p ON p.id = b.pool_id
      WHERE p.ref_id = ANY($1::text[]) AND p.status='open'
      ORDER BY b.character_id ASC`,
    [refIds],
  )).rows.map((r: { character_id?: unknown }) => String(r.character_id));
  const mvpCandidates = mvpGangIds.length
    ? await discoverWarMvpCandidates(client, refIds, mvpGangIds)
    : { charIds: [], accountIds: [] };
  const neededCharIds = [...new Set([...bettorIds, ...mvpCandidates.charIds])].sort();
  for (const cid of neededCharIds) {
    if (actorIds.has(cid)) continue;
    if (prelockedCharIds) {
      if (!prelockedCharIds.has(cid)) {
        throw new GameError('contention', 'War book bet roster shifted — retry.');
      }
    } else {
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      lockedChars.add(cid);
    }
  }
  const neededAcctIds = [...new Set(mvpCandidates.accountIds)].sort();
  for (const aid of neededAcctIds) {
    if (actorAcctIds.has(aid)) continue;
    if (prelockedAccountIds) {
      if (!prelockedAccountIds.has(aid)) {
        throw new GameError('contention', 'War roster shifted — retry.');
      }
    } else if (!prelockedCharIds) {
      await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
      lockedAccounts.add(aid);
    }
  }
  return { lockedChars, lockedAccounts };
}

async function lockWarBookPoolsAndVerifyBettors(
  client: PoolClientLike,
  refId: string,
  lockedCharIds: ReadonlySet<string>,
) {
  const pools = (await client.query(
    "SELECT id FROM war_book_pools WHERE ref_id=$1 AND status='open' ORDER BY id ASC FOR UPDATE",
    [refId],
  )).rows;
  if (!pools.length) return;
  const poolIds = pools.map((r: { id?: unknown }) => String(r.id));
  const bettors = (await client.query(
    'SELECT DISTINCT character_id FROM war_book_bets WHERE pool_id = ANY($1::text[])',
    [poolIds],
  )).rows;
  for (const r of bettors) {
    const cid = String(r.character_id);
    if (!lockedCharIds.has(cid)) {
      throw new GameError('contention', 'War book bet roster shifted — retry.');
    }
  }
}

export async function preLockWarBookBettorsForGangs(
  client: PoolClientLike,
  gangIds: readonly string[],
  actorAccountId: string | null = null,
  extraCharIds: readonly string[] = [],
  outLockedAccounts: Set<string> | null = null,
): Promise<Set<string>> {
  const cleanGangIds = new Set<string>(gangIds.filter(Boolean).map(String));
  const charIds = new Set<string>(extraCharIds.filter(Boolean).map(String));
  const acctIds = new Set<string>();
  if (actorAccountId) {
    const me = (await client.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [actorAccountId],
    )).rows[0];
    if (me?.id) {
      const myCharId = String(me.id);
      charIds.add(myCharId);
      acctIds.add(String(actorAccountId));
      const gm = (await client.query(
        'SELECT gang_id FROM gang_members WHERE character_id=$1',
        [myCharId],
      )).rows[0];
      if (gm?.gang_id) cleanGangIds.add(String(gm.gang_id));
    }
  }
  const targetGangs = [...cleanGangIds];
  let hasDueWar = false;
  if (targetGangs.length) {
    const warRows = (await client.query(
      'SELECT id, war_with, war_until FROM gangs WHERE id = ANY($1::text[]) AND war_with IS NOT NULL',
      [targetGangs],
    )).rows as Array<{ id?: unknown; war_with?: unknown; war_until?: string | Date | null }>;
    const refIds = [...new Set(warRows.map((r) => warPairId(r.id, r.war_with)))];
    if (refIds.length) {
      const bettorRows = (await client.query(
        `SELECT DISTINCT b.character_id
           FROM war_book_bets b
           JOIN war_book_pools p ON p.id = b.pool_id
          WHERE p.ref_id = ANY($1::text[]) AND p.status='open'`,
        [refIds],
      )).rows;
      for (const r of bettorRows) {
        if (r.character_id) charIds.add(String(r.character_id));
      }
      const nowMs = Date.now();
      const dueRows = warRows.filter((r) => r.war_until && new Date(r.war_until).getTime() <= nowMs);
      if (dueRows.length) {
        hasDueWar = true;
        const dueRefIds = [...new Set(dueRows.map((r) => warPairId(r.id, r.war_with)))];
        const dueGangIds = [...new Set(dueRows.flatMap((r) => [String(r.id), String(r.war_with)]))];
        const mvpCand = await discoverWarMvpCandidates(client, dueRefIds, dueGangIds);
        for (const cid of mvpCand.charIds) charIds.add(cid);
        for (const aid of mvpCand.accountIds) acctIds.add(aid);
      }
    }
  }
  const sorted = [...charIds].sort();
  for (const cid of sorted) {
    await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  }
  if (hasDueWar && acctIds.size) {
    const sortedAccts = [...acctIds].sort();
    for (const aid of sortedAccts) {
      await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
      if (outLockedAccounts) outLockedAccounts.add(aid);
    }
  } else if (outLockedAccounts && actorAccountId) {
    outLockedAccounts.add(String(actorAccountId));
  }
  return new Set(sorted);
}

export function createWarBookLockHooks(accountId: string, extraGangIds: readonly string[] = []) {
  const prelocked = new Set<string>();
  const prelockedAccounts = new Set<string>();
  return {
    prelocked,
    prelockedAccounts,
    beforeCharacterLock: async (client: PoolClientLike) => {
      prelocked.clear();
      prelockedAccounts.clear();
      const locked = await preLockWarBookBettorsForGangs(client, extraGangIds, accountId, [], prelockedAccounts);
      for (const cid of locked) prelocked.add(cid);
      return prelocked;
    },
  };
}

export async function preLockWarBondHoldersForGangs(
  client: PoolClientLike,
  gangIds: readonly string[],
  actorAccountId: string | null = null,
  extraCharIds: readonly string[] = [],
): Promise<Set<string>> {
  const cleanGangIds = [...new Set(gangIds.filter(Boolean).map(String))];
  const charIds = new Set<string>(extraCharIds.filter(Boolean).map(String));
  if (actorAccountId) {
    const me = (await client.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [actorAccountId],
    )).rows[0];
    if (me?.id) charIds.add(String(me.id));
  }
  if (cleanGangIds.length) {
    const rows = (await client.query(
      `SELECT b.holder_character, c.id AS acct_char_id
         FROM gang_war_bonds b
         LEFT JOIN characters c ON b.holder_character IS NULL AND c.account_id = b.holder_account AND c.alive
        WHERE b.gang_id = ANY($1::text[]) AND b.status = 'active'`,
      [cleanGangIds],
    )).rows;
    for (const r of rows) {
      const hid = r.holder_character || r.acct_char_id;
      if (hid) charIds.add(String(hid));
    }
  }
  const sorted = [...charIds].sort();
  for (const cid of sorted) {
    await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  }
  return new Set(sorted);
}

export function createGangWarBondLockHooks(
  accountId: string,
  opts: { includeFrontProtectionGangs?: boolean } = {},
) {
  const prelocked = new Set<string>();
  return {
    prelocked,
    beforeCharacterLock: async (client: PoolClientLike) => {
      prelocked.clear();
      const me = (await client.query(
        'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [accountId],
      )).rows[0];
      if (!me?.id) return null;
      const myCharId = String(me.id);
      const gangIds = new Set<string>();
      const gm = (await client.query(
        'SELECT gang_id FROM gang_members WHERE character_id=$1',
        [myCharId],
      )).rows[0];
      if (gm?.gang_id) gangIds.add(String(gm.gang_id));
      if (opts.includeFrontProtectionGangs) {
        const distRows = (await client.query(
          `SELECT DISTINCT d.holder_gang
             FROM businesses b
             JOIN districts d ON d.id = COALESCE(b.district, 'docks')
            WHERE b.character_id=$1 AND d.holder_gang IS NOT NULL
              AND COALESCE(d.protection_bps, 0) > 0 AND NOT COALESCE(b.refuse_protection, false)`,
          [myCharId],
        )).rows;
        for (const r of distRows) {
          if (r.holder_gang) gangIds.add(String(r.holder_gang));
        }
      }
      const locked = await preLockWarBondHoldersForGangs(client, [...gangIds], null, [myCharId]);
      for (const cid of locked) prelocked.add(cid);
      return prelocked;
    },
  };
}

export async function createGang(ch: DomainValue, name: DomainValue, tag: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangId) throw new GameError('in_gang', 'You already have a family.');
  assertGangCommandActor(ch, 'found a family');
  if (levelOf(Number(ch.respect)) < M3.GANG_FOUND_LEVEL) throw new GameError('level', `Level ${M3.GANG_FOUND_LEVEL} to found a family.`);
  name = cleanText(name).trim(); tag = String(tag || '').trim().toUpperCase(); // strip HTML-injection chars (stored-XSS fix, R6)
  if (name.length < 3 || name.length > 24) throw new GameError('name', 'Family name must be 3–24 characters.');
  if (!/^[\w .,'&-]+$/.test(name)) throw new GameError('name', 'Family name: letters, numbers and simple punctuation only (no look-alike unicode).');
  if (!/^[A-Z0-9]{2,4}$/.test(tag)) throw new GameError('tag', 'Tag must be 2–4 letters or numbers.');
  if (Number(ch.cash) < M3.GANG_FOUND_COST) throw new GameError('cash', `Founding a family costs ${usd(M3.GANG_FOUND_COST)}.`);
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gang_name:' || LOWER($1::text)))", [name]);
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gang_tag:' || LOWER($1::text)))", [tag]);
  const clash = await client.query('SELECT id FROM gangs WHERE LOWER(name)=LOWER($1) OR LOWER(tag)=LOWER($2)', [name, tag]);
  if (clash.rows.length) throw new GameError('taken', 'That name or tag is already claimed.');
  ch.cash = Number(ch.cash) - M3.GANG_FOUND_COST;
  const id = uid();
  await client.query('INSERT INTO gangs (id, name, tag, season) VALUES ($1,$2,$3,$4)', [id, name, tag, seasonIdxOf()]);
  await client.query('INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,$3)', [id, ch.id, 'boss']);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -M3.GANG_FOUND_COST, reason: 'gang:found' });
  h.owned.gangId = id; h.owned.gangRole = 'boss';
  h.owned.gang = { id, name, tag, treasury: 0, ammo_bank: 0 };
  return { ok: true, gangId: id };
}

export async function joinGang(ch: DomainValue, gangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangId) throw new GameError('in_gang', 'Leave your current family first.');
  assertGangCommandActor(ch, 'join a family');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (ch.account_id) {
    const openWarBet = (await client.query(
      `SELECT p.id
         FROM war_book_bets b
         JOIN war_book_pools p ON p.id = b.pool_id
        WHERE p.status = 'open'
          AND (p.side_a = $1 OR p.side_b = $1)
          AND b.account_id = $2
        LIMIT 1`,
      [gangId, ch.account_id],
    )).rows[0];
    if (openWarBet) {
      throw new GameError(
        'war_book_conflict',
        'You hold an active Syndicate War Book ticket on this family war — wait for the war to settle before joining.',
      );
    }
  }
  const bleedingMember = (await client.query(
    `SELECT 1
       FROM gang_members gm
       JOIN bleed_outs bo ON bo.victim_id = gm.character_id AND bo.status = 'bleeding'
      WHERE gm.gang_id = $1
      LIMIT 1`,
    [gangId],
  )).rows[0];
  if (bleedingMember) {
    throw new GameError('bleeding', 'Cannot join a family while one of its members is actively bleeding out.');
  }
  if (g.open_join === false) {
    const inv = (await client.query(
      'SELECT 1 FROM gang_invites WHERE gang_id=$1 AND character_id=$2', [gangId, ch.id])).rows[0];
    if (!inv) throw new GameError('invite_only', 'That family is closed to walk-ins — get an invitation from the boss or underboss.');
  }
  const n = Number((await client.query('SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1', [gangId])).rows[0].n);
  if (n >= M3.GANG_MAX_MEMBERS) throw new GameError('full', `That family is full (${M3.GANG_MAX_MEMBERS} made members max).`);
  const pol = (await client.query('SELECT probation_join FROM family_policies WHERE gang_id=$1', [gangId])).rows[0];
  let vouchedMember = false;
  if (ch.account_id) {
    const officers = (await client.query(
      `SELECT c.account_id
         FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1 AND gm.role IN ('boss', 'underboss', 'capo')`,
      [gangId],
    )).rows;
    for (const off of officers) {
      if (!off.account_id || off.account_id === ch.account_id) continue;
      const cnt = Number((await client.query(
        'SELECT COUNT(*) n FROM vouches WHERE (voucher_account=$1 AND target_account=$2) OR (voucher_account=$2 AND target_account=$1)',
        [ch.account_id, off.account_id],
      )).rows[0]?.n || 0);
      if (cnt >= 2) {
        vouchedMember = true;
        break;
      }
    }
  }
  const joinRole = (pol?.probation_join === true && !vouchedMember) ? 'associate' : 'soldier';
  await client.query('INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,$3)', [gangId, ch.id, joinRole]);
  await client.query('DELETE FROM gang_invites WHERE character_id=$1', [ch.id]);
  if (warActive(g) && g.war_with && ch.account_id) {
    const wid = warPairId(gangId, g.war_with);
    const openPools = (await client.query(
      "SELECT id FROM war_book_pools WHERE ref_id=$1 AND event_kind='war' AND status='open'",
      [wid],
    )).rows as Array<{ id: string }>;
    const warUntilIso = g.war_until ? new Date(g.war_until).toISOString() : null;
    for (const op of openPools) {
      await recordWarBelligerentAccount(client, String(op.id), wid, String(gangId), String(ch.account_id), warUntilIso);
    }
  }
  h.owned.gangId = gangId; h.owned.gangRole = joinRole; h.owned.gang = g;
  return { ok: true, gangId, name: g.name, role: joinRole, vouchedMember };
}

export async function setGangRecruiting(ch: CharacterRecord, openJoin: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss sets the family door policy.');
  assertGangCommandActor(ch, 'change family recruiting');
  if (typeof openJoin !== 'boolean') throw new GameError('bad_request', 'Pass openJoin as true or false.');
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own recruiting.');
  const liveRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss sets the family door policy.');
  await client.query('UPDATE gangs SET open_join=$2 WHERE id=$1', [h.owned.gangId, openJoin]);
  let probationJoin: boolean;
  if (typeof opts?.probationJoin === 'boolean') {
    probationJoin = opts.probationJoin;
    await client.query(
      `INSERT INTO family_policies (gang_id, probation_join, updated_at)
       VALUES ($1,$2,now())
       ON CONFLICT (gang_id) DO UPDATE SET probation_join=$2, updated_at=now()`,
      [h.owned.gangId, probationJoin],
    );
  } else {
    const pol = (await client.query('SELECT probation_join FROM family_policies WHERE gang_id=$1', [h.owned.gangId])).rows[0];
    probationJoin = pol?.probation_join === true;
  }
  if (h.owned.gang) h.owned.gang.open_join = openJoin;
  return { ok: true, gangId: h.owned.gangId, openJoin, probationJoin };
}

export async function inviteGangMember(ch: CharacterRecord, target: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canFieldCommand(h)) throw new GameError('rank', 'Only the boss, underboss or capo sends family invitations.');
  assertGangCommandActor(ch, 'invite members');
  const wantId = target?.characterId ? String(target.characterId).trim() : '';
  const wantName = target?.name ? cleanText(target.name).trim() : '';
  if (!wantId && !wantName) throw new GameError('bad_request', 'Name a character to invite.');
  const row = wantId
    ? (await client.query('SELECT id, name, account_id FROM characters WHERE id=$1 AND alive AND NOT is_npc', [wantId])).rows[0]
    : (await client.query('SELECT id, name, account_id FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND NOT is_npc', [wantName])).rows[0];
  if (!row) throw new GameError('no_target', 'No living player goes by that name.');
  if (row.id === ch.id) throw new GameError('self', 'You are already in the family.');
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own invitations.');
  const liveRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (!liveRole || !['boss', 'underboss', 'capo'].includes(liveRole))
    throw new GameError('rank', 'Only the boss, underboss or capo sends family invitations.');
  const existing = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [row.id])).rows[0];
  if (existing?.gang_id === h.owned.gangId) throw new GameError('in_gang', `${row.name} is already made in your family.`);
  let vouchedMember = false;
  if (ch.account_id && row.account_id && ch.account_id !== row.account_id) {
    const cnt = Number((await client.query(
      'SELECT COUNT(*) n FROM vouches WHERE (voucher_account=$1 AND target_account=$2) OR (voucher_account=$2 AND target_account=$1)',
      [ch.account_id, row.account_id],
    )).rows[0]?.n || 0);
    vouchedMember = cnt >= 2;
  }
  await client.query(
    `INSERT INTO gang_invites (gang_id, character_id, invited_at)
     VALUES ($1,$2,now())
     ON CONFLICT (gang_id, character_id) DO UPDATE SET invited_at=now()`,
    [h.owned.gangId, row.id]);
  return { ok: true, gangId: h.owned.gangId, characterId: row.id, name: row.name, vouchedMember };
}

export async function removeMember(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue, opts: DomainValue = {}) {
  let lockedDistrictIds: Set<string> | null = null;
  if (!opts?.gangsLocked) {
    const distRows = (await client.query(
      'SELECT id FROM districts WHERE holder_gang=$1 ORDER BY id ASC FOR UPDATE',
      [gangId],
    )).rows;
    lockedDistrictIds = new Set(distRows.map((r: { id?: unknown }) => String(r.id)));
    const peek = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [gangId])).rows[0];
    const lockedIds = [gangId, ...(peek?.war_with ? [peek.war_with] : [])].map(String).sort();
    for (const id of lockedIds) {
      await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
    }
    const recheck = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [gangId])).rows[0];
    if (recheck?.war_with && !lockedIds.includes(String(recheck.war_with))) {
      const maxLocked = lockedIds[lockedIds.length - 1];
      if (String(recheck.war_with) > maxLocked) {
        await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [recheck.war_with]);
      } else {
        throw new GameError('contention', 'Family war state shifted — retry.');
      }
    }
  }
  const leavingGang = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [gangId])).rows[0];
  if (leavingGang && warActive(leavingGang) && leavingGang.war_with) {
    const leavingChar = (await client.query('SELECT account_id FROM characters WHERE id=$1', [characterId])).rows[0] as { account_id?: string | null } | undefined;
    if (leavingChar?.account_id) {
      const wid = warPairId(gangId, leavingGang.war_with);
      const openPools = (await client.query(
        "SELECT id FROM war_book_pools WHERE ref_id=$1 AND event_kind='war' AND status='open'",
        [wid],
      )).rows as Array<{ id: string }>;
      const warUntilIso = leavingGang.war_until ? new Date(leavingGang.war_until).toISOString() : null;
      for (const op of openPools) {
        await recordWarBelligerentAccount(client, String(op.id), wid, String(gangId), String(leavingChar.account_id), warUntilIso);
      }
    }
  }
  await client.query('DELETE FROM gang_members WHERE gang_id=$1 AND character_id=$2', [gangId, characterId]);
  await client.query('UPDATE territory_rackets SET specialist=NULL, spec_power=0 WHERE specialist=$1', [characterId]);
  const left = (await client.query(
    "SELECT character_id, role FROM gang_members WHERE gang_id=$1 ORDER BY CASE role WHEN 'underboss' THEN 0 WHEN 'capo' THEN 1 WHEN 'soldier' THEN 2 ELSE 3 END, character_id", [gangId])).rows;
  if (!left.length) {
    if (lockedDistrictIds) {
      const nowHeld = (await client.query('SELECT id FROM districts WHERE holder_gang=$1', [gangId])).rows;
      if (nowHeld.some((r: { id?: unknown }) => !lockedDistrictIds!.has(String(r.id)))) {
        throw new GameError('contention', 'Family turf changed — retry.');
      }
    }
    const activeLivingBonds = (await client.query(
      `SELECT b.id, b.principal, b.repay_cap, b.repaid,
              COALESCE(
                (SELECT c.id FROM characters c WHERE c.id = b.holder_character AND c.alive LIMIT 1),
                (SELECT c.id FROM characters c WHERE c.account_id = b.holder_account AND c.alive LIMIT 1)
              ) AS live_holder_id
         FROM gang_war_bonds b
        WHERE b.gang_id=$1 AND b.status='active'
        ORDER BY b.id ASC FOR UPDATE OF b`,
      [gangId],
    )).rows.filter((b: { live_holder_id?: unknown }) => Boolean(b.live_holder_id));
    if (opts?.voluntary && activeLivingBonds.length > 0) {
      throw new GameError('active_bonds', 'Repay all active family war bonds before dissolving the family.');
    }
    const g = (await client.query('SELECT * FROM gangs WHERE id=$1', [gangId])).rows[0];
    if (g) {
      for (const b of activeLivingBonds) {
        await notify(client, String(b.live_holder_id), 'war_bond_defaulted', {
          gang: g.name,
          bondId: b.id,
          principal: Number(b.principal || 0),
          repaid: Number(b.repaid || 0),
        });
      }
      let spoils = 0;
      if (warActive(g) && g.war_with) {
        const rival = (await client.query('SELECT id, war_score_us FROM gangs WHERE id=$1', [g.war_with])).rows[0];
        if (rival) {
          spoils = Math.floor(Number(g.treasury || 0) * M3.WAR_SPOILS);
          if (spoils > 0) {
            await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [rival.id, spoils]);
          }
          const wid = warPairId(gangId, g.war_with);
          const opsRow = (await client.query('SELECT mode, pts_a, pts_b FROM family_war_ops WHERE war_id=$1', [wid])).rows[0];
          const [wa] = [String(gangId), String(g.war_with)].sort();
          const rivalOps = opsRow ? (String(rival.id) === wa ? Number(opsRow.pts_a || 0) : Number(opsRow.pts_b || 0)) : 0;
          const rivalActivity = Number(rival.war_score_us || 0) + rivalOps;
          const warDurMs = opsRow?.mode === 'campaign' ? M3.WAR_CAMPAIGN_MS : M3.WAR_MS;
          const warStartedMs = g.war_until ? (new Date(g.war_until).getTime() - warDurMs) : Date.now();
          const warElapsedMs = Date.now() - warStartedMs;
          const gangCreatedMs = g.created_at ? new Date(g.created_at).getTime() : Date.now();
          const gangMature = (Date.now() - gangCreatedMs >= 24 * 3600 * 1000) || Number(g.lifetime_tribute || 0) >= 100_000;
          if (rivalActivity >= 1 && warElapsedMs >= 15 * 60 * 1000 && gangMature) {
            await client.query('UPDATE gangs SET wars_won = wars_won + 1, season_wars = season_wars + 1 WHERE id=$1', [rival.id]);
          }
          const dissolverAcct = (await client.query('SELECT account_id FROM characters WHERE id=$1', [characterId])).rows[0]?.account_id || null;
          await recordBossPairWarTruce(
            client,
            gangId,
            g.war_with,
            new Date(Date.now() + POST_WAR_TRUCE_MS),
            dissolverAcct ? String(dissolverAcct) : null,
          );
        }
      }
      const burnCash = Math.max(0, Number(g.treasury || 0) - spoils);
      if (burnCash > 0) await ledger(client, { currency: 'cash', amount: -burnCash, reason: 'gang:dissolved', counterparty: gangId });
      if (Number(g.omr_reserve) > 0) await ledger(client, { currency: 'omr', amount: -Number(g.omr_reserve), reason: 'gang:dissolved', counterparty: gangId });
      if (Number(g.ammo_bank) > 0) await ledger(client, { currency: 'ammo', amount: -Number(g.ammo_bank), reason: 'gang:dissolved', counterparty: gangId });
      if (g.war_with) {
        const wid = warPairId(gangId, g.war_with);
        await client.query('DELETE FROM family_war_ops WHERE war_id=$1', [wid]);
        await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [wid]);
      }
    }
    await client.query(
      `UPDATE districts
          SET holder_gang=NULL, garrison=0, watch_hour=NULL, protection_bps=0, customs_toll_bps=500, customs_blockade_until=NULL,
              contest_until = CASE WHEN EXISTS (SELECT 1 FROM district_bids db WHERE db.district_id = districts.id) THEN contest_until ELSE NULL END
        WHERE holder_gang=$1`,
      [gangId],
    );
    await client.query('DELETE FROM bounty_immunities WHERE poster_key=$1', [gangId]);
    const gangBountyTargets = (await client.query(
      'SELECT target_character, kind FROM bounty_contributors WHERE contributor=$1 AND funder_gang ORDER BY target_character ASC, kind ASC',
      [gangId],
    )).rows;
    for (const bt of gangBountyTargets) {
      const pot = (await client.query(
        'SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE',
        [bt.target_character, bt.kind],
      )).rows[0];
      const contrib = (await client.query(
        'SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND funder_gang FOR UPDATE',
        [bt.target_character, bt.kind, gangId],
      )).rows[0];
      if (!contrib) continue;
      const burnAmt = Math.max(0, Math.floor(Number(contrib.amount || 0)));
      await client.query(
        'DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND funder_gang',
        [bt.target_character, bt.kind, gangId],
      );
      await client.query(
        'DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2 AND gang_id=$3',
        [bt.target_character, bt.kind, gangId],
      );
      if (pot) {
        const rem = Math.max(0, Math.floor(Number(pot.amount || 0)) - burnAmt);
        if (rem > 0) {
          await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind, rem]);
        } else {
          await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind]);
          await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind]);
        }
        if (burnAmt > 0) {
          await ledger(client, { characterId: null, currency: 'cash', amount: -burnAmt, reason: 'death:bounty', counterparty: bt.target_character });
        }
      }
    }
    await client.query("SELECT 1 FROM sabotage_contracts WHERE status='open' AND poster_gang=$1 FOR UPDATE", [gangId]);
    const sabGangBurn = Number((await client.query(
      "SELECT COALESCE(SUM(reward),0) s FROM sabotage_contracts WHERE status='open' AND poster_gang=$1",
      [gangId],
    )).rows[0].s);
    if (sabGangBurn > 0) await ledger(client, { characterId: null, currency: 'cash', amount: -sabGangBurn, reason: 'sabotage:death', counterparty: gangId });
    await client.query("UPDATE sabotage_contracts SET status='dead' WHERE status='open' AND poster_gang=$1", [gangId]);
    await client.query("DELETE FROM bounty_gang_roster WHERE gang_id=$1 AND kind='sabotage'", [gangId]);

    await client.query("SELECT 1 FROM commission_lobby_pots WHERE status='open' AND funder_gang=$1 FOR UPDATE", [gangId]);
    const lobGangBurn = Number((await client.query(
      "SELECT COALESCE(SUM(amount),0) s FROM commission_lobby_pots WHERE status='open' AND funder_gang=$1",
      [gangId],
    )).rows[0].s);
    if (lobGangBurn > 0) await ledger(client, { characterId: null, currency: 'cash', amount: -lobGangBurn, reason: 'lobby:death', counterparty: gangId });
    await client.query("UPDATE commission_lobby_pots SET status='dead' WHERE status='open' AND funder_gang=$1", [gangId]);
    await releaseTerritoryRackets(client, gangId); // Phase 3: the operations die with the family (turf released)
    await releaseFrontierHolds(client, gangId);    // World step three: the frontier flags drop (the house takes its turf back)
    await releaseFamilyHolds(client, gangId);       // BLOOD WAR conquest: a dead family's NPC vassals go unheld
    await dissolveDiplomacy(client, gangId);       // FIVE PILLARS #2: a dead family's treaties + coalition seats go with it
    await dissolveSov(client, gangId);             // FIVE PILLARS #3: its strongholds are razed (nobody inherits walls)
    if (opts?.preserveRivalWarScore) {
      await client.query('UPDATE gangs SET war_with=NULL, war_until=NULL WHERE war_with=$1', [gangId]);
    } else {
      await client.query('UPDATE gangs SET war_with=NULL, war_until=NULL, war_score_us=0, war_score_them=0 WHERE war_with=$1', [gangId]);
    }
    await client.query('DELETE FROM commission_votes WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM commission_ticker_votes WHERE gang_id=$1', [gangId]); // the ticker ballot follows the same rule: no ghost governance
    await client.query(
      `SELECT d.day
         FROM ticker_ballot_days_v2 d
         JOIN commission_ticker_votes_v2 v ON v.day=d.day
        WHERE v.family_id=$1
        ORDER BY d.day ASC FOR UPDATE OF d
        /* ticker_ballot_v2_dissolution_days */`,
      [gangId],
    );
    const ballotEpoch = (await client.query(
      `SELECT EXTRACT(EPOCH FROM clock_timestamp())::text AS epoch_seconds
       /* ticker_ballot_v2_dissolution_clock */`,
    )).rows[0]?.epoch_seconds;
    await client.query(
      `DELETE FROM commission_ticker_votes_v2
        WHERE family_id=$1
          AND day IN (
            SELECT day FROM ticker_ballot_days_v2
             WHERE state='open' AND EXTRACT(EPOCH FROM closes_at) > $2::numeric
          )`,
      [gangId, String(ballotEpoch)],
    );
    await client.query('DELETE FROM commission_overrides WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM commission_ordinance_votes WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gang_invites WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM family_policies WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gang_portfolios WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gang_war_bonds WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gang_material_locker WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gang_material_donations WHERE gang_id=$1', [gangId]);
    await client.query('DELETE FROM gangs WHERE id=$1', [gangId]);
    return { dissolved: true };
  }
  const hasBoss = left.some((m: DomainValue) => m.role === 'boss');
  if (!hasBoss) {
    await client.query('UPDATE gang_members SET role=$3 WHERE gang_id=$1 AND character_id=$2', [gangId, left[0].character_id, 'boss']);
    const prevG = (await client.query('SELECT npc_flag FROM gangs WHERE id=$1', [gangId])).rows[0];
    const nb = (await client.query('SELECT is_npc FROM characters WHERE id=$1', [left[0].character_id])).rows[0];
    const nextNpcFlag = nb ? Boolean(nb.is_npc) : Boolean(prevG?.npc_flag);
    await client.query('UPDATE gangs SET npc_flag=$2 WHERE id=$1', [gangId, nextNpcFlag]);
    if (prevG?.npc_flag && !nextNpcFlag) {
      await client.query('DELETE FROM npc_aggression WHERE npc_gang=$1', [gangId]);
      await client.query('UPDATE npc_wars SET resolved=true WHERE npc_gang=$1 AND NOT resolved', [gangId]);
      await client.query('DELETE FROM family_aggro WHERE gang_id=$1', [gangId]);
      await client.query('UPDATE gangs SET held_by_gang=NULL, held_since=NULL, tribute_at=NULL, npc_aggro_until=NULL WHERE id=$1', [gangId]);
    }
  }
  return { dissolved: false, newBoss: hasBoss ? null : left[0].character_id };
}

export async function leaveGang(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no walking away from your family from solitary.");
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  const r = await removeMember(client, h.owned.gangId, ch.id, { voluntary: true });
  h.owned.gangId = null; h.owned.gangRole = null; h.owned.gang = null; h.owned.held = [];
  return { ok: true, ...r };
}

export async function kickMember(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss kicks members.');
  assertGangCommandActor(ch, 'kick family members');
  if (targetCharacterId === ch.id) throw new GameError('self', 'Use leave for that.');
  if (await isBleedingOut(client, targetCharacterId)) {
    throw new GameError('bleeding', "They're bleeding out in the street — cannot kick them mid-rescue.");
  }
  const peek = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
  const lockedIds = [h.owned.gangId, ...(peek?.war_with ? [peek.war_with] : [])].map(String).sort();
  for (const id of lockedIds) {
    await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
  }
  const recheck = (await client.query('SELECT war_with, npc_flag FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
  if (!recheck) throw new GameError('no_gang', 'That family no longer exists.');
  if (recheck.npc_flag) throw new GameError('npc', 'NPC families manage their own roster.');
  if (recheck?.war_with && !lockedIds.includes(String(recheck.war_with))) {
    const maxLocked = lockedIds[lockedIds.length - 1];
    if (String(recheck.war_with) > maxLocked) {
      await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [recheck.war_with]);
    } else {
      throw new GameError('contention', 'Family war state shifted — retry.');
    }
  }
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss kicks members.');
  const m = (await client.query(`SELECT gm.role, c.name FROM gang_members gm
      JOIN characters c ON c.id = gm.character_id
     WHERE gm.gang_id=$1 AND gm.character_id=$2`, [h.owned.gangId, targetCharacterId])).rows[0];
  if (!m) throw new GameError('no_member', 'Not one of yours.');
  if (m.role === 'boss') throw new GameError('rank', 'Nobody kicks the boss.');
  await removeMember(client, h.owned.gangId, targetCharacterId, { gangsLocked: true });
  return { ok: true, op: 'kick', name: m.name, was: m.role };
}

export async function promoteMember(ch: CharacterRecord, targetCharacterId: DomainValue, role: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!['underboss', 'capo', 'soldier', 'associate'].includes(role)) throw new GameError('bad_role', 'Roles: underboss, capo, soldier, associate.');
  assertGangCommandActor(ch, 'promote family members');
  const gRow = h.owned.gangId
    ? (await client.query('SELECT npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0]
    : null;
  const callerRole = gRow ? await liveGangRole(client, h.owned.gangId, ch.id) : null;
  if (callerRole !== 'boss') {
    if (gRow?.npc_flag && callerRole && targetCharacterId === ch.id && role === 'underboss' && levelOf(Number(ch.respect)) >= 10) {
      const existing = (await client.query("SELECT character_id FROM gang_members WHERE gang_id=$1 AND role='underboss'", [h.owned.gangId])).rows[0];
      if (existing && existing.character_id !== ch.id) throw new GameError('underboss', 'A family has exactly one underboss.');
      const was = callerRole;
      await client.query('UPDATE gang_members SET role=$3 WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id, 'underboss']);
      h.owned.gangRole = 'underboss';
      return { ok: true, op: 'promote', name: ch.name, role: 'underboss', was };
    }
    throw new GameError('rank', 'Only the boss hands out buttons.');
  }
  if (targetCharacterId === ch.id) throw new GameError('self', 'The boss stays the boss.');
  const m = (await client.query(`SELECT gm.role, c.name FROM gang_members gm
      JOIN characters c ON c.id = gm.character_id
     WHERE gm.gang_id=$1 AND gm.character_id=$2`, [h.owned.gangId, targetCharacterId])).rows[0];
  if (!m) throw new GameError('no_member', 'Not one of yours.');
  if (role === 'underboss') {
    const existing = (await client.query("SELECT character_id FROM gang_members WHERE gang_id=$1 AND role='underboss'", [h.owned.gangId])).rows[0];
    if (existing && existing.character_id !== targetCharacterId) throw new GameError('underboss', 'A family has exactly one underboss.');
  }
  await client.query('UPDATE gang_members SET role=$3 WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, targetCharacterId, role]);
  if (role === 'associate' && m.role !== 'associate') {
    await notify(client, targetCharacterId, 'gang_demoted', { gangId: h.owned.gangId, from: m.role });
  }
  return { ok: true, op: 'promote', name: m.name, role, was: m.role };
}

// ── THE ROSTER (the strategy package's SCARCE PEOPLE) ──
export async function assignPost(ch: CharacterRecord, targetCharacterId: DomainValue, postId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss hands out posts.');
  assertGangCommandActor(ch, 'assign roster posts');
  const post = rosterPostOf(postId);
  if (!post) throw new GameError('bad_post', `Posts: ${ROSTER_POSTS.map((p: DomainValue) => p.id).join(', ')}.`);
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own roster.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss hands out posts.');
  const m = (await client.query(
    `SELECT m.post, m.post_at, c.name, c.respect, c.alive FROM gang_members m JOIN characters c ON c.id = m.character_id
     WHERE m.gang_id=$1 AND m.character_id=$2`, [h.owned.gangId, targetCharacterId])).rows[0];
  if (!m || !m.alive) throw new GameError('no_member', 'Not one of yours.');
  if (levelOf(Number(m.respect)) < M3.ROSTER_MIN_LEVEL)
    throw new GameError('level', `A man has to make level ${M3.ROSTER_MIN_LEVEL} before he holds a post.`);
  if (m.post === postId) throw new GameError('already', `${m.name} already holds that post.`);
  let lastPostAt = m.post_at ? new Date(m.post_at).getTime() : 0;
  if (!lastPostAt) {
    const prevPost = (await client.query(
      "SELECT created_at FROM notifications WHERE character_id=$1 AND type='post_given' ORDER BY created_at DESC LIMIT 1",
      [targetCharacterId],
    )).rows[0];
    if (prevPost?.created_at) lastPostAt = new Date(prevPost.created_at).getTime();
  }
  if (lastPostAt && Date.now() - lastPostAt < M3.ROSTER_REASSIGN_CD_MS)
    throw new GameError('settled', `${m.name} was only just moved — give him time before you post him again.`);
  await client.query('UPDATE gang_members SET post=NULL WHERE gang_id=$1 AND post=$2', [h.owned.gangId, postId]);
  await client.query('UPDATE gang_members SET post=$3, post_at=$4 WHERE gang_id=$1 AND character_id=$2',
    [h.owned.gangId, targetCharacterId, postId, now()]);
  await notify(client, targetCharacterId, 'post_given', { post: postId, name: post.name });
  bus.emit('streets', { type: 'post', gang: h.owned.gang?.name, post: post.name, who: m.name });
  return { ok: true, post: postId, postName: post.name, who: m.name,
    power: await postPower(client, h.owned.gangId, postId) };
}

export async function vacatePost(ch: CharacterRecord, postId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss hands out posts.');
  assertGangCommandActor(ch, 'vacate roster posts');
  const post = rosterPostOf(postId);
  if (!post) throw new GameError('bad_post', `Posts: ${ROSTER_POSTS.map((p: DomainValue) => p.id).join(', ')}.`);
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own roster.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss hands out posts.');
  const r = await client.query('UPDATE gang_members SET post=NULL WHERE gang_id=$1 AND post=$2', [h.owned.gangId, postId]);
  if (!r.rowCount) throw new GameError('empty', 'Nobody holds that post.');
  return { ok: true, post: postId, postName: post.name, vacated: true };
}

export async function rosterOf(client: PoolClientLike, gangId: DomainValue) {
  return { posts: await rosterBoard(client, gangId), effects: await rosterEffects(client, gangId),
    minLevel: M3.ROSTER_MIN_LEVEL, reassignSeconds: Math.round(M3.ROSTER_REASSIGN_CD_MS / 1000) };
}

export async function tribute(
  ch: CharacterRecord,
  amount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedCharIds: ReadonlySet<string> | null = null,
  prelockedAccountIds: ReadonlySet<string> | null = null,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  assertGangCommandActor(ch, 'pay family tribute');
  if (ch.indicted_at) {
    throw new GameError('indicted', 'Your accounts are frozen under federal indictment — settle the case first.');
  }
  const amt = parseStrictInt(amount, 'amount', 'Tribute amount must be a whole dollar figure.');
  if (amt < M3.TRIBUTE_MIN) throw new GameError('min', `Minimum tribute is ${usd(M3.TRIBUTE_MIN)}.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  await resolveWarIfDue(client, h.owned.gangId, ch, prelockedCharIds, prelockedAccountIds, h.acct);
  const g = (await client.query('SELECT id, treasury FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  const memRow = (await client.query(
    'SELECT role, joined_at FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [h.owned.gangId, ch.id],
  )).rows[0];
  const callerRole = memRow ? String(memRow.role) : null;
  if (!callerRole) throw new GameError('no_gang', "You're not in a family.");
  const upd = await client.query('UPDATE gangs SET treasury = treasury + $2, lifetime_tribute = lifetime_tribute + $2, season_tribute = season_tribute + $2 WHERE id=$1', [h.owned.gangId, amt]);
  if (!upd.rowCount) throw new GameError('no_gang', 'That family no longer exists.');
  ch.cash = Number(ch.cash) - amt;
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'gang:tribute', counterparty: h.owned.gangId });
  await h.bumpDaily(client, ch.id, 'tribute');
  await bumpFamilyTask(client, h, 'tribute', amt);
  let promotedTo: string | null = null;
  if (callerRole === 'associate') {
    const joinedAt = memRow.joined_at || new Date(0);
    const demotes = (await client.query(
      "SELECT payload FROM notifications WHERE character_id=$1 AND type='gang_demoted' AND created_at >= $2",
      [ch.id, joinedAt],
    )).rows;
    const wasDemoted = demotes.some((r: DomainValue) => {
      try { return JSON.parse(String(r.payload || '{}'))?.gangId === h.owned.gangId; } catch { return false; }
    });
    if (!wasDemoted) {
      const cumTrib = Number((await client.query(
        "SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE character_id=$1 AND currency='cash' AND reason='gang:tribute' AND counterparty=$2 AND at >= $3",
        [ch.id, h.owned.gangId, joinedAt],
      )).rows[0]?.s || 0);
      if (amt >= 25000 || cumTrib >= 25000) {
        await client.query("UPDATE gang_members SET role='soldier' WHERE gang_id=$1 AND character_id=$2 AND role='associate'", [h.owned.gangId, ch.id]);
        h.owned.gangRole = 'soldier';
        promotedTo = 'soldier';
      }
    }
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'tribute', amount: amt });
  return { ok: true, amount: amt, currency: 'cash', ...(promotedTo ? { promotedTo } : {}) };
}

export async function tributeOmr(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  assertGangCommandActor(ch, 'tribute $OMR to the family');
  const amt = parseStrictInt(amount, 'amount', '$OMR tribute must be a whole token figure.');
  if (amt < M8.TRIBUTE_OMR_MIN) throw new GameError('min', `Minimum $OMR tribute is ${M8.TRIBUTE_OMR_MIN}.`);
  if (Number(h.acct.omr) < amt) throw new GameError('omr', 'Not that many tokens in the vault.');
  const g = (await client.query('SELECT id, omr_reserve FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (!callerRole) throw new GameError('no_gang', "You're not in a family.");
  const upd = await client.query('UPDATE gangs SET omr_reserve = omr_reserve + $2 WHERE id=$1', [h.owned.gangId, amt]);
  if (!upd.rowCount) throw new GameError('no_gang', 'That family no longer exists.');
  h.acct.omr = Number(h.acct.omr) - amt;
  if (h.owned.gang) h.owned.gang.omr_reserve = Number(g.omr_reserve) + amt;
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -amt, reason: 'gang:tribute', counterparty: h.owned.gangId });
  bus.emit(`gang:${h.owned.gangId}`, { type: 'tribute_omr', amount: amt });
  return { ok: true, amount: amt, currency: 'omr' };
}

const FAMILY_CASH_STIPEND_COOLDOWN_MS = 1 * 3600 * 1000;
const FAMILY_CASH_STIPEND_HEIR_LOCKOUT_MS = 24 * 3600 * 1000;
const FAMILY_CASH_STIPEND_DAILY_CAP_MAX = 500_000;
const FAMILY_CASH_STIPEND_DAILY_CAP_MIN = 50_000;

// POST /v1/gangs/stipend/cash — Boss or Underboss pays a member a cash war-chest stipend out of the
// family treasury (5% street-tax vig prevents frictionless alt laundering). Caller holds both character
// rows (`withCharacter` for self or `withTwoCharacters` for another member), then locks `gangs` -> `street_tax`.
export async function distributeCashStipend(ch: CharacterRecord, recipient: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss pays family stipends.');
  assertGangCommandActor(ch, 'pay family stipends');
  const gross = parseStrictInt(amount, 'amount', `A family cash stipend must be a whole dollar figure (${usd(1000)} to ${usd(500000)}).`);
  if (gross < 1000 || gross > 500000)
    throw new GameError('amount', `A family cash stipend runs ${usd(1000)} to ${usd(500000)}.`);
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not pay player cash stipends.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss pays family stipends.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const mem = (await client.query(
    'SELECT 1 FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [h.owned.gangId, recipient.id],
  )).rows[0];
  if (!mem) throw new GameError('no_member', 'Stipends only go to made members of your own family.');
  // Anti-death-wash guard (R2-H3-007): newly respawned heirs cannot draw family cash stipends for 24h after estate settlement.
  if (recipient.account_id) {
    const recentEstate = (await client.query(
      'SELECT died_at FROM bloodline WHERE account_id=$1 ORDER BY died_at DESC LIMIT 1',
      [recipient.account_id],
    )).rows[0] as { died_at?: string | Date } | undefined;
    if (recentEstate?.died_at) {
      const heirCd = coolLeft(new Date(recentEstate.died_at).getTime() + FAMILY_CASH_STIPEND_HEIR_LOCKOUT_MS);
      if (heirCd > 0) {
        throw new GameError(
          'heir_cooldown',
          `A newly settled dynasty heir cannot receive family cash stipends for ${coolWait(heirCd)}.`,
          { cooldownSeconds: heirCd },
        );
      }
    }
    const lastStipend = (await client.query(
      `SELECT claimed_at
         FROM account_daily_claims
        WHERE account_id=$1 AND scope='family_stipend_cash' AND claim_id='daily'
        ORDER BY claimed_at DESC
        LIMIT 1`,
      [recipient.account_id],
    )).rows[0] as { claimed_at?: string | Date } | undefined;
    if (lastStipend?.claimed_at) {
      const cd = coolLeft(new Date(lastStipend.claimed_at).getTime() + FAMILY_CASH_STIPEND_COOLDOWN_MS);
      if (cd > 0) {
        throw new GameError(
          'cooldown',
          `${recipient.name} already drew a family cash stipend — next stipend available in ${coolWait(cd)}.`,
          { cooldownSeconds: cd },
        );
      }
    }
  }
  const today = dayOf();
  const recipLvl = levelOf(Number(recipient.respect || 0));
  const dailyCap = Math.min(
    FAMILY_CASH_STIPEND_DAILY_CAP_MAX,
    Math.max(FAMILY_CASH_STIPEND_DAILY_CAP_MIN, recipLvl * 25_000),
  );
  const dailyRow = recipient.account_id
    ? (await client.query(
      `SELECT COALESCE(slot, 0) AS used
         FROM account_daily_claims
        WHERE account_id=$1 AND day=$2 AND scope='family_stipend_cash' AND claim_id='daily'
        FOR UPDATE`,
      [recipient.account_id, today],
    )).rows[0]
    : null;
  const usedToday = Math.max(0, Math.floor(Number(dailyRow?.used || 0)));
  if (usedToday + gross > dailyCap) {
    throw new GameError(
      'cap',
      `${recipient.name}'s daily family cash stipend cap is ${usd(dailyCap)} (${usd(Math.max(0, dailyCap - usedToday))} remaining today).`,
    );
  }
  if (Number(g.treasury) < gross)
    throw new GameError('treasury', `The family treasury holds ${usd(Math.floor(Number(g.treasury)))} — short of ${usd(gross)}.`);
  const vig = Math.ceil(gross * 0.05);
  const net = gross - vig;
  await client.query(
    'UPDATE gangs SET treasury = treasury - $2, season_tribute = GREATEST(0, season_tribute - $2), lifetime_tribute = GREATEST(0, lifetime_tribute - $2) WHERE id=$1',
    [h.owned.gangId, gross],
  );
  if (recipient.account_id) {
    await client.query(
      `INSERT INTO account_daily_claims (account_id, day, scope, claim_id, slot, claimed_at)
       VALUES ($1, $2, 'family_stipend_cash', 'daily', $3, now())
       ON CONFLICT (account_id, day, scope, claim_id)
       DO UPDATE SET slot = $3, claimed_at = now()`,
      [recipient.account_id, today, usedToday + gross],
    );
  }
  recipient.cash = Number(recipient.cash) + net;
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [vig]);
  await h.ledger(client, { currency: 'cash', amount: -gross, reason: 'family:stipend', counterparty: h.owned.gangId });
  await h.ledger(client, { characterId: recipient.id, currency: 'cash', amount: net, reason: 'family:stipend:recv', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - gross;
  if (recipient.id !== ch.id) {
    await notify(client, recipient.id, 'family_stipend', { from: ch.name, gross, net });
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'stipend', to: recipient.name, gross, net });
  return { ok: true, op: 'family_stipend', recipientId: recipient.id, recipient: recipient.name, stipendGross: gross, stipendNet: net, stipendVig: vig, dailyRemaining: Math.max(0, dailyCap - (usedToday + gross)) };
}

// POST /v1/gangs/armory/draw — Made members (soldier, capo, underboss, boss) draw rounds from the
// family's tithed `ammo_bank`; probationary `'associate'` walk-ins are locked out until promoted.
export async function drawArmory(ch: CharacterRecord, rounds: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  assertGangCommandActor(ch, 'draw from the family armory');
  if (h.owned.gangRole === 'associate') {
    throw new GameError('probation', 'Probationary associates cannot draw from the family armory until made soldier (pay $25,000 tribute or earn promotion).');
  }
  const qty = parseStrictInt(rounds, 'amount', 'Draw a whole number of rounds between 5 and 500 from the family armory.');
  if (qty < 5 || qty > 500) throw new GameError('amount', 'Draw between 5 and 500 rounds from the family armory.');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own armory.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (!callerRole) throw new GameError('no_gang', "You're not in a family.");
  if (callerRole === 'associate') {
    throw new GameError('probation', 'Probationary associates cannot draw from the family armory until made soldier (pay $25,000 tribute or earn promotion).');
  }
  const bank = Math.floor(Number(g.ammo_bank || 0));
  if (bank < qty) throw new GameError('ammo_bank', `The family armory holds ${bank} rounds — short of ${qty}.`);
  const nextBank = bank - qty;
  await client.query('UPDATE gangs SET ammo_bank=$2 WHERE id=$1', [h.owned.gangId, nextBank]);
  ch.ammo = Number(ch.ammo || 0) + qty;
  await h.ledger(client, { currency: 'ammo', amount: -qty, reason: 'family:armory', counterparty: h.owned.gangId });
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: qty, reason: 'family:armory', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.ammo_bank = nextBank;
  bus.emit(`gang:${h.owned.gangId}`, { type: 'armory_draw', who: ch.name, rounds: qty });
  return { ok: true, op: 'armory_draw', rounds: qty, ammoBank: nextBank };
}

// ═══════════════════ WARS (§5.5) ═══════════════════
export const POST_WAR_TRUCE_MS = 72 * 3600 * 1000;
export const WAR_CITADEL_BREACH_MS = 8 * 3600 * 1000;

async function resolveLockedWarPair(
  client: PoolClientLike,
  us: Record<string, unknown>,
  them: Record<string, unknown> | null,
  inMemoryActor: CharacterRecord | CharacterRecord[] | null,
  lockedCharIds: ReadonlySet<string>,
  prelockedDistrictIds: ReadonlySet<string> = new Set(),
  lockedAccountIds: ReadonlySet<string> | null = null,
  inMemoryAccount: AccountPersistentRecord | AccountPersistentRecord[] | null = null,
) {
  if (!us || !us.war_with || new Date(String(us.war_until)) > new Date()) return null;
  const [id1, id2] = [String(us.id), String(us.war_with)].sort();
  const wid = warPairId(id1, id2);
  const ops = (await client.query('SELECT * FROM family_war_ops WHERE war_id=$1 FOR UPDATE', [wid])).rows[0];
  await lockWarBookPoolsAndVerifyBettors(client, wid, lockedCharIds);
  const opsUs = String(us.id) === id1 ? Number(ops?.pts_a || 0) : Number(ops?.pts_b || 0);
  const opsThem = String(us.id) === id1 ? Number(ops?.pts_b || 0) : Number(ops?.pts_a || 0);
  const ourScore = Number(us.war_score_us) + opsUs, theirScore = Number(us.war_score_them) + opsThem;
  let spoils = 0, winner: unknown = null;
  let winnerGang: Record<string, unknown> | null = null;
  let loserGang: Record<string, unknown> | null = null;
  let winnerScore = ourScore, loserScore = theirScore, winnerOps = opsUs, loserOps = opsThem;
  let garrisonStripped = 0;
  let districtPressured: string | null = null;
  let breachDistrict: string | null = null;
  let breachUntil: Date | null = null;
  let mvpCharId: string | null = null;
  let mvpName: string | null = null;
  let mvpPoints = 0;
  if (ourScore !== theirScore && them) {
    const w = ourScore > theirScore ? us : them;
    const l = w === us ? them : us;
    winnerGang = w;
    loserGang = l;
    winnerScore = w === us ? ourScore : theirScore;
    loserScore = w === us ? theirScore : ourScore;
    winnerOps = w === us ? opsUs : opsThem;
    loserOps = w === us ? opsThem : opsUs;
    spoils = Math.floor(Number(l.treasury) * M3.WAR_SPOILS);
    winner = w.id;
    const loserCreatedMs = l.created_at ? new Date(String(l.created_at)).getTime() : Date.now();
    const loserAgeMs = Math.max(0, Date.now() - (Number.isFinite(loserCreatedMs) ? loserCreatedMs : Date.now()));
    const loserMembers = Number((await client.query(
      'SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1',
      [l.id],
    )).rows[0]?.n || 0);
    const loserDistrictCount = Number((await client.query(
      'SELECT COUNT(*) n FROM districts WHERE holder_gang=$1',
      [l.id],
    )).rows[0]?.n || 0);
    // D1-004 / R2-H6-013 anti-shell-gang guard on normal war expiry:
    // Fresh $0-treasury 1-man shell gangs with zero activity/turf cannot farm wars_won, season_wars,
    // scarce Cut Swiss Steel, or account Prestige.
    const warMatureOrContested = (
      loserAgeMs >= 24 * 3600 * 1000
      || Number(l.lifetime_tribute || 0) >= 100_000
      || loserScore >= 1
      || loserMembers >= 2
      || loserDistrictCount >= 1
    );
    const warLegitimate = warMatureOrContested || spoils >= 1_000;
    if (spoils > 0) {
      await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [l.id, spoils]);
    }
    if (warLegitimate) {
      await client.query('UPDATE gangs SET treasury = treasury + $2, wars_won = wars_won + 1, season_wars = season_wars + 1 WHERE id=$1', [w.id, spoils]);
    } else if (spoils > 0) {
      await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [w.id, spoils]);
    }

    // Decisive victory map stakes: strip 25% garrison (above SEIZE_BASE) off loser's top district,
    // or halve active stronghold fortify cooldown if already at base floor.
    const margin = winnerScore - loserScore;
    if (warLegitimate && (margin >= 3 || winnerOps >= 3 || winnerScore >= 4)) {
      const loserDistricts = (await client.query(
        'SELECT id, garrison FROM districts WHERE holder_gang=$1 ORDER BY garrison DESC, id ASC',
        [l.id],
      )).rows as Array<{ id: string; garrison: string | number }>;
      const topDist = loserDistricts.find((d) => prelockedDistrictIds.size === 0 || prelockedDistrictIds.has(String(d.id)));
      if (topDist) {
        const curG = Math.max(0, Math.floor(Number(topDist.garrison || 0)));
        const floorG = Number(M3.SEIZE_BASE || 350_000);
        if (curG > floorG) {
          const nextG = Math.max(floorG, Math.floor(curG * 0.75));
          garrisonStripped = curG - nextG;
          if (garrisonStripped > 0) {
            districtPressured = String(topDist.id);
            await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [districtPressured, nextG]);
          }
        } else {
          const fort = (await client.query(
            'SELECT district_id, siege_cd_until FROM sov_structures WHERE district_id=$1 AND gang_id=$2 AND siege_cd_until > now()',
            [topDist.id, l.id],
          )).rows[0] as { district_id?: string; siege_cd_until?: string | Date } | undefined;
          if (fort?.siege_cd_until) {
            const remMs = new Date(fort.siege_cd_until).getTime() - Date.now();
            if (remMs > 60_000) {
              districtPressured = String(topDist.id);
              await client.query(
                'UPDATE sov_structures SET siege_cd_until=$2 WHERE district_id=$1',
                [districtPressured, new Date(Date.now() + Math.floor(remMs / 2))],
              );
            }
          }
        }
      }
      // Decisive War -> Sovereignty Citadel Breach: strip active fortification and open an 8h immediate siege breach
      // on the loser's highest-tier stronghold (prioritizing the pressured district) for the victor & its coalition allies.
      const loserSov = (await client.query(
        `SELECT district_id FROM sov_structures
          WHERE gang_id=$1
          ORDER BY CASE WHEN $2::text IS NOT NULL AND district_id=$2 THEN 0 ELSE 1 END, tier DESC, district_id ASC
          LIMIT 1 FOR UPDATE`,
        [l.id, districtPressured],
      )).rows[0] as { district_id?: string } | undefined;
      if (loserSov?.district_id) {
        breachDistrict = String(loserSov.district_id);
        breachUntil = new Date(Date.now() + WAR_CITADEL_BREACH_MS);
        await client.query(
          'UPDATE sov_structures SET breach_until=$2, breach_gang=$3, siege_cd_until=NULL WHERE district_id=$1',
          [breachDistrict, breachUntil, String(w.id)],
        );
      }
    }

    // War MVP reward (+2 Cut Swiss Steel, +10 prestige, notification) — zero cash faucet,
    // strictly gated on warMatureOrContested so disposable shell gangs cannot farm Steel/Prestige.
    if (warMatureOrContested) {
      const contribRow = (await client.query(
        `SELECT fwc.character_id, fwc.points, c.account_id, c.name
           FROM family_war_contributions fwc
           JOIN characters c ON c.id = fwc.character_id AND c.alive
          WHERE fwc.war_id=$1 AND fwc.gang_id=$2 AND fwc.points > 0
          ORDER BY fwc.points DESC, fwc.character_id ASC
          LIMIT 1`,
        [wid, w.id],
      )).rows[0] as { character_id?: string; points?: number | string; account_id?: string; name?: string } | undefined;
      const fallbackRow = !contribRow
        ? (await client.query(
          `SELECT c.id AS character_id, 0 AS points, c.account_id, c.name
             FROM gang_members gm
             JOIN characters c ON c.id = gm.character_id AND c.alive
            WHERE gm.gang_id=$1
            ORDER BY (CASE gm.role WHEN 'boss' THEN 0 WHEN 'underboss' THEN 1 ELSE 2 END), c.respect DESC, c.id ASC
            LIMIT 1`,
          [w.id],
        )).rows[0] as { character_id?: string; points?: number | string; account_id?: string; name?: string } | undefined
        : undefined;
      const mvp = contribRow || fallbackRow;
      if (mvp?.character_id) {
        mvpCharId = String(mvp.character_id);
        mvpName = String(mvp.name || '');
        mvpPoints = Math.max(0, Math.floor(Number(mvp.points || 0)));
        const actors = Array.isArray(inMemoryActor) ? inMemoryActor : (inMemoryActor ? [inMemoryActor] : []);
        const memMvp = actors.find((a) => a && String(a.id) === mvpCharId);
        if (!memMvp && !lockedCharIds.has(mvpCharId)) {
          throw new GameError('contention', 'War roster shifted — retry.');
        }
        if (mvp.account_id && lockedAccountIds && !lockedAccountIds.has(String(mvp.account_id))) {
          throw new GameError('contention', 'War roster shifted — retry.');
        }
        if (memMvp) {
          memMvp.shipment = Number(memMvp.shipment || 0) + 2;
        } else {
          await client.query('UPDATE characters SET shipment = COALESCE(shipment, 0) + 2 WHERE id=$1 AND alive', [mvpCharId]);
        }
        if (mvp.account_id) {
          await client.query('UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + 10 WHERE account_id=$1', [mvp.account_id]);
          const accts = Array.isArray(inMemoryAccount) ? inMemoryAccount : (inMemoryAccount ? [inMemoryAccount] : []);
          for (const a of accts) {
            if (a && String(a.account_id) === String(mvp.account_id)) {
              a.prestige = Number(a.prestige || 0) + 10;
            }
          }
        }
        await notify(client, mvpCharId, 'war_mvp', {
          against: l.name,
          winnerScore,
          loserScore,
          spoils,
          steelAwarded: 2,
          prestigeAwarded: 10,
          ...(districtPressured ? { districtPressured, garrisonStripped } : {}),
          ...(breachDistrict ? { breachDistrict, breachUntil: breachUntil?.toISOString() } : {}),
        });
      }
    }
  }
  const truceUntil = new Date(Date.now() + POST_WAR_TRUCE_MS);
  if (them) {
    await recordBossPairWarTruce(client, us.id, them.id, truceUntil);
  }
  await client.query(
    `INSERT INTO family_war_history
       (id, war_id, pair_id, winner_gang, loser_gang, winner_name, loser_name,
        winner_score, loser_score, winner_ops, loser_ops, spoils,
        garrison_stripped, district_pressured, mvp_character_id, mvp_name, mvp_points, truce_until, settled_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,now())`,
    [
      uid(),
      wid,
      wid,
      winnerGang ? String(winnerGang.id) : null,
      loserGang ? String(loserGang.id) : null,
      winnerGang ? String(winnerGang.name || '') : String(us.name || ''),
      loserGang ? String(loserGang.name || '') : String(them?.name || ''),
      winnerScore,
      loserScore,
      winnerOps,
      loserOps,
      spoils,
      garrisonStripped,
      districtPressured,
      mvpCharId,
      mvpName,
      mvpPoints,
      truceUntil,
    ],
  );
  await client.query('UPDATE gangs SET war_with=NULL, war_until=NULL, war_score_us=0, war_score_them=0 WHERE id=$1 OR id=$2', [us.id, them?.id || us.id]);
  await client.query('DELETE FROM family_war_ops WHERE war_id=$1', [wid]);
  await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [wid]);
  await settleWarBookPool(client, wid, winner, inMemoryActor);
  bus.emit(`gang:${us.id}`, { type: 'war_over', winner, spoils, districtPressured, garrisonStripped, breachDistrict, breachUntil, mvpName, truceUntil });
  if (them) bus.emit(`gang:${them.id}`, { type: 'war_over', winner, spoils, districtPressured, garrisonStripped, breachDistrict, breachUntil, mvpName, truceUntil });
  return { winner, spoils, districtPressured, garrisonStripped, breachDistrict, breachUntil, mvpName, truceUntil };
}

export async function resolveWarIfDue(
  client: PoolClientLike,
  gangId: DomainValue,
  inMemoryActor: CharacterRecord | CharacterRecord[] | null = null,
  prelockedCharIds: ReadonlySet<string> | null = null,
  prelockedAccountIds: ReadonlySet<string> | null = null,
  inMemoryAccount: AccountPersistentRecord | AccountPersistentRecord[] | null = null,
) {
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1', [gangId])).rows[0];
  if (!g || !g.war_with || new Date(g.war_until) > new Date()) return null;
  const [id1, id2] = [String(g.id), String(g.war_with)].sort();
  const wid = warPairId(id1, id2);
  const { lockedChars, lockedAccounts } = await preLockWarBookBettors(
    client,
    wid,
    inMemoryActor,
    prelockedCharIds,
    [id1, id2],
    prelockedAccountIds,
  );
  // Canonical lock order: districts BEFORE gangs.
  const lockedDistrictRows = (await client.query(
    'SELECT id FROM districts WHERE holder_gang = ANY($1::text[]) ORDER BY id ASC FOR UPDATE',
    [[id1, id2]],
  )).rows as Array<{ id: string }>;
  const prelockedDistrictIds = new Set(lockedDistrictRows.map((d) => String(d.id)));
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === gangId ? g1 : g2, them = g1?.id === gangId ? g2 : g1;
  if (!us || !us.war_with || new Date(us.war_until) > new Date()) return null; // re-check under lock
  const expectedPartner = String(us.id) === id1 ? id2 : id1;
  if (String(us.war_with) !== expectedPartner) {
    throw new GameError('contention', 'Family war state shifted — retry.');
  }
  return resolveLockedWarPair(client, us, them || null, inMemoryActor, lockedChars, prelockedDistrictIds, lockedAccounts, inMemoryAccount);
}

export async function settleWars(pool: DbPool) {
  const due = (await pool.query('SELECT id FROM gangs WHERE war_with IS NOT NULL AND war_until <= now()')).rows;
  let settled = 0;
  for (const r of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await resolveWarIfDue(client, r.id);
      await client.query('COMMIT');
      if (res) settled++;
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[settleWars]', r.id, e?.message || e);
    } finally {
      client.release();
    }
  }
  const openPools = (await pool.query("SELECT ref_id, side_a, side_b FROM war_book_pools WHERE status='open' AND event_kind='war'")).rows;
  for (const op of openPools) {
    const gA0 = (await pool.query('SELECT war_with FROM gangs WHERE id=$1', [op.side_a])).rows[0];
    const gB0 = (await pool.query('SELECT war_with FROM gangs WHERE id=$1', [op.side_b])).rows[0];
    if (!gA0 || !gB0 || gA0.war_with !== op.side_b || gB0.war_with !== op.side_a) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { lockedChars } = await preLockWarBookBettors(client, String(op.ref_id));
        const pairIds = [String(op.side_a), String(op.side_b)].sort();
        for (const gid of pairIds) {
          await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gid]);
        }
        const gA = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [op.side_a])).rows[0];
        const gB = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [op.side_b])).rows[0];
        if (!gA || !gB || gA.war_with !== op.side_b || gB.war_with !== op.side_a) {
          await lockWarBookPoolsAndVerifyBettors(client, String(op.ref_id), lockedChars);
          const forfeitWinner = (gA && !gB) ? op.side_a : ((gB && !gA) ? op.side_b : null);
          await settleWarBookPool(client, op.ref_id, forfeitWinner);
        }
        await client.query('COMMIT');
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[settleWars:orphanPool]', op.ref_id, e?.message || e);
      } finally {
        client.release();
      }
    }
  }
  const cartelDue = (await pool.query(
    'SELECT id, cartel_war_id FROM gangs WHERE cartel_war_id IS NOT NULL AND cartel_war_ends_at IS NOT NULL AND cartel_war_ends_at <= now()',
  )).rows as Array<{ id: string; cartel_war_id: string }>;
  for (const cr of cartelDue) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mvpRows = (await client.query(
        `SELECT fwc.character_id, c.account_id
           FROM family_war_contributions fwc
           JOIN characters c ON c.id = fwc.character_id AND c.alive
          WHERE fwc.war_id=$1 AND fwc.gang_id=$2
          ORDER BY fwc.character_id ASC`,
        [cr.cartel_war_id, cr.id],
      )).rows as Array<{ character_id: string; account_id?: string | null }>;
      const lockedMvpChars = new Set<string>();
      const lockedMvpAccts = new Set<string>();
      for (const cid of [...new Set(mvpRows.map((mr) => String(mr.character_id)))].sort()) {
        await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        lockedMvpChars.add(cid);
      }
      for (const aid of [...new Set(mvpRows.map((mr) => String(mr.account_id || '')).filter(Boolean))].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
        lockedMvpAccts.add(aid);
      }
      const gRow = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [cr.id])).rows[0];
      if (gRow && gRow.cartel_war_id && gRow.cartel_war_ends_at && new Date(gRow.cartel_war_ends_at) <= new Date()) {
        await settleCartelWarLocked(client, gRow, null, {
          remoteMvpPrelocked: true,
          prelockedMvpChars: lockedMvpChars,
          prelockedMvpAccounts: lockedMvpAccts,
        });
        settled++;
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[settleWars:cartel]', cr.id, e?.message || e);
    } finally {
      client.release();
    }
  }
  return { settled };
}

export async function declareWar(
  ch: CharacterRecord,
  targetGangId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: DomainValue = {},
  prelockedCharIds: ReadonlySet<string> | null = null,
  prelockedAccountIds: ReadonlySet<string> | null = null,
) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss declares war.');
  assertGangCommandActor(ch, 'declare war');
  if (targetGangId === h.owned.gangId) throw new GameError('self', 'A family war with yourself is called Tuesday.');
  if ((await activeDecree(client))?.id === 'pax')
    throw new GameError('pax', 'The Commission has declared the Pax — no new wars this week.');
  const primaryIds = [String(h.owned.gangId), String(targetGangId)].sort();
  const peekRows = (await client.query(
    'SELECT id, war_with, war_until FROM gangs WHERE id = ANY($1::text[]) ORDER BY id ASC',
    [primaryIds],
  )).rows;
  const dueWars = new Map<string, [string, string]>();
  const nowMs = Date.now();
  for (const pg of peekRows) {
    if (pg.war_with && pg.war_until && new Date(pg.war_until).getTime() <= nowMs) {
      const pairIds = [String(pg.id), String(pg.war_with)].sort() as [string, string];
      dueWars.set(warPairId(pairIds[0], pairIds[1]), pairIds);
    }
  }
  const dueWids = [...dueWars.keys()].sort();
  const dueGangIds = [...new Set([...dueWars.values()].flat())];
  const { lockedChars, lockedAccounts } = dueWids.length
    ? await preLockWarBookBettors(client, dueWids, ch, prelockedCharIds, dueGangIds, prelockedAccountIds)
    : {
        lockedChars: new Set<string>([String(ch.id), ...(prelockedCharIds ? [...prelockedCharIds] : [])]),
        lockedAccounts: new Set<string>([String(ch.account_id), ...(prelockedAccountIds ? [...prelockedAccountIds] : [])]),
      };
  const allGangIds = [...new Set([...primaryIds, ...dueGangIds])].sort();
  const allGangIdSet = new Set(allGangIds);
  // Canonical lock order: districts BEFORE gangs when settling due wars.
  const prelockedDistrictIds = new Set<string>();
  if (dueWids.length > 0) {
    const dRows = (await client.query(
      'SELECT id FROM districts WHERE holder_gang = ANY($1::text[]) ORDER BY id ASC FOR UPDATE',
      [allGangIds],
    )).rows as Array<{ id: string }>;
    for (const d of dRows) prelockedDistrictIds.add(String(d.id));
  }
  const lockedGangs = new Map<string, Record<string, unknown>>();
  for (const gid of allGangIds) {
    const row = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0];
    if (row) lockedGangs.set(gid, row);
  }
  const dueToSettle = new Map<string, [string, string]>();
  for (const pid of primaryIds) {
    const gRow = lockedGangs.get(pid);
    if (gRow && gRow.war_with && gRow.war_until && new Date(String(gRow.war_until)).getTime() <= Date.now()) {
      const partnerId = String(gRow.war_with);
      if (!allGangIdSet.has(partnerId)) {
        throw new GameError('contention', 'Family war state shifted — retry.');
      }
      const pairIds = [pid, partnerId].sort() as [string, string];
      dueToSettle.set(warPairId(pairIds[0], pairIds[1]), pairIds);
    }
  }
  for (const [, [ga, gb]] of [...dueToSettle.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const rowA = (await client.query('SELECT * FROM gangs WHERE id=$1', [ga])).rows[0];
    const rowB = (await client.query('SELECT * FROM gangs WHERE id=$1', [gb])).rows[0];
    if (rowA && rowA.war_with && new Date(rowA.war_until) <= new Date()) {
      await resolveLockedWarPair(client, rowA, rowB || null, ch, lockedChars, prelockedDistrictIds, lockedAccounts, h.acct);
    } else if (rowB && rowB.war_with && new Date(rowB.war_until) <= new Date()) {
      await resolveLockedWarPair(client, rowB, rowA || null, ch, lockedChars, prelockedDistrictIds, lockedAccounts, h.acct);
    }
  }
  const [id1, id2] = primaryIds;
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2, them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them) throw new GameError('no_gang', 'That family no longer exists.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss declares war.');
  await client.query(
    'SELECT 1 FROM gang_relations WHERE (gang_a=$1 AND gang_b=$2) OR (gang_a=$2 AND gang_b=$1) FOR UPDATE',
    [id1, id2],
  );
  if (await pactActive(client, h.owned.gangId, targetGangId))
    throw new GameError('pact', 'A sworn treaty stands between the families — break it first (and wear the mark).');
  const pairWid = warPairId(id1, id2);
  const recentTruce = (await client.query(
    'SELECT truce_until FROM family_war_history WHERE pair_id=$1 AND truce_until > now() ORDER BY truce_until DESC LIMIT 1',
    [pairWid],
  )).rows[0] as { truce_until?: string | Date } | undefined;
  if (recentTruce?.truce_until) {
    const retryAfter = Math.max(1, Math.ceil((new Date(recentTruce.truce_until).getTime() - Date.now()) / 1000));
    throw new GameError('war_truce', `A 72-hour post-war truce holds between these families (${Math.ceil(retryAfter / 3600)}h left).`, { retryAfter });
  }
  const bossRows = (await client.query(
    `SELECT gm.gang_id, c.account_id
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id IN ($1, $2) AND gm.role = 'boss'`,
    [us.id, them.id],
  )).rows as Array<{ gang_id: string; account_id: string }>;
  const bossA = bossRows.find((r) => String(r.gang_id) === String(us.id))?.account_id || null;
  const bossB = bossRows.find((r) => String(r.gang_id) === String(them.id))?.account_id || null;
  if (bossA && bossB && String(bossA) !== String(bossB)) {
    const [ba1, ba2] = [String(bossA), String(bossB)].sort();
    const bossTruce = (await client.query(
      `SELECT claimed_at AS truce_until
         FROM account_daily_claims
        WHERE account_id=$1 AND day=0 AND scope='war_boss_truce' AND claim_id=$2 AND claimed_at > now()
        LIMIT 1`,
      [ba1, ba2],
    )).rows[0] as { truce_until?: string | Date } | undefined;
    if (bossTruce?.truce_until) {
      const retryAfter = Math.max(1, Math.ceil((new Date(bossTruce.truce_until).getTime() - Date.now()) / 1000));
      throw new GameError(
        'war_truce',
        `A 72-hour post-war truce holds between these family bosses (${Math.ceil(retryAfter / 3600)}h left).`,
        { retryAfter },
      );
    }
  }
  if (us?.npc_flag || them.npc_flag) throw new GameError('npc', "They're nobody's rivals — that outfit won't put up a fight worth having.");
  if (warActive(us) || warActive(them)) throw new GameError('at_war', 'One of you is already at war.');
  if (cartelWarActive(them)) {
    throw new GameError('at_war', 'That family is currently tied up in a Cartel Proxy War.');
  }
  if (them.cartel_war_id) {
    throw new GameError('war_settling', 'That family has a finished Cartel Proxy War awaiting settlement — retry shortly.');
  }
  if (
    us.cartel_war_id
    && (
      !cartelWarActive(us)
      || Number(us.cartel_war_ops || 0) >= Math.max(1, Number(us.cartel_war_target_ops || CARTEL_WAR_TARGET_OPS))
    )
  ) {
    throw new GameError('war_settling', 'Your family has a finished Cartel Proxy War awaiting settlement — retry shortly.');
  }
  const coalition = await coalitionDiscountActive(client, us.id, them.id);
  const warMult = rosterMult(await postPower(client, h.owned.gangId, 'streetboss'), M3.ROSTER_STREETBOSS_WAR_PER);
  const warBase = Math.max(M3.WAR_COST, Math.floor(Number(them.treasury) * M3.WAR_COST_BPS / 10000));
  const warCost = Math.floor((coalition ? warBase * DIPLOMACY.COALITION_WAR_MULT : warBase) * warMult);
  if (Number(us.treasury) < warCost) throw new GameError('treasury', `War takes a ${usd(warCost)} war chest in the treasury.`);
  const mode = opts?.mode === 'campaign' ? 'campaign' : 'skirmish';
  const warDurMs = mode === 'campaign' ? M3.WAR_CAMPAIGN_MS : M3.WAR_MS;
  const until = new Date(Date.now() + warDurMs);
  const wid = warPairId(id1, id2);
  const usHadActiveCartel = cartelWarActive(us);
  const usOldCartelId = us.cartel_war_id ? String(us.cartel_war_id) : null;
  const themOldCartelId = them.cartel_war_id ? String(them.cartel_war_id) : null;
  const nextUsCartelCd = usHadActiveCartel ? new Date(Date.now() + CARTEL_WAR_CD_MS) : (us.cartel_war_cooldown_until || null);
  await client.query(
    `UPDATE gangs
        SET treasury = treasury - $2, war_with=$3, war_until=$4, war_score_us=0, war_score_them=0,
            cartel_war_id=NULL, cartel_war_name=NULL, cartel_war_ops=0, cartel_war_target_ops=0,
            cartel_war_started_at=NULL, cartel_war_ends_at=NULL, cartel_war_cooldown_until=$5
      WHERE id=$1`,
    [us.id, warCost, them.id, until, nextUsCartelCd],
  );
  if (h.owned.gang) h.owned.gang.treasury = Number(us.treasury) - warCost;
  await client.query(
    `UPDATE gangs
        SET war_with=$2, war_until=$3, war_score_us=0, war_score_them=0,
            cartel_war_id=NULL, cartel_war_name=NULL, cartel_war_ops=0, cartel_war_target_ops=0, cartel_war_started_at=NULL, cartel_war_ends_at=NULL
      WHERE id=$1`,
    [them.id, us.id, until],
  );
  if (usOldCartelId) {
    await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [usOldCartelId]);
  }
  if (themOldCartelId) {
    await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [themOldCartelId]);
  }
  await client.query(
    `INSERT INTO family_war_ops (war_id, mode, pts_a, pts_b, truce_by, truce_bps, updated_at)
     VALUES ($1, $2, 0, 0, NULL, 0, now())
     ON CONFLICT (war_id) DO UPDATE SET mode=$2, pts_a=0, pts_b=0, truce_by=NULL, truce_bps=0, updated_at=now()`,
    [wid, mode],
  );
  await h.ledger(client, { currency: 'cash', amount: -warCost, reason: 'gang:war', counterparty: us.id });
  const wbPool = await openWarBookPool(client, {
    eventKind: 'war',
    refId: wid,
    sideA: us.id,
    sideAName: us.name,
    sideB: them.id,
    sideBName: them.name,
    closesAt: new Date(Date.now() + Math.floor(warDurMs * 0.5)),
  });
  const belligerentMembers = (await client.query(
    `SELECT DISTINCT gm.gang_id, c.account_id
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id IN ($1, $2) AND c.account_id IS NOT NULL`,
    [us.id, them.id],
  )).rows as Array<{ gang_id: string; account_id: string }>;
  const warUntilIso = until.toISOString();
  for (const bm of belligerentMembers) {
    await recordWarBelligerentAccount(client, String(wbPool.id), wid, String(bm.gang_id), String(bm.account_id), warUntilIso);
  }
  bus.emit(`gang:${them.id}`, { type: 'war_declared', by: us.name, mode });
  return { ok: true, rival: them.name, cost: warCost, until, spoilsPct: M3.WAR_SPOILS, mode, warBookPoolId: wbPool.id };
}

export interface WarActionDef {
  readonly id: 'precinct_tipoff' | 'siege_artillery' | 'war_supply_drop';
  readonly name: string;
  readonly cost: number;
  readonly cdHours: number;
  readonly warOpsPoints: number;
  readonly desc: string;
}

export const WAR_ACTIONS: readonly WarActionDef[] = Object.freeze([
  Object.freeze({
    id: 'precinct_tipoff',
    name: 'Precinct Tip-Off',
    cost: 150_000,
    cdHours: 4,
    warOpsPoints: 2,
    desc: 'Bribe precinct dispatch: cuts family hit-search clocks vs your war enemy by 35% for 2h (+2 War Ops).',
  }),
  Object.freeze({
    id: 'siege_artillery',
    name: 'Siege Artillery Barrage',
    cost: 350_000,
    cdHours: 6,
    warOpsPoints: 4,
    desc: 'Strips enemy Stronghold fortifications and shaves 15% off their heaviest district garrison (+4 War Ops).',
  }),
  Object.freeze({
    id: 'war_supply_drop',
    name: 'Armory Supply Drop',
    cost: 200_000,
    cdHours: 4,
    warOpsPoints: 2,
    desc: 'Emergency crates straight into the family armory: +150 family ammo_bank rounds (+2 War Ops).',
  }),
]);

export interface CartelFactionDef {
  readonly id: 'los_muertos' | 'vory_bratva' | 'triad_harbour';
  readonly name: string;
  readonly turf: string;
  readonly blurb: string;
}

export const CARTEL_PROXY_FACTIONS: readonly CartelFactionDef[] = Object.freeze([
  Object.freeze({ id: 'los_muertos', name: 'Los Muertos Cartel', turf: 'docks', blurb: 'Narco shipping syndicate running armored barges out of Dockside.' }),
  Object.freeze({ id: 'vory_bratva', name: 'Vory Bratva', turf: 'foundry', blurb: 'Iron-ring extortionists muscling Foundry mills and contraband routes.' }),
  Object.freeze({ id: 'triad_harbour', name: 'Triad Harbour Syndicate', turf: 'neon', blurb: 'High-roller gambling & bullion smugglers operating across Neon Mile.' }),
]);

export const CARTEL_WAR_COST = 100_000;
export const CARTEL_WAR_TARGET_OPS = 25;
export const CARTEL_WAR_MS = 48 * 3600 * 1000;
export const CARTEL_WAR_CD_MS = 24 * 3600 * 1000;

export const cartelWarActive = (g: DomainValue): boolean =>
  Boolean(g && g.cartel_war_id && g.cartel_war_ends_at && new Date(g.cartel_war_ends_at).getTime() > Date.now());

async function settleCartelWarLocked(
  client: PoolClientLike,
  g: DomainValue,
  inMemoryActor: CharacterRecord | null = null,
  {
    remoteMvpPrelocked = false,
    prelockedMvpChars = null,
    prelockedMvpAccounts = null,
    inMemoryAccount = null,
  }: {
    remoteMvpPrelocked?: boolean;
    prelockedMvpChars?: ReadonlySet<string> | null;
    prelockedMvpAccounts?: ReadonlySet<string> | null;
    inMemoryAccount?: AccountPersistentRecord | null;
  } = {},
) {
  const warId = String(g.cartel_war_id || '');
  const cartelName = String(g.cartel_war_name || 'Cartel Syndicate');
  const ops = Math.max(0, Math.floor(Number(g.cartel_war_ops || 0)));
  const targetOps = Math.max(1, Math.floor(Number(g.cartel_war_target_ops || CARTEL_WAR_TARGET_OPS)));
  const won = ops >= targetOps;
  let mvpCharId: string | null = null;
  let mvpName: string | null = null;
  let mvpPoints = 0;

  if (won && warId) {
    const mvpRow = (await client.query(
      `SELECT fwc.character_id, fwc.points, c.name, c.account_id
         FROM family_war_contributions fwc
         JOIN characters c ON c.id = fwc.character_id AND c.alive
        WHERE fwc.war_id=$1 AND fwc.gang_id=$2
        ORDER BY fwc.points DESC, fwc.updated_at ASC
        LIMIT 1`,
      [warId, g.id],
    )).rows[0] as { character_id?: string; points?: number | string; name?: string; account_id?: string } | undefined;
    if (mvpRow?.character_id) {
      mvpCharId = String(mvpRow.character_id);
      const isSelf = Boolean(inMemoryActor && String(inMemoryActor.id) === mvpCharId);
      const charLocked = isSelf || (remoteMvpPrelocked && (!prelockedMvpChars || prelockedMvpChars.has(mvpCharId)));
      const acctLocked = isSelf || !mvpRow.account_id
        || (remoteMvpPrelocked && (!prelockedMvpAccounts || prelockedMvpAccounts.has(String(mvpRow.account_id))));
      if (!charLocked || !acctLocked) {
        await client.query('UPDATE gangs SET cartel_war_ends_at = now() WHERE id=$1', [g.id]);
        return { settled: false, won: true, cartelName, ops, targetOps, mvpName: null, mvpPoints: 0 };
      }
      mvpName = String(mvpRow.name || 'Soldier');
      mvpPoints = Number(mvpRow.points || 0);
      if (isSelf && inMemoryActor) {
        inMemoryActor.shipment = Number(inMemoryActor.shipment || 0) + 1;
      } else {
        await client.query('UPDATE characters SET shipment = COALESCE(shipment, 0) + 1 WHERE id=$1 AND alive', [mvpCharId]);
      }
      if (mvpRow.account_id) {
        await client.query('UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + 6 WHERE account_id=$1', [mvpRow.account_id]);
        if (inMemoryAccount && String(inMemoryAccount.account_id) === String(mvpRow.account_id)) {
          inMemoryAccount.prestige = Number(inMemoryAccount.prestige || 0) + 6;
        }
      }
      await notify(client, mvpCharId, 'war_mvp', {
        gang: g.name,
        rival: cartelName,
        points: mvpPoints,
        steel: 1,
        prestige: 6,
      });
    }
  }

  await client.query(
    `INSERT INTO family_war_history
       (id, war_id, pair_id, war_kind, winner_gang, loser_gang, winner_name, loser_name,
        winner_score, loser_score, winner_ops, loser_ops, spoils, garrison_stripped, district_pressured,
        mvp_character_id, mvp_name, mvp_points, truce_until, settled_at)
     VALUES ($1,$2,$3,'cartel',$4,$5,$6,$7,$8,$9,$10,0,0,0,NULL,$11,$12,$13,NULL,now())`,
    [
      uid(),
      warId || `cartel:${g.id}`,
      `cartel:${g.id}`,
      won ? g.id : null,
      won ? null : g.id,
      won ? g.name : cartelName,
      won ? cartelName : g.name,
      won ? ops : targetOps,
      won ? targetOps : ops,
      ops,
      mvpCharId,
      mvpName,
      mvpPoints,
    ],
  );
  const cdUntil = new Date(Date.now() + CARTEL_WAR_CD_MS);
  await client.query(
    `UPDATE gangs
        SET cartel_war_id=NULL, cartel_war_name=NULL, cartel_war_ops=0, cartel_war_target_ops=0,
            cartel_war_started_at=NULL, cartel_war_ends_at=NULL, cartel_war_cooldown_until=$2
      WHERE id=$1`,
    [g.id, cdUntil],
  );
  if (warId) {
    await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [warId]);
  }
  bus.emit(`gang:${g.id}`, { type: 'cartel_war_over', won, cartelName, ops, targetOps, mvpName });
  return { settled: true, won, cartelName, ops, targetOps, mvpName, mvpPoints };
}

export async function recordCartelWarOps(
  client: PoolClientLike,
  gangId: DomainValue,
  points: number,
  actorCharacterId: DomainValue,
  inMemoryActor: CharacterRecord | null = null,
  inMemoryAccount: AccountPersistentRecord | null = null,
): Promise<{ added: number; totalOps: number; targetOps: number; settled: boolean; won: boolean }> {
  const pts = Math.max(0, Math.floor(Number(points || 0)));
  if (!gangId || pts <= 0) return { added: 0, totalOps: 0, targetOps: 0, settled: false, won: false };
  const g = (await client.query(
    'SELECT id, name, cartel_war_id, cartel_war_name, cartel_war_ops, cartel_war_target_ops, cartel_war_ends_at FROM gangs WHERE id=$1 FOR UPDATE',
    [gangId],
  )).rows[0];
  if (!g || !cartelWarActive(g)) return { added: 0, totalOps: 0, targetOps: 0, settled: false, won: false };
  const nextOps = Math.floor(Number(g.cartel_war_ops || 0)) + pts;
  const targetOps = Math.max(1, Math.floor(Number(g.cartel_war_target_ops || CARTEL_WAR_TARGET_OPS)));
  await client.query('UPDATE gangs SET cartel_war_ops=$2 WHERE id=$1', [g.id, nextOps]);
  if (actorCharacterId) {
    await client.query(
      `INSERT INTO family_war_contributions (war_id, gang_id, character_id, points, updated_at)
       VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (war_id, gang_id, character_id)
       DO UPDATE SET points = family_war_contributions.points + EXCLUDED.points, updated_at = now()`,
      [String(g.cartel_war_id), String(g.id), String(actorCharacterId), pts],
    );
  }
  if (nextOps >= targetOps) {
    const res = await settleCartelWarLocked(client, { ...g, cartel_war_ops: nextOps }, inMemoryActor, { remoteMvpPrelocked: false, inMemoryAccount });
    return { added: pts, totalOps: nextOps, targetOps, settled: Boolean(res.settled), won: Boolean(res.won) };
  }
  return { added: pts, totalOps: nextOps, targetOps, settled: false, won: false };
}

export async function declareCartelWar(
  ch: CharacterRecord,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss declares a Cartel Proxy War.');
  assertGangCommandActor(ch, 'declare a cartel war');
  if ((await activeDecree(client))?.id === 'pax') {
    throw new GameError('pax', 'The Commission has declared the Pax — no new wars this week.');
  }
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not declare Cartel Proxy Wars.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss declares a Cartel Proxy War.');
  }
  await assertNoPendingTruceOffer(client, g.id);
  if (warActive(g)) throw new GameError('at_war', 'Finish your active Family War before opening a cartel front.');
  if (cartelWarActive(g)) throw new GameError('at_war', `Your family is already fighting ${g.cartel_war_name}.`);
  if (g.cartel_war_id) {
    throw new GameError('war_settling', `Your family's finished Cartel Proxy War against ${g.cartel_war_name || 'the cartel'} is still settling — retry shortly.`);
  }
  const nowMs = Date.now();
  const cdLeft = g.cartel_war_cooldown_until ? coolLeft(g.cartel_war_cooldown_until, nowMs) : 0;
  if (cdLeft > 0) {
    throw new GameError('cooldown', `Cartel syndicates are regrouping — ${coolWait(cdLeft)} until your next contract war.`, { cooldownSeconds: cdLeft });
  }
  if (Number(g.treasury || 0) < CARTEL_WAR_COST) {
    throw new GameError('treasury', `Launching a Cartel Proxy War takes ${usd(CARTEL_WAR_COST)} in the family treasury.`);
  }
  const rawFaction = String(body?.factionId || body?.faction || '').trim().toLowerCase();
  const faction = CARTEL_PROXY_FACTIONS.find((f) => f.id === rawFaction)
    || CARTEL_PROXY_FACTIONS[Math.floor(nowMs / (24 * 3600 * 1000)) % CARTEL_PROXY_FACTIONS.length];
  const warId = `cartel:${g.id}:${uid().slice(0, 8)}`;
  const endsAt = new Date(nowMs + CARTEL_WAR_MS);
  await client.query(
    `UPDATE gangs
        SET treasury = treasury - $2,
            cartel_war_id=$3, cartel_war_name=$4, cartel_war_ops=0,
            cartel_war_target_ops=$5, cartel_war_started_at=now(), cartel_war_ends_at=$6
      WHERE id=$1`,
    [g.id, CARTEL_WAR_COST, warId, faction.name, CARTEL_WAR_TARGET_OPS, endsAt],
  );
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - CARTEL_WAR_COST;
  await h.ledger(client, { currency: 'cash', amount: -CARTEL_WAR_COST, reason: 'gang:war', counterparty: g.id });
  const sinkShare = Math.floor(CARTEL_WAR_COST * 0.35);
  if (sinkShare > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [sinkShare]);
  }
  bus.emit(`gang:${g.id}`, { type: 'cartel_war_declared', cartelName: faction.name, targetOps: CARTEL_WAR_TARGET_OPS });
  return {
    ok: true,
    op: 'cartel_war_declared',
    warId,
    factionId: faction.id,
    cartelName: faction.name,
    cost: CARTEL_WAR_COST,
    targetOps: CARTEL_WAR_TARGET_OPS,
    endsAt: endsAt.toISOString(),
  };
}

async function executeCartelWarAction(
  ch: CharacterRecord,
  def: WarActionDef,
  client: PoolClientLike,
  h: ActionContext,
  opts: {
    useLocker?: boolean;
    prelockedCartelMvpChars?: ReadonlySet<string> | null;
    prelockedCartelMvpAccounts?: ReadonlySet<string> | null;
  } = {},
) {
  const us = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!us || !cartelWarActive(us)) throw new GameError('no_war', 'Your family is not in an active war.');
  if (us.npc_flag) throw new GameError('npc', 'NPC families do not authorize player war-room operations.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss authorizes war-room operations.');
  }
  await assertNoPendingTruceOffer(client, us.id);
  const nowMs = Date.now();
  const cdLeft = us.war_action_cd_until ? coolLeft(us.war_action_cd_until, nowMs) : 0;
  if (cdLeft > 0) {
    throw new GameError('cooldown', `War-room command is regrouping — ${coolWait(cdLeft)} until the next operation.`, { cooldownSeconds: cdLeft });
  }
  const useLocker = opts?.useLocker === true;
  const syndicateCostMult = masteryFx(h, 'syndicate');
  const effectiveCost = Math.max(1, Math.round((useLocker ? Math.round(def.cost * 0.65) : def.cost) * syndicateCostMult));
  if (Number(us.treasury || 0) < effectiveCost) {
    throw new GameError('treasury', `${def.name} requires ${usd(effectiveCost)} in the family treasury.`);
  }
  if (useLocker) {
    await consumeGangLockerMaterial(client, String(us.id), 'mat:scrap_steel', 3);
    await consumeGangLockerMaterial(client, String(us.id), 'mat:wire', 2);
  }
  const nextCd = new Date(nowMs + def.cdHours * 3600 * 1000);
  const nextTreasury = Number(us.treasury) - effectiveCost;
  const nextOps = Math.floor(Number(us.cartel_war_ops || 0)) + def.warOpsPoints;
  const targetOps = Math.max(1, Math.floor(Number(us.cartel_war_target_ops || CARTEL_WAR_TARGET_OPS)));
  let tipoffUntil: Date | null = null;
  let ammoAdded = 0;
  if (def.id === 'precinct_tipoff') {
    tipoffUntil = new Date(nowMs + 2 * 3600 * 1000);
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3, war_tipoff_until=$4, cartel_war_ops=$5 WHERE id=$1',
      [us.id, nextTreasury, nextCd, tipoffUntil, nextOps],
    );
  } else if (def.id === 'war_supply_drop') {
    ammoAdded = 150;
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3, ammo_bank=COALESCE(ammo_bank,0)+$4, cartel_war_ops=$5 WHERE id=$1',
      [us.id, nextTreasury, nextCd, ammoAdded, nextOps],
    );
    await h.ledger(client, { currency: 'ammo', amount: ammoAdded, reason: 'family:war_supply', counterparty: us.id });
    if (h.owned.gang) h.owned.gang.ammo_bank = Number(us.ammo_bank || 0) + ammoAdded;
  } else {
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3, cartel_war_ops=$4 WHERE id=$1',
      [us.id, nextTreasury, nextCd, nextOps],
    );
  }
  await h.ledger(client, { currency: 'cash', amount: -effectiveCost, reason: 'gang:war', counterparty: us.id });
  if (h.owned.gang) h.owned.gang.treasury = nextTreasury;
  await client.query(
    `INSERT INTO family_war_contributions (war_id, gang_id, character_id, points, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (war_id, gang_id, character_id)
     DO UPDATE SET points = family_war_contributions.points + EXCLUDED.points, updated_at = now()`,
    [String(us.cartel_war_id), String(us.id), String(ch.id), def.warOpsPoints],
  );
  const sinkShare = Math.floor(effectiveCost * 0.35);
  if (sinkShare > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [sinkShare]);
  }
  let cartelSettled: DomainValue = null;
  if (nextOps >= targetOps) {
    cartelSettled = await settleCartelWarLocked(client, { ...us, cartel_war_ops: nextOps }, ch, {
      remoteMvpPrelocked: Boolean(opts.prelockedCartelMvpChars && opts.prelockedCartelMvpAccounts),
      prelockedMvpChars: opts.prelockedCartelMvpChars ?? null,
      prelockedMvpAccounts: opts.prelockedCartelMvpAccounts ?? null,
      inMemoryAccount: h.acct || null,
    });
  }
  await h.track(client, ch.account_id, 'gang_war_action', { action: def.id, cost: effectiveCost, useLocker, cartelWar: String(us.cartel_war_id) });
  return {
    ok: true,
    op: 'war_action',
    action: def.id,
    name: def.name,
    cost: effectiveCost,
    ...(useLocker ? { lockerUsed: true, costSaved: def.cost - effectiveCost } : {}),
    warOpsPoints: def.warOpsPoints,
    cooldownSeconds: def.cdHours * 3600,
    cartelWar: {
      cartelName: String(us.cartel_war_name || 'Cartel Syndicate'),
      ops: nextOps,
      targetOps,
      settled: Boolean(cartelSettled?.settled),
      won: Boolean(cartelSettled?.won),
    },
    ...(tipoffUntil ? { tipoffUntil: tipoffUntil.toISOString() } : {}),
    ...(ammoAdded > 0 ? { ammoAdded } : {}),
  };
}

export async function executeWarAction(
  ch: CharacterRecord,
  rawActionId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: {
    useLocker?: boolean;
    prelockedCartelMvpChars?: ReadonlySet<string> | null;
    prelockedCartelMvpAccounts?: ReadonlySet<string> | null;
  } = {},
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss authorizes war-room operations.');
  assertGangCommandActor(ch, 'authorize a war-room operation');
  const actionKey = String(rawActionId || '').trim().toLowerCase();
  const def = WAR_ACTIONS.find((a) => a.id === actionKey);
  if (!def) {
    throw new GameError('bad_action', `Unknown war action. Choose one of: ${WAR_ACTIONS.map((a) => a.id).join(', ')}.`);
  }
  const peek = (await client.query(
    'SELECT id, war_with, war_until, cartel_war_id, cartel_war_name, cartel_war_ops, cartel_war_target_ops, cartel_war_ends_at FROM gangs WHERE id=$1',
    [h.owned.gangId],
  )).rows[0];
  const isPvpWar = Boolean(peek && warActive(peek) && peek.war_with);
  const isCartelWar = !isPvpWar && Boolean(peek && cartelWarActive(peek));
  if (!isPvpWar && !isCartelWar) {
    throw new GameError('no_war', 'Your family is not in an active war.');
  }
  if (isCartelWar) {
    return executeCartelWarAction(ch, def, client, h, opts);
  }
  const rivalId = String(peek.war_with);
  // Canonical lock order: districts (sorted) -> gangs (sorted) -> street_tax LAST.
  const lockedDistIds = new Set<string>();
  if (def.id === 'siege_artillery') {
    const rivalDists = (await client.query(
      'SELECT id FROM districts WHERE holder_gang=$1 ORDER BY id ASC',
      [rivalId],
    )).rows as Array<{ id: string }>;
    for (const d of rivalDists) {
      await client.query('SELECT id FROM districts WHERE id=$1 FOR UPDATE', [d.id]);
      lockedDistIds.add(String(d.id));
    }
  }
  const [id1, id2] = [String(h.owned.gangId), rivalId].sort();
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2;
  const them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them || !warActive(us) || String(us.war_with) !== String(them.id)) {
    throw new GameError('no_war', 'Your family is not in an active war.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families do not authorize player war-room operations.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss authorizes war-room operations.');
  }
  await assertNoPendingTruceOffer(client, us.id);
  const nowMs = Date.now();
  const cdLeft = us.war_action_cd_until ? coolLeft(us.war_action_cd_until, nowMs) : 0;
  if (cdLeft > 0) {
    throw new GameError('cooldown', `War-room command is regrouping — ${coolWait(cdLeft)} until the next operation.`, { cooldownSeconds: cdLeft });
  }
  const useLocker = opts?.useLocker === true;
  const syndicateCostMult = masteryFx(h, 'syndicate');
  const effectiveCost = Math.max(1, Math.round((useLocker ? Math.round(def.cost * 0.65) : def.cost) * syndicateCostMult));
  if (Number(us.treasury || 0) < effectiveCost) {
    throw new GameError('treasury', `${def.name} requires ${usd(effectiveCost)} in the family treasury.`);
  }
  if (useLocker) {
    await consumeGangLockerMaterial(client, String(us.id), 'mat:scrap_steel', 3);
    await consumeGangLockerMaterial(client, String(us.id), 'mat:wire', 2);
  }
  const nextCd = new Date(nowMs + def.cdHours * 3600 * 1000);
  const nextTreasury = Number(us.treasury) - effectiveCost;
  let tipoffUntil: Date | null = null;
  let garrisonStripped = 0;
  let hitDistrictId: string | null = null;
  let strongholdsStripped = 0;
  let ammoAdded = 0;

  if (def.id === 'precinct_tipoff') {
    tipoffUntil = new Date(nowMs + 2 * 3600 * 1000);
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3, war_tipoff_until=$4 WHERE id=$1',
      [us.id, nextTreasury, nextCd, tipoffUntil],
    );
  } else if (def.id === 'war_supply_drop') {
    ammoAdded = 150;
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3, ammo_bank=COALESCE(ammo_bank,0)+$4 WHERE id=$1',
      [us.id, nextTreasury, nextCd, ammoAdded],
    );
    await h.ledger(client, { currency: 'ammo', amount: ammoAdded, reason: 'family:war_supply', counterparty: us.id });
    if (h.owned.gang) h.owned.gang.ammo_bank = Number(us.ammo_bank || 0) + ammoAdded;
  } else {
    await client.query(
      'UPDATE gangs SET treasury=$2, war_action_cd_until=$3 WHERE id=$1',
      [us.id, nextTreasury, nextCd],
    );
    const heldRows = (await client.query(
      'SELECT id, garrison FROM districts WHERE holder_gang=$1 ORDER BY garrison DESC, id ASC',
      [them.id],
    )).rows as Array<{ id: string; garrison: string | number }>;
    const targetDist = heldRows.find((d) => lockedDistIds.has(String(d.id)));
    if (targetDist) {
      const curG = Math.max(0, Math.floor(Number(targetDist.garrison || 0)));
      const floorG = Number(M3.SEIZE_BASE || 350_000);
      if (curG > floorG) {
        const nextG = Math.max(floorG, Math.floor(curG * 0.85));
        garrisonStripped = curG - nextG;
        if (garrisonStripped > 0) {
          hitDistrictId = String(targetDist.id);
          await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [hitDistrictId, nextG]);
        }
      }
    }
    const stripped = await client.query(
      'UPDATE sov_structures SET siege_cd_until=NULL WHERE gang_id=$1 AND siege_cd_until IS NOT NULL AND siege_cd_until > now()',
      [them.id],
    );
    strongholdsStripped = Number(stripped.rowCount || 0);
  }

  await h.ledger(client, { currency: 'cash', amount: -effectiveCost, reason: 'gang:war', counterparty: us.id });
  if (h.owned.gang) h.owned.gang.treasury = nextTreasury;
  await recordInfrastructureWarPoints(client, String(us.id), String(them.id), def.warOpsPoints, ch.id);
  const sinkShare = Math.floor(effectiveCost * 0.35);
  if (sinkShare > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [sinkShare]);
  }
  await h.track(client, ch.account_id, 'gang_war_action', { action: def.id, cost: effectiveCost, useLocker, rival: them.id });
  bus.emit(`gang:${them.id}`, { type: 'war_action', by: us.name, action: def.id, name: def.name });
  return {
    ok: true,
    op: 'war_action',
    action: def.id,
    name: def.name,
    cost: effectiveCost,
    ...(useLocker ? { lockerUsed: true, costSaved: def.cost - effectiveCost } : {}),
    warOpsPoints: def.warOpsPoints,
    cooldownSeconds: def.cdHours * 3600,
    ...(tipoffUntil ? { tipoffUntil: tipoffUntil.toISOString() } : {}),
    ...(ammoAdded > 0 ? { ammoAdded } : {}),
    ...(garrisonStripped > 0 ? { garrisonStripped, districtId: hitDistrictId } : {}),
    ...(strongholdsStripped > 0 ? { strongholdsStripped } : {}),
  };
}

// Wave 7 — Negotiated Reparations Truce: an active war can be settled early by two-party
// consent without granting a farmed `season_wars` point. Proposer offers 0–2000 bps (0–20%)
// of their own treasury as reparations; when the rival accepts, reparations transfer treasury->treasury
// (bucket-internal §10.4 invariant) and the war clears cleanly.
export async function proposeOrAcceptWarTruce(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  opts: DomainValue = {},
  prelockedCharIds: ReadonlySet<string> | null = null,
  prelockedAccountIds: ReadonlySet<string> | null = null,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss negotiates a war truce.');
  assertGangCommandActor(ch, 'negotiate a war truce');
  const action = String(opts?.action || '').trim().toLowerCase();
  if (!['', 'propose', 'accept', 'withdraw', 'decline'].includes(action)) {
    throw new GameError('bad_request', "Action must be 'propose', 'accept', 'withdraw', or 'decline'.");
  }
  await resolveWarIfDue(client, h.owned.gangId, ch, prelockedCharIds, prelockedAccountIds, h.acct);
  const g0 = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
  if (!warActive(g0)) throw new GameError('not_at_war', 'Your family is not currently at war.');
  const [id1, id2] = [String(h.owned.gangId), String(g0.war_with)].sort();
  const wid = warPairId(id1, id2);
  let lockedChars = new Set<string>([String(ch.id), ...(prelockedCharIds ? [...prelockedCharIds] : [])]);
  if (action === 'accept' || action === '') {
    lockedChars = (await preLockWarBookBettors(client, wid, ch, prelockedCharIds)).lockedChars;
  }
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2;
  const them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them || !warActive(us) || us.war_with !== them.id)
    throw new GameError('not_at_war', 'Your family is not currently at war.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss negotiates a war truce.');
  await client.query(
    `INSERT INTO family_war_ops (war_id, mode, pts_a, pts_b, updated_at)
     VALUES ($1, 'skirmish', 0, 0, now())
     ON CONFLICT (war_id) DO NOTHING`,
    [wid],
  );
  const ops = (await client.query('SELECT * FROM family_war_ops WHERE war_id=$1 FOR UPDATE', [wid])).rows[0];
  if (action === 'withdraw') {
    if (ops?.truce_by !== us.id) throw new GameError('no_offer', 'Your family has no open truce offer to withdraw.');
    await client.query('UPDATE family_war_ops SET truce_by=NULL, truce_bps=0, updated_at=now() WHERE war_id=$1', [wid]);
    return { ok: true, op: 'war_truce_withdraw', rival: them.name };
  }
  if (action === 'decline') {
    if (ops?.truce_by !== them.id) throw new GameError('no_offer', `${them.name} has no open truce offer to decline.`);
    await client.query('UPDATE family_war_ops SET truce_by=NULL, truce_bps=0, updated_at=now() WHERE war_id=$1', [wid]);
    bus.emit(`gang:${them.id}`, { type: 'war_truce_declined', by: us.name });
    return { ok: true, op: 'war_truce_declined', rival: them.name };
  }
  if (action === 'accept' || (ops?.truce_by === them.id && action !== 'propose')) {
    if (ops?.truce_by !== them.id) throw new GameError('no_offer', `${them.name} has not offered a truce yet.`);
    const bps = Math.max(0, Math.min(2000, Math.floor(Number(ops.truce_bps || 0))));
    const reparations = Math.floor(Number(them.treasury) * bps / 10000);
    if (bps > 0 && reparations <= 0) {
      throw new GameError('treasury', 'Their treasury can no longer cover the promised truce reparations.');
    }
    await lockWarBookPoolsAndVerifyBettors(client, wid, lockedChars);
    if (reparations > 0) {
      await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [them.id, reparations]);
      await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [us.id, reparations]);
      if (h.owned.gang) h.owned.gang.treasury = Number(us.treasury) + reparations;
    }
    const truceUntil = new Date(Date.now() + POST_WAR_TRUCE_MS);
    await recordBossPairWarTruce(client, us.id, them.id, truceUntil);
    await client.query(
      `INSERT INTO family_war_history
         (id, war_id, pair_id, winner_gang, loser_gang, winner_name, loser_name,
          winner_score, loser_score, winner_ops, loser_ops, spoils,
          garrison_stripped, district_pressured, mvp_character_id, mvp_name, mvp_points, truce_until, settled_at)
       VALUES ($1,$2,$3,NULL,NULL,$4,$5,0,0,0,0,$6,0,NULL,NULL,NULL,0,$7,now())`,
      [uid(), wid, wid, String(us.name || ''), String(them.name || ''), reparations, truceUntil],
    );
    await client.query('UPDATE gangs SET war_with=NULL, war_until=NULL, war_score_us=0, war_score_them=0 WHERE id=$1 OR id=$2', [us.id, them.id]);
    await client.query('DELETE FROM family_war_ops WHERE war_id=$1', [wid]);
    await client.query('DELETE FROM family_war_contributions WHERE war_id=$1', [wid]);
    await settleWarBookPool(client, wid, null, ch);
    bus.emit(`gang:${us.id}`, { type: 'war_truce', rival: them.name, reparations, truceUntil });
    bus.emit(`gang:${them.id}`, { type: 'war_truce', rival: us.name, reparations: -reparations, truceUntil });
    return { ok: true, op: 'war_truce_settled', rival: them.name, reparations, reparationsBps: bps, truceUntil };
  }
  const bps = opts?.reparationsBps === undefined || opts?.reparationsBps === null
    ? 0
    : parseStrictInt(opts.reparationsBps, 'bad_request', 'Reparations offer must be a whole integer between 0 and 2000 bps (0%–20% of treasury).');
  if (bps < 0 || bps > 2000)
    throw new GameError('bad_request', 'Reparations offer must be between 0 and 2000 bps (0%–20% of treasury).');
  await client.query('UPDATE family_war_ops SET truce_by=$2, truce_bps=$3, updated_at=now() WHERE war_id=$1', [wid, us.id, bps]);
  const quoted = Math.floor(Number(us.treasury) * bps / 10000);
  bus.emit(`gang:${them.id}`, { type: 'war_truce_offered', by: us.name, reparationsBps: bps, quoted });
  return { ok: true, op: 'war_truce_proposed', rival: them.name, reparationsBps: bps, quotedReparations: quoted };
}

export async function acceptWarTruce(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  return proposeOrAcceptWarTruce(ch, client, h, { ...(opts && typeof opts === 'object' ? opts : {}), action: 'accept' });
}

// ═══════════════════ TURF (§5.5) ═══════════════════

// ═══════════════════ TURF (§5.5) ═══════════════════
// ── THE WATCH (the strategy package's TIME WINDOW) ──
export const watchWindowH = () => Math.max(1, Math.round(M3.WATCH_WINDOW_H * seasonFx('watchWindowMult')));
export const onWatch = (d: DomainValue, now = Date.now()) => {
  if (d?.watch_hour == null) return false;
  return ((cityHourOf(now).hour - Number(d.watch_hour) + 24) % 24) < watchWindowH();
};
export const watchMult = (d: DomainValue, now = Date.now()) => (onWatch(d, now) ? 1 : M3.WATCH_SURPRISE_MULT);

export async function setWatch(ch: CharacterRecord, districtId: DomainValue, hour: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canFieldCommand(h)) throw new GameError('rank', 'Only the boss, underboss or capo sets the watch.');
  assertGangCommandActor(ch, 'set the district watch');
  if ((typeof hour !== 'number' && typeof hour !== 'string') || (typeof hour === 'string' && !hour.trim())) {
    throw new GameError('bad_hour', 'Pick the hour your family stands ready (0–23 UTC).');
  }
  const hr = Number(hour);
  if (!Number.isInteger(hr) || hr < 0 || hr > 23) throw new GameError('bad_hour', 'Pick the hour your family stands ready (0–23 UTC).');
  const d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!d) throw new GameError('bad_district', 'No such district.');
  if (d.holder_gang !== h.owned.gangId) throw new GameError('not_held', "You don't hold that district.");
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not set district watches.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (!callerRole || !['boss', 'underboss', 'capo'].includes(callerRole))
    throw new GameError('rank', 'Only the boss, underboss or capo sets the watch.');
  if (contestLive(d)) throw new GameError('contested', 'Not with a contest running on it — the watch is what you committed to.');
  await client.query('UPDATE districts SET watch_hour=$2 WHERE id=$1', [districtId, hr]);
  return { ok: true, district: districtId, watchHour: hr, windowH: watchWindowH(),
    onWatchNow: onWatch({ watch_hour: hr }), surpriseMult: M3.WATCH_SURPRISE_MULT };
}

// ═══ FAMILY CHARTERS — what the family IS ════════════════════════════════════════════════════════
export async function chooseCharter(ch: CharacterRecord, charterId: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (h.owned.gangRole !== 'boss') throw new GameError('rank', 'Only the boss says what the family is.');
  assertGangCommandActor(ch, 'choose a family charter');
  const pick = familyCharterOf(charterId);
  if (!pick) throw new GameError('bad_charter', 'No such charter.');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('gang', 'No family to charter.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not adopt player charters.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss') throw new GameError('rank', 'Only the boss says what the family is.');
  if (g.charter === pick.id) throw new GameError('already', `The family already runs as ${pick.name}.`);
  const first = !g.charter;
  const currency = String(opts?.currency || 'omr').trim().toLowerCase() === 'cash' ? 'cash' : 'omr';
  let cost = 0;
  let cashCost = 0;
  if (!first) {
    const since = g.charter_at ? Date.now() - new Date(g.charter_at).getTime() : Infinity;
    const charterCool = Number.isFinite(since) ? coolLeft(Date.now() + (FAMILY_CHARTER.CHANGE_CD_MS - since)) : 0;
    if (charterCool)
      throw new GameError('cooldown', `The family only re-founds itself so often — ${coolWait(charterCool)} to go.`, { cooldownSeconds: charterCool });
    if (currency === 'cash') {
      await assertNoPendingTruceOffer(client, g.id);
      cashCost = FAMILY_CHARTER_CASH_REFOUND;
      if (Number(g.treasury || 0) < cashCost) {
        throw new GameError('treasury', `Re-founding the family in cash takes ${usd(cashCost)} from treasury (${usd(Math.floor(Number(g.treasury || 0)))} on hand).`);
      }
    } else {
      cost = FAMILY_CHARTER.CHANGE_OMR;
      if (Number(g.omr_reserve) < cost)
        throw new GameError('reserve', `Re-founding the family takes ${cost} $OMR from the reserve (${Math.floor(Number(g.omr_reserve))} on hand) or ${usd(FAMILY_CHARTER_CASH_REFOUND)} cash treasury.`);
    }
  }
  await client.query(
    'UPDATE gangs SET charter=$2, omr_reserve=omr_reserve-$3, treasury=treasury-$4, charter_at=CASE WHEN ($3 > 0 OR $4 > 0) THEN now() ELSE charter_at END WHERE id=$1',
    [g.id, pick.id, cost, cashCost],
  );
  if (cost > 0) await h.ledger(client, { currency: 'omr', amount: -cost, reason: 'vanity:charter', counterparty: g.id });
  if (cashCost > 0) await h.ledger(client, { currency: 'cash', amount: -cashCost, reason: 'season:charter', counterparty: g.id });
  if (h.owned.gang) {
    h.owned.gang.charter = pick.id;
    h.owned.gang.omr_reserve = Number(g.omr_reserve) - cost;
    h.owned.gang.treasury = Number(g.treasury || 0) - cashCost;
  }
  bus.emit('streets', { type: 'charter', gang: g.name, charter: pick.name });
  await h.track(client, ch.account_id, 'gang_charter', { charter: pick.id, cost, cashCost, currency: first ? 'free' : currency });
  return { ok: true, charter: { id: pick.id, name: pick.name, good: pick.good, bad: pick.bad },
    cost, cashCost, currency: first ? 'free' : currency, free: first,
    reserve: Number(g.omr_reserve) - cost, treasury: Number(g.treasury || 0) - cashCost,
    changeOmr: FAMILY_CHARTER.CHANGE_OMR, changeCash: FAMILY_CHARTER_CASH_REFOUND,
    changeAfterH: Math.round(FAMILY_CHARTER.CHANGE_CD_MS / 3600000) };
}

// ── THE PRICE OF TURF — the ONE computation the outright claim and the sealed contest's floor
export async function turfQuote(client: Queryable, ch: DomainValue, d: DomainValue, gangId: DomainValue) {
  const occupied = !!d.npc_holder;
  const defending = !!d.holder_gang && d.holder_gang === gangId;
  let base: DomainValue, premium = 0;
  if (occupied) {
    const fixture: DomainValue = worldNpcOf(d.npc_holder);
    if (levelOf(Number(ch.respect)) < (fixture?.minLvl || 0))
      throw new GameError('level', `Taking ${fixture.name}'s turf takes level ${fixture.minLvl}.`);
    const frac = await outfitStrengthFrac(client, fixture);
    base = liberationCost(fixture, frac);
  } else {
    base = d.holder_gang ? Math.max(M3.SEIZE_BASE, Math.floor(Number(d.garrison) * M3.SEIZE_OUTBID)) : M3.SEIZE_BASE;
    if (!defending) {
      const op = (await client.query('SELECT tier FROM territory_rackets WHERE district_id=$1', [d.id])).rows[0];
      premium = op ? Math.floor(territoryBuildCost(op.tier) * M3.TERRITORY_SEIZE_BPS / 10000) : 0;
      const opTakeFloor = op ? Math.floor(Number(territoryTierOf(op.tier)?.incomePerHr || 0) * 12) : 0;
      if (opTakeFloor > base + premium) premium = opTakeFloor - base;
    }
  }
  const sovBonus = (occupied || defending) ? 0 : await sovGarrisonBonus(client, d.id);
  const rawEnforcer = (!occupied && !defending && d.holder_gang)
    ? await postPower(client, d.holder_gang, 'enforcer') * M3.ROSTER_ENFORCER_GARRISON : 0;
  let enforcerDivisor = 1;
  if (!occupied && !defending && d.holder_gang) {
    const defenderHeld = Number((await client.query(
      'SELECT COUNT(*) n FROM districts WHERE holder_gang=$1',
      [d.holder_gang],
    )).rows[0]?.n || 0);
    const activeDefensiveContests = Number((await client.query(
      `SELECT COUNT(DISTINCT b.district_id) n
         FROM district_bids b
         JOIN districts dx ON dx.id = b.district_id
        WHERE dx.holder_gang = $1 AND dx.contest_until > now()`,
      [d.holder_gang],
    )).rows[0]?.n || 0);
    if (defenderHeld >= 4 || activeDefensiveContests >= 2) {
      enforcerDivisor = 1 + (defenderHeld >= 4 ? defenderHeld - 3 : 0) + Math.max(0, activeDefensiveContests - 1);
    }
  }
  const enforcer = enforcerDivisor > 1 ? Math.floor(rawEnforcer / enforcerDivisor) : rawEnforcer;
  const coalition = !occupied && !defending && !!d.holder_gang
    && !!(await coalitionDiscountActive(client, gangId, d.holder_gang));
  const surprise = (!occupied && !defending && d.holder_gang) ? watchMult(d) : 1;
  let contiguity = 1, foothold = 1;
  if (!occupied && !defending && d.holder_gang) {
    const nb = districtNeighbours(d.id);
    const all = (await client.query('SELECT id, holder_gang FROM districts')).rows;
    const held = all.filter((x: DomainValue) => nb.includes(x.id) && x.holder_gang);
    contiguity = MAP.NEIGHBOUR_PREMIUM_MULT ** held.filter((x: DomainValue) => x.holder_gang === d.holder_gang).length;
    if (gangId && held.some((x: DomainValue) => x.holder_gang === gangId)) foothold = MAP.ADJACENT_MULT;
  }
  const reckoning = seasonFx('floorMult');
  let charterMult = 1;
  let expansionMult = 1;
  if (gangId && !defending) {
    const me = (await client.query('SELECT charter FROM gangs WHERE id=$1', [gangId])).rows[0];
    charterMult = charterFx(me?.charter, 'turfMult');
    const attackerHeld = Number((await client.query(
      'SELECT COUNT(*) n FROM districts WHERE holder_gang=$1',
      [gangId],
    )).rows[0]?.n || 0);
    if (attackerHeld >= 3) {
      expansionMult = 1 + 0.20 * (attackerHeld - 2);
    }
  }
  let overextDiscountMult = 1;
  if (!occupied && !defending && d.holder_gang) {
    const overext = await empireOverextensionOf(client, d.holder_gang);
    if (overext.overextended && overext.unfortifiedDistricts.includes(String(d.id))) {
      overextDiscountMult = overext.claimDiscountMult;
    }
  }
  const cost = defending
    ? Math.max(M3.SEIZE_BASE, Math.floor(base * DIPLOMACY.COALITION_SEIZE_MULT * MAP.ADJACENT_MULT * charterFx('outfit', 'turfMult') * reckoning))
    : Math.floor((base + sovBonus + premium + enforcer)
      * (coalition ? DIPLOMACY.COALITION_SEIZE_MULT : 1) * surprise * contiguity * foothold * reckoning * charterMult * expansionMult * overextDiscountMult);
  return { occupied, defending, base, premium, sovBonus, enforcer, enforcerDivisor, coalition, surprise, contiguity, foothold, reckoning, charterMult, expansionMult, overextDiscountMult, cost };
}

const contestLive = (d: DomainValue, at = Date.now()) => !!d.contest_until && new Date(d.contest_until).getTime() > at;

export async function seizeDistrict(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss seizes turf.');
  assertGangCommandActor(ch, 'seize turf');
  if (!DISTRICTS.find((d: DomainValue) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  let d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  let settledEmit: DomainValue = null;
  if (d && d.contest_until && !contestLive(d)) {
    const settled = await settleContest(client, districtId, { extraGangIds: h.owned.gangId ? [String(h.owned.gangId)] : [] });
    settledEmit = settled?.emit || null;
    d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  }
  if (d.holder_gang === h.owned.gangId) throw new GameError('held', 'You already hold that district.');
  if (d.holder_gang)
    throw new GameError('contested', 'That district belongs to a family. You take it by staking a claim — a sealed contest — not by buying it.');
  if (contestLive(d))
    throw new GameError('contested', 'A contest is already running on that district — stake a claim.');
  const { occupied, base, premium, cost } = await turfQuote(client, ch, d, h.owned.gangId);
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not seize player districts.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss seizes turf.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (Number(g.treasury) < cost)
    throw new GameError('treasury', occupied
      ? `Liberating that district from ${worldNpcOf(d.npc_holder)?.name || 'the occupiers'} takes ${usd(cost)} from the treasury (beat the outfit down to cheapen it).`
      : `Seizing that district takes ${usd(cost)} from the treasury${premium ? ` (${usd(premium)} of it the war premium on its operation)` : ''}.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, cost]);
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  await client.query(
    'UPDATE districts SET holder_gang=$2, npc_holder=NULL, garrison=$3, seized_at=$4, watch_hour=NULL, protection_bps=0, customs_toll_bps=500, customs_blockade_until=NULL WHERE id=$1',
    [districtId, h.owned.gangId, base, now()],
  );
  if (!g.turf_payroll_at) {
    const heldNow = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [h.owned.gangId])).rows[0]?.n || 0);
    if (heldNow >= TURF_PAYROLL.MIN_DISTRICTS) {
      await client.query('UPDATE gangs SET turf_payroll_at = now() WHERE id=$1 AND turf_payroll_at IS NULL', [h.owned.gangId]);
    }
  }
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: `turf:seize:${districtId}`, counterparty: h.owned.gangId });
  if (!occupied) await seizeTerritoryRackets(client, districtId, h.owned.gangId);
  const razed = occupied ? false : await razeSov(client, districtId);
  if (!h.owned.held.includes(districtId)) h.owned.held.push(districtId);
  if (settledEmit) bus.emit('streets', settledEmit);
  bus.emit('streets', occupied ? { type: 'liberated', district: districtId, gang: g.name, npc: worldNpcOf(d.npc_holder)?.name }
    : { type: 'seize', district: districtId, gang: g.name });
  return { ok: true, district: districtId, garrison: base, premium, cost, liberated: occupied, razedStronghold: razed };
}

// ── THE SEALED BID (the strategy package's SIMULTANEOUS DECISION) ──
export async function stakeClaim(ch: CharacterRecord, districtId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss stakes a claim.');
  assertGangCommandActor(ch, 'stake a claim');
  if (!DISTRICTS.find((x: DomainValue) => x.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const total = parseStrictInt(amount, 'amount', 'Name a whole dollar stake.');
  if (total <= 0) throw new GameError('amount', 'Name what you are putting up.');
  let d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  let settledEmit: DomainValue = null;
  if (d && d.contest_until && !contestLive(d)) {
    const settled = await settleContest(client, districtId, { extraGangIds: h.owned.gangId ? [String(h.owned.gangId)] : [] });
    settledEmit = settled?.emit || null;
    d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  }
  if (!d.holder_gang && !contestLive(d)) throw new GameError('not_contested', d.npc_holder
    ? 'An outfit garrisons that district — you liberate it outright, there is nobody to bargain with.'
    : 'Nobody holds that district. Take it outright.');
  const gangId = h.owned.gangId;
  if (d.holder_gang === gangId && !contestLive(d)) {
    throw new GameError('not_contested', 'Your family already holds that district — wait for a challenger to open a contest before staking a defense.');
  }
  if (d.holder_gang && d.holder_gang !== gangId && await pactActive(client, gangId, d.holder_gang)) {
    throw new GameError('pact', 'A sworn treaty stands between the families — break it first (and wear the mark).');
  }
  const q = await turfQuote(client, ch, d, gangId);
  const nowMs = Date.now();
  const open = contestLive(d, nowMs);
  const sov = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1', [districtId])).rows[0];
  const standingSov = !!(sov && (nowMs - new Date(sov.upkeep_at).getTime() <= SOV.CRUMBLE_MS));
  if (standingSov && !q.defending && !open && d.watch_hour != null && !onWatch(d, nowMs) && !windowOpen(sov, nowMs)) {
    throw new GameError(
      'stronghold_standing',
      'Their stronghold walls bar an off-watch surprise claim — contest during their declared watch or vulnerability window, or siege the stronghold first.',
    );
  }
  if (total < q.cost) throw new GameError('floor', `A stake on that district starts at ${usd(q.cost)}.`, { floor: q.cost });
  const baseContestMs = standingSov ? Math.max(M3.CONTEST_MS, 4 * 3600 * 1000) : M3.CONTEST_MS;
  const until = open ? new Date(d.contest_until) : new Date(nowMs + Math.round(baseContestMs * seasonFx('contestMsMult')));
  const prior = Number((await client.query('SELECT amount FROM district_bids WHERE district_id=$1 AND gang_id=$2',
    [districtId, gangId])).rows[0]?.amount || 0);
  if (total <= prior) throw new GameError('raise', `You already have ${usd(Math.floor(prior))} on that district. A stake only goes up.`);
  const delta = total - prior;
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not contest player districts.');
  const callerRole = await liveGangRole(client, gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss stakes a claim.');
  await assertNoPendingTruceOffer(client, gangId);
  if (Number(g.treasury) < delta) throw new GameError('treasury', `Raising that stake takes ${usd(delta)} more from the treasury.`);
  if (!open) await client.query('UPDATE districts SET contest_until=$2 WHERE id=$1', [districtId, until]);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [gangId, delta]);
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - delta;
  if (prior) await client.query('UPDATE district_bids SET amount=$3, at=$4 WHERE district_id=$1 AND gang_id=$2', [districtId, gangId, total, now()]);
  else await client.query('INSERT INTO district_bids (district_id, gang_id, amount, at) VALUES ($1,$2,$3,$4)', [districtId, gangId, total, now()]);
  await h.ledger(client, { currency: 'cash', amount: -delta, reason: 'turf:claim', counterparty: gangId });
  const families = Number((await client.query('SELECT COUNT(*) n FROM district_bids WHERE district_id=$1', [districtId])).rows[0].n);
  if (settledEmit) bus.emit('streets', settledEmit);
  if (!open) bus.emit('streets', { type: 'contest', district: districtId, holder: (await client.query('SELECT name FROM gangs WHERE id=$1', [d.holder_gang])).rows[0]?.name });
  return { ok: true, district: districtId, staked: total, added: delta, floor: q.cost,
    defending: q.defending, families,
    resolvesSeconds: Math.max(0, Math.round((until.getTime() - nowMs) / 1000)),
    lossBps: contestLossBpsFor(g.charter) };
}

export function contestLossBpsFor(charter: DomainValue) {
  return Math.min(9999, Math.round(M3.CONTEST_LOSS_BPS * charterFx(charter, 'contestLossMult')));
}

export async function contributeCoalitionTurf(
  ch: CharacterRecord,
  districtId: DomainValue,
  rawAmount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
  assertGangCommandActor(ch, 'commit coalition turf funds');
  if (!DISTRICTS.find((x: DomainValue) => x.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const isOptsObj = typeof rawAmount === 'object' && rawAmount !== null && !Array.isArray(rawAmount);
  const parsedAmt = isOptsObj ? rawAmount.amount : rawAmount;
  const requestedLead = isOptsObj && rawAmount.leadGangId
    ? String(rawAmount.leadGangId).trim()
    : null;
  const amount = parseStrictInt(parsedAmt, 'amount', `Coalition turf contributions must be a whole dollar figure starting at ${usd(10000)}.`);
  if (amount < 10000) {
    throw new GameError('amount', `Coalition turf contributions start at ${usd(10000)}.`);
  }
  const allyGangId = String(h.owned.gangId);
  // STRICT LOCK ORDER: districts -> district_bids -> gangs
  const d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!d || !d.holder_gang || !contestLive(d)) {
    throw new GameError('not_contested', 'No active turf contest is running on that district.');
  }
  if (d.holder_gang === allyGangId) {
    throw new GameError('defending', 'Your family holds that district — raise your own defensive stake directly.');
  }
  const bidRows = (await client.query(
    'SELECT * FROM district_bids WHERE district_id=$1 ORDER BY amount DESC, gang_id ASC FOR UPDATE',
    [districtId],
  )).rows;
  let leadBid: DomainValue = null;
  for (const b of bidRows) {
    if (b.gang_id === d.holder_gang || b.gang_id === allyGangId) continue;
    if (requestedLead && b.gang_id !== requestedLead) continue;
    const shared = await sharedActiveCoalition(client, allyGangId, b.gang_id, d.holder_gang);
    if (shared) {
      leadBid = b;
      break;
    }
  }
  if (!leadBid) {
    throw new GameError('no_coalition_bid', 'No coalition ally currently holds a challenger stake on that district.');
  }
  const leadGangId = String(leadBid.gang_id);
  const [gid1, gid2] = [allyGangId, leadGangId].sort();
  const gangRows = (await client.query('SELECT * FROM gangs WHERE id IN ($1,$2) ORDER BY id FOR UPDATE', [gid1, gid2])).rows;
  const allyGang = gangRows.find((g: DomainValue) => g.id === allyGangId);
  const leadGang = gangRows.find((g: DomainValue) => g.id === leadGangId);
  if (!allyGang || !leadGang) throw new GameError('no_gang', 'Coalition family no longer exists.');
  if (allyGang.npc_flag) throw new GameError('npc', 'NPC families do not back coalition turf bids.');
  const callerRole = await liveGangRole(client, allyGangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
  await assertNoPendingTruceOffer(client, allyGangId);
  if (Number(allyGang.treasury) < amount) {
    throw new GameError('treasury', `Your family treasury holds ${usd(Math.floor(Number(allyGang.treasury)))} — short of ${usd(amount)}.`);
  }
  const nextPooled = Number(leadBid.amount) + amount;
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [allyGangId, amount]);
  await client.query('UPDATE district_bids SET amount = $3 WHERE district_id=$1 AND gang_id=$2', [districtId, leadGangId, nextPooled]);
  await client.query(
    `INSERT INTO turf_contest_contributions (district_id, lead_gang_id, contributor_gang_id, amount)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (district_id, lead_gang_id, contributor_gang_id)
     DO UPDATE SET amount = turf_contest_contributions.amount + EXCLUDED.amount`,
    [districtId, leadGangId, allyGangId, amount],
  );
  await h.ledger(client, { characterId: null, currency: 'cash', amount: -amount, reason: 'turf:claim', counterparty: allyGangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(allyGang.treasury) - amount;
  const updatedContrib = (await client.query(
    'SELECT amount FROM turf_contest_contributions WHERE district_id=$1 AND lead_gang_id=$2 AND contributor_gang_id=$3',
    [districtId, leadGangId, allyGangId],
  )).rows[0];
  bus.emit(`gang:${leadGangId}`, { type: 'coalition_turf_backed', by: allyGang.name, district: districtId, amount, pooledStake: nextPooled });
  return {
    ok: true,
    op: 'coalition_turf_contribute',
    district: districtId,
    leadGangId,
    leadGangName: leadGang.name,
    contributed: amount,
    totalContributed: Number(updatedContrib?.amount || amount),
    pooledStake: nextPooled,
  };
}

export async function recordTurfMomentum(
  client: PoolClientLike,
  gangId: DomainValue,
  districtId: DomainValue,
  points: number,
) {
  if (!gangId || !districtId) return 0;
  const add = Math.max(0, Math.floor(Number(points || 0)));
  if (add <= 0) return 0;
  await client.query('SAVEPOINT turf_momentum');
  try {
    const d = (await client.query(
      'SELECT contest_until FROM districts WHERE id=$1',
      [districtId],
    )).rows[0];
    if (!d || !contestLive(d)) {
      await client.query('RELEASE SAVEPOINT turf_momentum');
      return 0;
    }
    const res = await client.query(
      `INSERT INTO turf_contest_momentum (district_id, gang_id, points, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (district_id, gang_id)
       DO UPDATE SET points = turf_contest_momentum.points + EXCLUDED.points, updated_at = now()
       RETURNING points`,
      [districtId, gangId, add],
    );
    await client.query('RELEASE SAVEPOINT turf_momentum');
    return Number(res.rows[0]?.points || add);
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT turf_momentum').catch(() => {});
    return 0;
  }
}

export async function settleContest(
  client: PoolClientLike,
  districtId: DomainValue,
  opts: { extraGangIds?: readonly string[] } = {},
) {
  const d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!d || contestLive(d)) return null;
  const bids = (await client.query('SELECT * FROM district_bids WHERE district_id=$1 ORDER BY gang_id', [districtId])).rows;
  if (!bids.length) {
    await client.query('DELETE FROM turf_contest_contributions WHERE district_id=$1', [districtId]);
    await client.query('DELETE FROM turf_contest_momentum WHERE district_id=$1', [districtId]);
    await client.query('UPDATE districts SET contest_until=NULL WHERE id=$1', [districtId]);
    return { district: districtId, bids: 0, emit: null };
  }
  const momentumRows = (await client.query(
    'SELECT gang_id, points FROM turf_contest_momentum WHERE district_id=$1',
    [districtId],
  )).rows;
  const momentumByGang = new Map<string, number>(
    momentumRows.map((r: DomainValue) => [String(r.gang_id), Math.max(0, Number(r.points || 0))]),
  );
  const effectiveBidOf = (b: DomainValue) => {
    const pts = momentumByGang.get(String(b.gang_id)) || 0;
    const mult = 1 + Math.min(0.30, pts * 0.01);
    return Math.round(Number(b.amount) * mult);
  };
  const contribRows = (await client.query(
    'SELECT * FROM turf_contest_contributions WHERE district_id=$1 ORDER BY lead_gang_id, contributor_gang_id',
    [districtId],
  )).rows;
  const gangIdsToLock = [...new Set([
    ...bids.map((b: DomainValue) => String(b.gang_id)),
    ...contribRows.map((c: DomainValue) => String(c.contributor_gang_id)),
    ...(d.holder_gang ? [String(d.holder_gang)] : []),
    ...(opts?.extraGangIds ? opts.extraGangIds.filter(Boolean).map(String) : []),
  ])].sort();
  const live = new Map<DomainValue, DomainValue>();
  for (const gid of gangIdsToLock) {
    const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0];
    if (g) live.set(gid, g);
  }
  let win: DomainValue = null;
  for (const b of bids) {
    if (!live.has(b.gang_id)) continue;
    if (!win) { win = b; continue; }
    const a = effectiveBidOf(b), w = effectiveBidOf(win);
    if (a > w || (a === w && b.gang_id === d.holder_gang)) win = b;
  }
  const results: DomainValue[] = [];
  for (const b of bids) {
    const amt = Number(b.amount);
    const alive = live.get(b.gang_id);
    if (win && b.gang_id === win.gang_id) {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'turf:claim:burn', counterparty: b.gang_id });
      await client.query('DELETE FROM turf_contest_contributions WHERE district_id=$1 AND lead_gang_id=$2', [districtId, b.gang_id]);
      results.push({ gangId: b.gang_id, staked: amt, won: true, back: 0 });
      continue;
    }
    const leadContribs = contribRows.filter((c: DomainValue) => c.lead_gang_id === b.gang_id);
    if (!leadContribs.length) {
      if (!alive) {
        await ledger(client, { currency: 'cash', amount: -amt, reason: 'turf:claim:burn', counterparty: b.gang_id });
        results.push({ gangId: b.gang_id, staked: amt, won: false, back: 0, dissolved: true });
        continue;
      }
      const lossBps = contestLossBpsFor(alive.charter);
      const back = Math.floor(amt * (10000 - lossBps) / 10000);
      const burn = amt - back;
      if (back > 0) {
        await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [b.gang_id, back]);
        await ledger(client, { currency: 'cash', amount: back, reason: 'turf:claim:refund', counterparty: b.gang_id });
      }
      if (burn > 0) await ledger(client, { currency: 'cash', amount: -burn, reason: 'turf:claim:burn', counterparty: b.gang_id });
      results.push({ gangId: b.gang_id, staked: amt, won: false, back });
      continue;
    }
    const lossBps = alive ? contestLossBpsFor(alive.charter) : M3.CONTEST_LOSS_BPS;
    const totalBack = Math.floor(amt * (10000 - lossBps) / 10000);
    const contribSum = leadContribs.reduce((acc: number, c: DomainValue) => acc + Math.max(0, Math.floor(Number(c.amount || 0))), 0);
    const leadOwn = Math.max(0, amt - contribSum);
    const allocations: Array<{ gangId: string; share: number; alloc: number }> = [];
    if (leadOwn > 0) {
      allocations.push({ gangId: String(b.gang_id), share: leadOwn, alloc: amt > 0 ? Math.floor(totalBack * leadOwn / amt) : 0 });
    }
    for (const c of leadContribs) {
      const cShare = Math.max(0, Math.floor(Number(c.amount || 0)));
      if (cShare > 0) {
        allocations.push({
          gangId: String(c.contributor_gang_id),
          share: cShare,
          alloc: amt > 0 ? Math.floor(totalBack * cShare / amt) : 0,
        });
      }
    }
    const allocatedSum = allocations.reduce((acc, x) => acc + x.alloc, 0);
    const remainder = Math.max(0, totalBack - allocatedSum);
    if (remainder > 0 && allocations.length) {
      const remTarget = allocations.find(x => live.has(x.gangId)) || allocations[0];
      remTarget.alloc += remainder;
    }
    let actualRefunded = 0;
    let leadBack = 0;
    for (const item of allocations) {
      if (item.alloc > 0 && live.has(item.gangId)) {
        await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [item.gangId, item.alloc]);
        await ledger(client, { currency: 'cash', amount: item.alloc, reason: 'turf:claim:refund', counterparty: item.gangId });
        actualRefunded += item.alloc;
        if (item.gangId === String(b.gang_id)) leadBack += item.alloc;
      }
    }
    const burn = amt - actualRefunded;
    if (burn > 0) {
      await ledger(client, { currency: 'cash', amount: -burn, reason: 'turf:claim:burn', counterparty: b.gang_id });
    }
    await client.query('DELETE FROM turf_contest_contributions WHERE district_id=$1 AND lead_gang_id=$2', [districtId, b.gang_id]);
    results.push({ gangId: b.gang_id, staked: amt, won: false, back: leadBack, dissolved: !alive });
  }
  const winAmt = win ? Number(win.amount) : 0;
  const changed = !!win && win.gang_id !== d.holder_gang;
  const heldGarrison = Math.max(winAmt, Number(d.garrison) || 0);
  if (changed) {
    const oldHolder = d.holder_gang;
    await client.query(
      'UPDATE districts SET holder_gang=$2, npc_holder=NULL, garrison=$3, seized_at=$4, watch_hour=NULL, contest_until=NULL, protection_bps=0, customs_toll_bps=500, customs_blockade_until=NULL WHERE id=$1',
      [districtId, win.gang_id, heldGarrison, now()],
    );
    await seizeTerritoryRackets(client, districtId, win.gang_id);
    await razeSov(client, districtId);
    const winHeldNow = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [win.gang_id])).rows[0]?.n || 0);
    if (winHeldNow >= TURF_PAYROLL.MIN_DISTRICTS) {
      await client.query('UPDATE gangs SET turf_payroll_at = now() WHERE id=$1 AND turf_payroll_at IS NULL', [win.gang_id]);
    }
    if (oldHolder) {
      const oldHeldNow = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [oldHolder])).rows[0]?.n || 0);
      if (oldHeldNow < TURF_PAYROLL.MIN_DISTRICTS) {
        await client.query('UPDATE gangs SET turf_payroll_at = NULL WHERE id=$1', [oldHolder]);
      }
      await recordInfrastructureWarPoints(client, win.gang_id, oldHolder, 8);
    }
  } else if (win) {
    await client.query('UPDATE districts SET garrison=$2, contest_until=NULL WHERE id=$1', [districtId, heldGarrison]);
  } else {
    await client.query('UPDATE districts SET contest_until=NULL WHERE id=$1', [districtId]);
  }
  await client.query('DELETE FROM turf_contest_contributions WHERE district_id=$1', [districtId]);
  await client.query('DELETE FROM turf_contest_momentum WHERE district_id=$1', [districtId]);
  await client.query('DELETE FROM district_bids WHERE district_id=$1', [districtId]);
  const winner = win ? live.get(win.gang_id) : null;
  for (const r of results) {
    if (r.dissolved) continue;
    const members = (await client.query('SELECT character_id FROM gang_members WHERE gang_id=$1', [r.gangId])).rows;
    for (const m of members) {
      await notify(client, m.character_id, 'contest_resolved',
        { district: districtId, won: r.won, staked: r.staked, back: r.back, winner: winner?.name || null });
    }
  }
  const emit = changed ? { type: 'seize', district: districtId, gang: winner?.name, contested: true }
    : win ? { type: 'held', district: districtId, gang: winner?.name } : null;
  return { district: districtId, bids: bids.length, winner: win?.gang_id || null, amount: winAmt, changed, emit };
}

export async function resolveContest(pool: DbPool, districtId: DomainValue) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await settleContest(client, districtId);
    if (!out) { await client.query('ROLLBACK'); return null; }
    await client.query('COMMIT');
    if (out.emit) bus.emit('streets', out.emit);
    return out;
  } catch (e: DomainValue) {
    try { await client.query('ROLLBACK'); } catch { /* already gone */ }
    throw e;
  } finally { client.release(); }
}

export async function sweepContests(pool: DbPool) {
  const due = (await pool.query('SELECT id FROM districts WHERE contest_until IS NOT NULL AND contest_until <= $1', [now()])).rows;
  let resolved = 0, seized = 0;
  for (const r of due) {
    try {
      const res = await resolveContest(pool, r.id);
      if (res) { resolved++; if (res.changed) seized++; }
    } catch (e: DomainValue) { console.error('contest sweep', r.id, e.message); }
  }
  return { resolved, seized };
}

// ═══════════════════ FAMILY WAR BONDS (Wave 9) ═══════════════════

function mapWarBondRow(r: DomainValue) {
  const principal = Math.floor(Number(r.principal || 0));
  const repayCap = Math.floor(Number(r.repay_cap || 0));
  const repaid = Math.floor(Number(r.repaid || 0));
  return {
    id: r.id,
    gangId: r.gang_id,
    gangName: r.gang_name || null,
    gangTag: r.gang_tag || null,
    principal,
    repayCap,
    repaid,
    bondRemaining: Math.max(0, repayCap - repaid),
    yieldBps: principal > 0 ? Math.round((repayCap - principal) * 10000 / principal) : 0,
    revShareBps: Number(r.rev_share_bps || 0),
    status: r.status,
    holderCharacter: r.holder_character || null,
    holderName: r.holder_name || null,
  };
}

export async function warBondsBoard(pool: Queryable, gangId: DomainValue = null, accountId: DomainValue = null) {
  const resolvedGangId = gangId || (accountId
    ? (await pool.query(
        'SELECT gm.gang_id FROM gang_members gm JOIN characters c ON c.id = gm.character_id AND c.alive WHERE c.account_id=$1 LIMIT 1',
        [accountId],
      )).rows[0]?.gang_id || null
    : null);
  const ownRows = resolvedGangId
    ? (await pool.query(
        `SELECT b.*, g.name AS gang_name, g.tag AS gang_tag, hc.name AS holder_name
           FROM gang_war_bonds b
           JOIN gangs g ON g.id = b.gang_id
           LEFT JOIN characters hc ON hc.account_id = b.holder_account AND hc.alive
          WHERE b.gang_id = $1
          ORDER BY CASE b.status WHEN 'active' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, b.id DESC
          LIMIT 30`,
        [resolvedGangId],
      )).rows
    : [];
  const openRows = (await pool.query(
    `SELECT b.*, g.name AS gang_name, g.tag AS gang_tag, hc.name AS holder_name
       FROM gang_war_bonds b
       JOIN gangs g ON g.id = b.gang_id
       LEFT JOIN characters hc ON hc.account_id = b.holder_account AND hc.alive
      WHERE b.status IN ('open', 'active')
      ORDER BY CASE b.status WHEN 'open' THEN 0 ELSE 1 END, b.principal DESC, b.id DESC
      LIMIT 50`,
  )).rows;
  return {
    bonds: ownRows.map(mapWarBondRow),
    open: openRows.map(mapWarBondRow),
  };
}

const WAR_BOND_MATURITY_MS = 7 * 24 * 3600 * 1000;

function warBondMaturityCapOf(bond: DomainValue, nowMs = Date.now()) {
  const prevRepaid = Math.floor(Number(bond.repaid || 0));
  const principalAmt = Math.floor(Number(bond.principal || 0));
  const fullCap = Math.floor(Number(bond.repay_cap || 0));
  const totalYield = Math.max(0, fullCap - principalAmt);
  const fundedMs = bond.funded_at ? new Date(bond.funded_at).getTime() : nowMs;
  const elapsedMs = Math.max(0, nowMs - (Number.isFinite(fundedMs) ? fundedMs : nowMs));
  const accruedYield = Math.floor(totalYield * Math.min(1, elapsedMs / WAR_BOND_MATURITY_MS));
  const earlyPayoffCap = Math.min(fullCap, Math.max(prevRepaid, principalAmt + accruedYield));
  const remaining = Math.max(0, earlyPayoffCap - prevRepaid);
  return { prevRepaid, principalAmt, fullCap, accruedYield, earlyPayoffCap, remaining };
}

export async function issueWarBond(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss issues family war bonds.');
  assertGangCommandActor(ch, 'issue family war bonds');
  const rawPrincipal = body?.principal !== undefined ? body.principal : body?.amount;
  const principal = parseStrictInt(rawPrincipal, 'amount', `War bond principal must be a whole dollar figure (${usd(25_000)} to ${usd(25_000_000)}).`);
  if (principal < 25_000 || principal > 25_000_000) {
    throw new GameError('amount', `War bond principal must run ${usd(25_000)} to ${usd(25_000_000)}.`);
  }
  const yieldBps = body?.yieldBps === undefined || body?.yieldBps === null
    ? 2000
    : parseStrictInt(body.yieldBps, 'yield', 'War bond yield must be a whole integer between 1000 and 3500 bps (10%–35%).');
  if (yieldBps < 1000 || yieldBps > 3500) {
    throw new GameError('yield', 'War bond yield must be between 1000 and 3500 bps (10%–35%).');
  }
  const rawRevShare = body?.revShareBps !== undefined ? body.revShareBps : body?.rev_share_bps;
  const revShareBps = rawRevShare === undefined || rawRevShare === null
    ? 1500
    : parseStrictInt(rawRevShare, 'rev_share', 'Revenue-share coupon must be a whole integer between 1000 and 3000 bps (10%–30%).');
  if (revShareBps < 1000 || revShareBps > 3000) {
    throw new GameError('rev_share', 'Revenue-share coupon must be between 1000 and 3000 bps (10%–30%).');
  }
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not issue family war bonds.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss issues family war bonds.');
  const liveCount = Number((await client.query(
    "SELECT COUNT(*) n FROM gang_war_bonds WHERE gang_id=$1 AND status IN ('open', 'active')",
    [h.owned.gangId],
  )).rows[0]?.n || 0);
  if (liveCount >= 5) {
    throw new GameError('max_bonds', 'A family can carry at most 5 open or active war bonds at once.');
  }
  const repayCap = Math.floor(principal * (10000 + yieldBps) / 10000);
  const id = uid();
  await client.query(
    `INSERT INTO gang_war_bonds (id, gang_id, principal, repay_cap, repaid, rev_share_bps, status)
     VALUES ($1, $2, $3, $4, 0, $5, 'open')`,
    [id, h.owned.gangId, principal, repayCap, revShareBps],
  );
  bus.emit(`gang:${h.owned.gangId}`, { type: 'war_bond_issued', id, principal, repayCap, revShareBps });
  return {
    ok: true,
    op: 'war_bond_issue',
    bondId: id,
    gangId: h.owned.gangId,
    gangName: g.name,
    principal,
    yieldBps,
    repayCap,
    revShareBps,
    status: 'open',
  };
}

export async function buyWarBond(ch: CharacterRecord, bondId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertGangCommandActor(ch, 'subscribe to war bonds');
  if (ch.indicted_at) {
    throw new GameError('indicted', 'Your accounts are frozen under federal indictment — settle the case first.');
  }
  const targetId = String(typeof bondId === 'object' && bondId !== null ? (bondId.bondId ?? bondId.id ?? '') : (bondId ?? '')).trim();
  if (!targetId) throw new GameError('no_bond', 'Select a war bond to fund.');
  const pre = (await client.query('SELECT gang_id FROM gang_war_bonds WHERE id=$1', [targetId])).rows[0];
  if (!pre) throw new GameError('gone', 'That war bond is no longer open.');
  if (h.owned?.gangId && h.owned.gangId === pre.gang_id) {
    throw new GameError('own_family', 'Members cannot subscribe to their own family war bonds.');
  }
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [pre.gang_id])).rows[0];
  if (!g) throw new GameError('no_gang', 'Issuing family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not issue war bonds.');
  const bond = (await client.query('SELECT * FROM gang_war_bonds WHERE id=$1 FOR UPDATE', [targetId])).rows[0];
  if (!bond || bond.status !== 'open' || bond.gang_id !== g.id) throw new GameError('gone', 'That war bond is no longer open.');
  if (h.owned?.gangId && h.owned.gangId === bond.gang_id) {
    throw new GameError('own_family', 'Members cannot subscribe to their own family war bonds.');
  }
  const principal = Math.floor(Number(bond.principal));
  if (Number(ch.cash) < principal) {
    throw new GameError('cash', `Subscribing to that war bond requires ${usd(principal)} in pocket.`);
  }
  ch.cash = Number(ch.cash) - principal;
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [bond.gang_id, principal]);
  await client.query(
    "UPDATE gang_war_bonds SET status='active', holder_character=$2, holder_account=$3, funded_at=now() WHERE id=$1",
    [bond.id, ch.id, ch.account_id],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -principal, reason: 'bond:buy', counterparty: bond.gang_id });
  if (h.owned?.gang && h.owned.gangId === bond.gang_id) {
    h.owned.gang.treasury = Number(g.treasury) + principal;
  }
  bus.emit(`gang:${bond.gang_id}`, { type: 'war_bond_funded', id: bond.id, by: ch.name, principal });
  return {
    ok: true,
    op: 'war_bond_buy',
    bondId: bond.id,
    gangId: bond.gang_id,
    gangName: g.name,
    principal,
    repayCap: Number(bond.repay_cap),
    revShareBps: Number(bond.rev_share_bps),
    status: 'active',
  };
}

export async function repayWarBond(
  ch: CharacterRecord,
  bondId: DomainValue,
  rawAmount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  lockedHolder: CharacterRecord | null = null,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss repays family war bonds.');
  assertGangCommandActor(ch, 'repay family war bonds');
  const targetId = String(typeof bondId === 'object' && bondId !== null ? (bondId.bondId ?? bondId.id ?? '') : (bondId ?? '')).trim();
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not manage war bonds.');
  const callerRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (callerRole !== 'boss' && callerRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss repays family war bonds.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const bond = (await client.query('SELECT * FROM gang_war_bonds WHERE id=$1 FOR UPDATE', [targetId])).rows[0];
  if (!bond || bond.gang_id !== h.owned.gangId) throw new GameError('no_bond', 'No such war bond on your family books.');
  if (bond.status !== 'active') throw new GameError('not_active', 'Only an active funded war bond can be repaid.');
  const { prevRepaid, principalAmt, fullCap, accruedYield, earlyPayoffCap, remaining } = warBondMaturityCapOf(bond);
  if (remaining <= 0) {
    await client.query("UPDATE gang_war_bonds SET status='repaid', repay_cap=$2, settled_at=now() WHERE id=$1", [bond.id, prevRepaid]);
    return { ok: true, op: 'war_bond_repay', bondId: bond.id, paid: 0, earlyPayoffCap, accruedYield, bondRemaining: 0, status: 'repaid' };
  }
  const isOptsObj = typeof rawAmount === 'object' && rawAmount !== null && !Array.isArray(rawAmount);
  const parsed = isOptsObj ? rawAmount.amount : rawAmount;
  const want = (parsed === undefined || parsed === null || parsed === '' || parsed === 'all')
    ? remaining
    : parseStrictInt(parsed, 'amount', 'Enter a positive whole dollar repayment amount.');
  if (want <= 0) throw new GameError('amount', 'Enter a positive repayment amount.');
  const payAmt = Math.min(remaining, want);
  if (Number(g.treasury) < payAmt) {
    throw new GameError('treasury', `Family treasury holds ${usd(Math.floor(Number(g.treasury)))} — short of ${usd(payAmt)}.`);
  }
  const holderChar = bond.holder_character
    ? (lockedHolder && lockedHolder.id === bond.holder_character
      ? lockedHolder
      : (await client.query('SELECT id, name FROM characters WHERE id=$1 AND alive', [bond.holder_character])).rows[0])
    : (lockedHolder && lockedHolder.account_id === bond.holder_account
      ? lockedHolder
      : (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [bond.holder_account])).rows[0]);
  if (!holderChar) throw new GameError('no_holder', 'Bondholder character is no longer alive on the street.');
  if (holderChar.id === ch.id) {
    throw new GameError('own_family', 'Members cannot redeem their own family war bonds.');
  }
  if (!lockedHolder || lockedHolder.id !== holderChar.id) {
    throw new GameError('contention', 'Bondholder changed — retry repayment.');
  }
  const holderMember = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [holderChar.id])).rows[0];
  if (holderMember?.gang_id === bond.gang_id) {
    throw new GameError('own_family', 'Cannot repay a family war bond to a current member of the issuing family.');
  }
  const vig = Math.ceil(payAmt * 0.05);
  const net = payAmt - vig;
  const nextRepaid = prevRepaid + payAmt;
  const yieldPaid = Math.max(0, nextRepaid - Math.max(prevRepaid, principalAmt));
  await client.query(
    'UPDATE gangs SET treasury = treasury - $2, season_tribute = GREATEST(0, season_tribute - $3), lifetime_tribute = GREATEST(0, lifetime_tribute - $3) WHERE id=$1',
    [h.owned.gangId, payAmt, yieldPaid],
  );
  if (lockedHolder && lockedHolder.id === holderChar.id) {
    lockedHolder.cash = Number(lockedHolder.cash) + net;
  } else {
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [holderChar.id, net]);
  }
  if (vig > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [vig]);
  }
  const nextStatus = nextRepaid >= earlyPayoffCap ? 'repaid' : 'active';
  const nextCap = nextStatus === 'repaid' ? nextRepaid : fullCap;
  await client.query(
    "UPDATE gang_war_bonds SET repaid=$2, repay_cap=$5, status=$3, holder_character=$4, settled_at=CASE WHEN $3='repaid' THEN now() ELSE settled_at END WHERE id=$1",
    [bond.id, nextRepaid, nextStatus, holderChar.id, nextCap],
  );
  await h.ledger(client, { characterId: holderChar.id, currency: 'cash', amount: net, reason: 'bond:redeem', counterparty: h.owned.gangId });
  if (vig > 0) {
    await h.ledger(client, { characterId: null, currency: 'cash', amount: vig, reason: 'bond:redeem', counterparty: h.owned.gangId });
  }
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - payAmt;
  if (holderChar.id !== ch.id) {
    await notify(client, holderChar.id, 'war_bond_paid', { gang: g.name, paid: net, gross: payAmt, vig, status: nextStatus });
  }
  return {
    ok: true,
    op: 'war_bond_repay',
    bondId: bond.id,
    paid: payAmt,
    netPaid: net,
    vig,
    repaid: nextRepaid,
    repayCap: nextCap,
    earlyPayoffCap,
    accruedYield,
    bondRemaining: Math.max(0, nextCap - nextRepaid),
    status: nextStatus,
  };
}

export async function serviceGangWarBonds(
  client: PoolClientLike,
  gangId: DomainValue,
  grossInflow: number,
  ledgerFn: ActionContext['ledger'] = ledger,
  inMemoryActor: CharacterRecord | null = null,
  prelockedCharIds: ReadonlySet<string> | null = null,
): Promise<number> {
  if (!gangId || !(grossInflow > 0)) return 0;
  const g = (await client.query('SELECT id, name, treasury FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g || Number(g.treasury) <= 0) return 0;
  const bonds = (await client.query(
    "SELECT * FROM gang_war_bonds WHERE gang_id=$1 AND status='active' ORDER BY id ASC FOR UPDATE",
    [gangId],
  )).rows;
  if (!bonds.length) return 0;
  const holderIdsToLock = new Set<string>();
  const resolvedHolderByBond = new Map<string, string>();
  for (const b of bonds) {
    const hRow = b.holder_character
      ? (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [b.holder_character])).rows[0]
      : (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [b.holder_account])).rows[0];
    if (hRow?.id) {
      const hid = String(hRow.id);
      resolvedHolderByBond.set(String(b.id), hid);
      if (!inMemoryActor || hid !== String(inMemoryActor.id)) {
        holderIdsToLock.add(hid);
      }
    }
  }
  const skippedLockedHolders = new Set<string>();
  if (prelockedCharIds) {
    for (const hid of holderIdsToLock) {
      if (!prelockedCharIds.has(hid)) {
        throw new GameError('contention', 'Bondholder changed — retry.');
      }
    }
  } else {
    // Non-blocking lock prevents gangs -> characters AB-BA deadlock (R2-H4-010) if a legacy caller
    // omitted prelockedCharIds: concurrently locked holders are skipped cleanly (not voided).
    for (const hid of [...holderIdsToLock].sort()) {
      const locked = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE SKIP LOCKED', [hid])).rows[0];
      if (!locked) skippedLockedHolders.add(hid);
    }
  }
  let availTreasury = Math.max(0, Math.floor(Number(g.treasury)));
  let totalDiverted = 0;
  let totalYieldPaid = 0;
  let totalVig = 0;
  const nowMs = Date.now();
  for (const b of bonds) {
    if (availTreasury <= 0) break;
    const { prevRepaid, principalAmt, fullCap, earlyPayoffCap, remaining: rem } = warBondMaturityCapOf(b, nowMs);
    if (rem <= 0) {
      await client.query("UPDATE gang_war_bonds SET status='repaid', repay_cap=$2, settled_at=now() WHERE id=$1", [b.id, prevRepaid]);
      continue;
    }
    const share = Math.floor(grossInflow * Number(b.rev_share_bps || 0) / 10000);
    const coupon = Math.min(share, rem, availTreasury);
    if (coupon <= 0) continue;
    const holderId = resolvedHolderByBond.get(String(b.id));
    if (!holderId) {
      await client.query("UPDATE gang_war_bonds SET status='voided' WHERE id=$1", [b.id]);
      continue;
    }
    if (skippedLockedHolders.has(holderId)) continue;
    const holderMember = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [holderId])).rows[0];
    if (holderMember?.gang_id === gangId) continue;
    const vig = Math.ceil(coupon * 0.05);
    const net = coupon - vig;
    if (inMemoryActor && holderId === String(inMemoryActor.id)) {
      if (net > 0) inMemoryActor.cash = Number(inMemoryActor.cash) + net;
    } else if (net > 0) {
      const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [holderId, net]);
      if (!paid.rowCount) {
        await client.query("UPDATE gang_war_bonds SET status='voided' WHERE id=$1", [b.id]);
        continue;
      }
    } else {
      const aliveHolder = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [holderId])).rows[0];
      if (!aliveHolder) {
        await client.query("UPDATE gang_war_bonds SET status='voided' WHERE id=$1", [b.id]);
        continue;
      }
    }
    availTreasury -= coupon;
    totalDiverted += coupon;
    totalVig += vig;
    const nextRepaid = prevRepaid + coupon;
    const yieldPaid = Math.max(0, nextRepaid - Math.max(prevRepaid, principalAmt));
    totalYieldPaid += yieldPaid;
    const nextStatus = nextRepaid >= earlyPayoffCap ? 'repaid' : 'active';
    const nextCap = nextStatus === 'repaid' ? nextRepaid : fullCap;
    await client.query(
      "UPDATE gang_war_bonds SET repaid=$2, repay_cap=$5, status=$3, holder_character=$4, settled_at=CASE WHEN $3='repaid' THEN now() ELSE settled_at END WHERE id=$1",
      [b.id, nextRepaid, nextStatus, holderId, nextCap],
    );
    if (net > 0) {
      await ledgerFn(client, { characterId: holderId, currency: 'cash', amount: net, reason: 'bond:redeem', counterparty: gangId });
    }
    if (vig > 0) {
      await ledgerFn(client, { characterId: null, currency: 'cash', amount: vig, reason: 'bond:redeem', counterparty: gangId });
    }
  }
  if (totalDiverted > 0) {
    await client.query(
      'UPDATE gangs SET treasury = treasury - $2, season_tribute = GREATEST(0, season_tribute - $3), lifetime_tribute = GREATEST(0, lifetime_tribute - $3) WHERE id=$1',
      [gangId, totalDiverted, totalYieldPaid],
    );
  }
  if (totalVig > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [totalVig]);
  }
  return totalDiverted;
}

export { gangMaterialLockerBoard };

// ── FAMILY MATERIAL LOCKER & WAR FOUNDRY ──
export async function donateGangMaterial(
  ch: CharacterRecord,
  body: { templateId?: unknown; qty?: unknown },
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  assertGangCommandActor(ch, 'donate materials to the family locker');
  const templateId = String(body?.templateId || '').trim();
  if (!Object.hasOwn(GANG_LOCKER_MATERIALS, templateId)) {
    throw new GameError('bad_material', `Choose a valid locker material: ${Object.keys(GANG_LOCKER_MATERIALS).join(', ')}.`);
  }
  const qty = parseStrictInt(body?.qty, 'qty', 'Donate a whole number of units between 1 and 200 at a time.');
  if (qty < 1 || qty > 200) {
    throw new GameError('qty', 'Donate between 1 and 200 units at a time.');
  }
  const gangId = String(h.owned.gangId);
  const g = (await client.query('SELECT id, name FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  const role = await liveGangRole(client, gangId, ch.id);
  if (!role) throw new GameError('no_gang', "You're not in a family.");
  const owner = { scope: 'account' as const, id: String(ch.account_id) };
  if (isSteelMaterialTemplate(templateId)) {
    await consumeSteelMaterial(client, owner, templateId, qty);
  } else {
    await consumeMaterial(client, owner, templateId, qty);
  }
  const storedTemplate = templateId === 'material:salvaged_steel' ? 'mat:scrap_steel' : templateId;
  await client.query(
    `INSERT INTO gang_material_locker (gang_id, template_id, qty, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (gang_id, template_id)
     DO UPDATE SET qty = gang_material_locker.qty + EXCLUDED.qty, updated_at=now()`,
    [gangId, storedTemplate, qty],
  );
  await client.query(
    `INSERT INTO gang_material_donations (gang_id, account_id, total_units, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (gang_id, account_id)
     DO UPDATE SET total_units = gang_material_donations.total_units + EXCLUDED.total_units, updated_at=now()`,
    [gangId, String(ch.account_id), qty],
  );
  const locker = await gangMaterialLockerBoard(client, gangId);
  await h.track(client, ch.account_id, 'gang_locker_donate', { gangId, templateId: storedTemplate, qty });
  return {
    ok: true,
    op: 'gang_locker_donate',
    gangId,
    gangName: String(g.name),
    templateId: storedTemplate,
    materialName: GANG_LOCKER_MATERIALS[storedTemplate] || storedTemplate,
    qty,
    locker,
  };
}

export async function forgeGangAmmo(
  ch: CharacterRecord,
  body: { steelQty?: unknown; qty?: unknown },
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss runs the family war foundry.');
  assertGangCommandActor(ch, 'run the family war foundry');
  const rawSteelQty = body?.steelQty !== undefined ? body.steelQty : body?.qty;
  const steelQty = parseStrictInt(rawSteelQty, 'qty', 'Forge a whole number of steel units between 1 and 50 at a time.');
  if (steelQty < 1 || steelQty > 50) {
    throw new GameError('qty', 'Forge between 1 and 50 steel units at a time.');
  }
  const gangId = String(h.owned.gangId);
  const g = (await client.query('SELECT id, name, ammo_bank, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not operate player war foundries.');
  const role = await liveGangRole(client, gangId, ch.id);
  if (role !== 'boss' && role !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss runs the family war foundry.');
  }
  await consumeGangLockerMaterial(client, gangId, 'mat:scrap_steel', steelQty);
  const masterForger = hasMasteryUnlock(h.owned, 'craft', 40);
  const perSteel = masterForger ? Math.round(GANG_FOUNDRY_AMMO_PER_STEEL * 1.25) : GANG_FOUNDRY_AMMO_PER_STEEL;
  const rounds = steelQty * perSteel;
  const nextBank = Math.floor(Number(g.ammo_bank || 0)) + rounds;
  await client.query('UPDATE gangs SET ammo_bank=$2 WHERE id=$1', [gangId, nextBank]);
  await h.ledger(client, { currency: 'ammo', amount: rounds, reason: 'family:foundry', counterparty: gangId });
  await bumpMastery(client, h, ch, 'craft', 'forge_ammo');
  await bumpMastery(client, h, ch, 'syndicate', 'war_op');
  if (h.owned.gang) h.owned.gang.ammo_bank = nextBank;
  const locker = await gangMaterialLockerBoard(client, gangId);
  await h.track(client, ch.account_id, 'gang_foundry_ammo', { gangId, steelQty, rounds, masterForger });
  return {
    ok: true,
    op: 'gang_foundry_ammo',
    gangId,
    gangName: String(g.name),
    steelConsumed: steelQty,
    roundsForged: rounds,
    ...(masterForger ? { masterForger: true, perSteel } : {}),
    ammoBank: nextBank,
    locker,
  };
}

// ═══════════════════ JUMPS (§7.6) ═══════════════════
