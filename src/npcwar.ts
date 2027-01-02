import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE BLOOD WAR — NPC families as a PvE antagonist (omerta-npc-families-defend-design.md).
import { GameError, bus, effectiveStat, gainRespect, notify } from './game.ts';
import { FAMILY_WAR, M3, familyWarRankOf, familyWarWinRankOf, levelOf, jailed, hospitalized, safeHoused, witproActive, penSafe, inHole, usd , coolLeft, coolWait } from './rules.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { assertNoPendingTruceOffer } from './social/shared.ts';

const BLOOD_WAR_WINNER_RESPECT = 250;
const BLOOD_WAR_PARTICIPANT_RESPECT = 100;

const cooling = (ch: CharacterRecord) => coolLeft(ch.family_raid_at);
const pactBetween = async (client: PoolClientLike, a: DomainValue, b: DomainValue) => {
  if (!a || !b) return false;
  const [x, y] = [a, b].sort();
  const r = (await client.query("SELECT accepted, until FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 AND kind='pact'", [x, y])).rows[0];
  return !!(r && r.accepted && r.until && new Date(r.until) > new Date());
};
const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';

function regenPool(row: DomainValue, now = new Date()) {
  if (row.war_pool_at == null) return FAMILY_WAR.POOL_MAX;
  const hrs = Math.max(0, (now.getTime() - new Date(row.war_pool_at).getTime()) / 3600000);
  return Math.min(FAMILY_WAR.POOL_MAX, Number(row.war_pool) + FAMILY_WAR.POOL_REGEN_HR * hrs);
}

const defenseOf = (pool: DomainValue) => Math.round(FAMILY_WAR.DEF_MAX * Math.min(1, pool / FAMILY_WAR.POOL_MAX));
const raiderPower = (ch: CharacterRecord, owned: Record<string, unknown> = {}) =>
  effectiveStat(ch, 'muscle', owned) + effectiveStat(ch, 'cunning', owned) * 0.5; // the standover/shakedown contest shape

export async function warBoard(db: Queryable, ch: DomainValue = null) {
  const rows = (await db.query(
    'SELECT id, name, tag, war_pool, war_pool_at, held_by_gang, tribute_at FROM gangs WHERE npc_flag ORDER BY name')).rows;
  const counts: DomainRow = {};
  for (const m of (await db.query('SELECT gang_id, COUNT(*) n FROM gang_members GROUP BY gang_id')).rows) counts[m.gang_id] = Number(m.n);
  const holderIds = [...new Set(rows.map((r: DomainValue) => r.held_by_gang).filter(Boolean))];
  const holders: DomainRow = {};
  if (holderIds.length) for (const hg of (await db.query('SELECT id, name, tag FROM gangs')).rows) if (holderIds.includes(hg.id)) holders[hg.id] = hg;
  const now = new Date();
  const myGang = ch ? (await db.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0]?.gang_id : null;
  const lvl = ch ? levelOf(Number(ch.respect)) : 0;
  const wars: DomainRow = {};
  if (myGang) for (const w of (await db.query(
    'SELECT npc_gang, score, ends_at FROM npc_wars WHERE attacker_gang=$1 AND NOT resolved AND ends_at > now()', [myGang])).rows)
    wars[w.npc_gang] = w;
  const nameOf: DomainRow = {}; for (const r of rows) nameOf[r.id] = { name: r.name, tag: r.tag };
  const myPact: DomainRow = {}, allies: DomainRow = {};
  for (const rel of (await db.query("SELECT gang_a, gang_b, proposed_by, accepted, until FROM gang_relations WHERE kind='pact'")).rows) {
    const isActive = rel.accepted && rel.until && new Date(rel.until) > now;
    if (nameOf[rel.gang_a] && nameOf[rel.gang_b]) { // both NPC → an alliance (each way)
      if (isActive) { (allies[rel.gang_a] ||= []).push(nameOf[rel.gang_b].name); (allies[rel.gang_b] ||= []).push(nameOf[rel.gang_a].name); }
    } else if (myGang && (rel.gang_a === myGang || rel.gang_b === myGang)) {
      const npcSide = rel.gang_a === myGang ? rel.gang_b : rel.gang_a;
      if (nameOf[npcSide]) myPact[npcSide] = { active: isActive, pending: !rel.accepted, mine: rel.proposed_by === myGang };
    }
  }
  const board = rows.filter((r: DomainValue) => r.id !== myGang).map((r: DomainValue) => {
    const p = regenPool(r, now);
    const holder = r.held_by_gang && holders[r.held_by_gang];
    const mine = !!(myGang && r.held_by_gang === myGang);
    const w = wars[r.id];
    return { id: r.id, name: r.name, tag: r.tag, members: counts[r.id] || 0,
      strengthPct: Math.round((p / FAMILY_WAR.POOL_MAX) * 100), defense: defenseOf(p),
      loot: Math.min(Math.floor(p * FAMILY_WAR.RAID_BPS / 10000), FAMILY_WAR.RAID_MAX, Math.floor(p)),
      canRaid: !!ch && lvl >= FAMILY_WAR.RAID_MIN_LVL && !mine && !myPact[r.id]?.active,
      heldBy: holder ? { name: holder.name, tag: holder.tag, mine } : null,
      tributePending: mine ? familyTribute(r.tribute_at, now.getTime()) : null,
      pact: myPact[r.id] || null, allies: allies[r.id] || [],
      atWar: w ? { score: Number(w.score), winScore: FAMILY_WAR.WAR.WIN_SCORE,
        endsSeconds: Math.max(0, Math.ceil((new Date(w.ends_at).getTime() - Date.now()) / 1000)) } : null };
  });
  let you: DomainValue = null;
  if (ch) {
    const acct = (await db.query('SELECT family_war, family_wars_won FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
    const dmg = Number(acct.family_war || 0), wins = Number(acct.family_wars_won || 0);
    let held = 0, pending = 0;
    if (myGang) for (const r of rows) if (r.held_by_gang === myGang) { held++; pending += familyTribute(r.tribute_at, now.getTime()); }
    let underFire: DomainValue[] = [];
    if (myGang) {
      underFire = (await db.query('SELECT npc_gang, ends_at FROM npc_aggression WHERE target_gang=$1 AND ends_at > now()', [myGang])).rows
        .map((a: DomainValue) => ({ id: a.npc_gang, name: nameOf[a.npc_gang]?.name, tag: nameOf[a.npc_gang]?.tag,
          endsSeconds: Math.max(0, Math.ceil((new Date(a.ends_at).getTime() - Date.now()) / 1000)),
          allies: allies[a.npc_gang] || [] }));
    }
    you = { war: dmg, rank: familyWarRankOf(dmg).name, minLvl: FAMILY_WAR.RAID_MIN_LVL, underFire,
      raidCdSeconds: cooling(ch) ? Math.ceil((new Date(ch.family_raid_at).getTime() - Date.now()) / 1000) : 0,
      vassals: held, tributePending: pending, tributePerHr: familyTributePerHr(),
      warsWon: wins, warChief: familyWarWinRankOf(wins).name, activeWars: Object.keys(wars).length,
      warCost: FAMILY_WAR.WAR.COST, warWinScore: FAMILY_WAR.WAR.WIN_SCORE, warMaxPerFamily: FAMILY_WAR.WAR.MAX_PER_FAMILY };
  }
  return { families: board, you };
}

export function createNpcRaidLockHooks(accountId: string, npcGangId: string) {
  const prelockedAccounts = new Set<string>();
  return {
    prelockedAccounts,
    beforeCharacterLock: async (client: PoolClientLike) => {
      prelockedAccounts.clear();
      const me = (await client.query(
        'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [accountId],
      )).rows[0];
      if (!me?.id) return null;
      const myCharId = String(me.id);
      const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [myCharId])).rows[0];
      const charIds = new Set<string>([myCharId]);
      const acctIds = new Set<string>([String(accountId)]);
      if (gm?.gang_id) {
        const war = (await client.query(
          'SELECT declared_by FROM npc_wars WHERE attacker_gang=$1 AND npc_gang=$2 AND NOT resolved AND ends_at > now()',
          [gm.gang_id, npcGangId],
        )).rows[0];
        if (war?.declared_by) {
          const dec = (await client.query('SELECT id, account_id, alive FROM characters WHERE id=$1', [war.declared_by])).rows[0];
          if (dec?.account_id) {
            acctIds.add(String(dec.account_id));
            if (dec.alive) charIds.add(String(dec.id));
          }
          const gangMembers = (await client.query(
            'SELECT c.id, c.account_id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1',
            [gm.gang_id],
          )).rows;
          for (const gmRow of gangMembers) {
            charIds.add(String(gmRow.id));
            acctIds.add(String(gmRow.account_id));
          }
        }
      }
      for (const cid of [...charIds].sort()) {
        await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      }
      for (const aid of [...acctIds].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
        prelockedAccounts.add(aid);
      }
      return prelockedAccounts;
    },
  };
}

export async function raidFamily(
  ch: CharacterRecord,
  gangId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedAccountIds: ReadonlySet<string> | null = null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No moves from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to run an op — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't run an op from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running ops under marshal cover.");
  if (levelOf(Number(ch.respect)) < FAMILY_WAR.RAID_MIN_LVL) throw new GameError('level', `A blood-war raid takes level ${FAMILY_WAR.RAID_MIN_LVL}.`);
  const raidCool = cooling(ch);
  if (raidCool) throw new GameError('cooldown', `Your crew needs ${coolWait(raidCool)} to regroup before the next hit.`, { cooldownSeconds: raidCool });
  if (Number(ch.energy) < FAMILY_WAR.RAID_ENERGY) throw new GameError('energy', `A raid takes ${FAMILY_WAR.RAID_ENERGY} energy.`);
  if (Number(ch.ammo) < FAMILY_WAR.RAID_AMMO) throw new GameError('ammo', `Bring at least ${FAMILY_WAR.RAID_AMMO} rounds.`);

  const preGang = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0]?.gang_id || null;
  if (preGang && preGang === gangId) throw new GameError('own_family', "That's your own family.");
  let g: DomainValue = null;
  let myGang: DomainValue = null;
  if (preGang) {
    for (const id of [String(preGang), String(gangId)].sort()) {
      if (id === String(gangId)) {
        g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
      } else {
        const mine = (await client.query(
          'SELECT g.id, g.npc_flag FROM gangs g JOIN gang_members m ON m.gang_id = g.id WHERE g.id=$1 AND m.character_id=$2 FOR SHARE OF g',
          [preGang, ch.id],
        )).rows[0];
        myGang = (mine && !mine.npc_flag) ? mine.id : null;
      }
    }
  } else {
    g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  }
  if (!g || !g.npc_flag) throw new GameError('bad_target', 'No outfit by that name to hit.');
  if (myGang && myGang === gangId) throw new GameError('own_family', "That's your own family.");
  if (myGang && g.held_by_gang === myGang) throw new GameError('own_vassal', "You already hold that outfit — you don't raid your own vassal.");
  if (myGang && await pactBetween(client, myGang, gangId)) throw new GameError('pact', "You've a sworn peace with them — break the pact first (and wear the mark).");

  const now = new Date();
  const poolNow = regenPool(g, now);
  ch.energy = Number(ch.energy) - FAMILY_WAR.RAID_ENERGY;
  ch.ammo = Number(ch.ammo) - FAMILY_WAR.RAID_AMMO;
  ch.heat = Math.min(100, Number(ch.heat || 0) + FAMILY_WAR.RAID_HEAT);
  ch.family_raid_at = new Date(now.getTime() + FAMILY_WAR.RAID_CD_MS);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -FAMILY_WAR.RAID_AMMO, reason: 'family:raid' });

  const def = defenseOf(poolNow);
  const p = process.env.FAMILY_RAID_P != null ? Number(process.env.FAMILY_RAID_P)
    : Math.min(FAMILY_WAR.MAX_P, Math.max(FAMILY_WAR.MIN_P, FAMILY_WAR.BASE_P + (raiderPower(ch, h.owned) - def) / FAMILY_WAR.DEF_SCALE));
  const roll = Math.random();
  await h.rngLog(client, ch.id, `family:${gangId}`, roll, roll < p ? 'raid' : 'repelled');

  if (roll >= p) {
    ch.hosp_until = new Date(now.getTime() + FAMILY_WAR.FAIL_HOSP_MS);
    await client.query('UPDATE gangs SET war_pool=$2, war_pool_at=$3 WHERE id=$1', [gangId, poolNow, now]);
    await h.track(client, ch.account_id, 'family_raid', { gang: gangId, success: false });
    return { ok: true, success: false, family: g.name, hospSeconds: Math.round(FAMILY_WAR.FAIL_HOSP_MS / 1000) };
  }

  const loot = Math.min(Math.floor(poolNow * FAMILY_WAR.RAID_BPS / 10000), FAMILY_WAR.RAID_MAX, Math.floor(poolNow));
  const poolAfter = poolNow - loot;
  await client.query('UPDATE gangs SET war_pool=$2, war_pool_at=$3 WHERE id=$1', [gangId, poolAfter, now]);
  if (loot > 0) {
    ch.cash = Number(ch.cash) + loot;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: loot, reason: 'family:raid', counterparty: gangId });
    await client.query('UPDATE account_persistent SET family_war = family_war + $2 WHERE account_id=$1', [ch.account_id, loot]);
  }

  let warWon = false, warRow: DomainValue = null;
  if (myGang) {
    warRow = (await client.query(
      'SELECT ends_at, declared_by FROM npc_wars WHERE attacker_gang=$1 AND npc_gang=$2 AND NOT resolved FOR UPDATE',
      [myGang, gangId])).rows[0] || null;
    if (warRow && new Date(warRow.ends_at) > now) {
      const newScore = Number((await client.query(
        'UPDATE npc_wars SET score = score + $3 WHERE attacker_gang=$1 AND npc_gang=$2 RETURNING score',
        [myGang, gangId, FAMILY_WAR.WAR.RAID_POINTS])).rows[0].score);
      if (newScore >= FAMILY_WAR.WAR.WIN_SCORE) warWon = true;
    } else warRow = null;   // an expired war doesn't score — the worker sweep lapses it
  }

  let conquered = false;
  const floor = FAMILY_WAR.POOL_MAX * FAMILY_WAR.ROUT_FLOOR_BPS / 10000;
  if (myGang && poolNow > floor && poolAfter <= floor && g.held_by_gang !== myGang) {
    conquered = true;
    await client.query('UPDATE gangs SET held_by_gang=$2, held_since=$3, tribute_at=$3 WHERE id=$1', [gangId, myGang, now]);
    await client.query('DELETE FROM npc_aggression WHERE npc_gang=$1', [gangId]);
    bus.emit('streets', { type: 'family_conquered', who: ch.name, family: g.name });
    if (warRow) warWon = true;
  }

  let hotLootDrop: Record<string, unknown> | null = null;
  let warParticipants = 0;
  if (warWon && warRow) {
    await client.query('UPDATE npc_wars SET resolved=true WHERE attacker_gang=$1 AND npc_gang=$2 AND NOT resolved', [myGang, gangId]);
    const warStart = new Date(new Date(String(warRow.ends_at)).getTime() - FAMILY_WAR.WAR.MS);
    const participantRows = (await client.query(
      `SELECT DISTINCT c.id, c.account_id
         FROM gang_members m
         JOIN characters c ON c.id = m.character_id AND c.alive AND NOT c.is_npc
        WHERE m.gang_id = $1
          AND (
            c.id = $2
            OR c.id = $3
            OR EXISTS (
              SELECT 1 FROM rng_audit ra
               WHERE ra.character_id = c.id
                 AND ra.action = $4
                 AND ra.outcome = 'raid'
                 AND ra.at >= $5
            )
          )`,
      [myGang, ch.id, warRow.declared_by, `family:${gangId}`, warStart],
    )).rows;
    const participantAccounts = new Set<string>([String(ch.account_id)]);
    const otherParticipantCharIds = new Set<string>();
    for (const row of participantRows) {
      if (row.account_id) participantAccounts.add(String(row.account_id));
      if (row.id && String(row.id) !== String(ch.id)) otherParticipantCharIds.add(String(row.id));
    }
    const dec = (await client.query('SELECT id, account_id, alive FROM characters WHERE id=$1', [warRow.declared_by])).rows[0];
    if (dec?.account_id) {
      participantAccounts.add(String(dec.account_id));
      if (dec.alive && String(dec.id) !== String(ch.id)) otherParticipantCharIds.add(String(dec.id));
    }
    const sortedAccounts = [...participantAccounts].sort();
    for (const aid of sortedAccounts) {
      if (prelockedAccountIds && aid !== String(ch.account_id) && !prelockedAccountIds.has(aid)) {
        throw new GameError('contention', 'War campaign state shifted — retry.');
      }
    }
    for (const aid of sortedAccounts) {
      await client.query('UPDATE account_persistent SET family_wars_won = family_wars_won + 1 WHERE account_id=$1', [aid]);
    }
    warParticipants = sortedAccounts.length;
    gainRespect(h, ch, BLOOD_WAR_WINNER_RESPECT);
    for (const cid of [...otherParticipantCharIds].sort()) {
      const updatedCh = (await client.query(
        'UPDATE characters SET respect = respect + $2 WHERE id=$1 AND alive RETURNING id, alive, respect',
        [cid, BLOOD_WAR_PARTICIPANT_RESPECT],
      )).rows[0] as CharacterRecord | undefined;
      if (updatedCh) {
        await recordDeedBenefitEligibility(client, updatedCh);
      }
      await notify(client, cid, 'family_war_won', { family: g.name, winner: ch.name, respect: BLOOD_WAR_PARTICIPANT_RESPECT });
    }
    await client.query('SAVEPOINT blood_war_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'blood_war',
        dropChance: 1.0,
        pityDelta: 1,
        minTier: 'rare',
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = (hl.drop as Record<string, unknown> | null) || null;
      await client.query('RELEASE SAVEPOINT blood_war_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT blood_war_hl').catch(() => {});
    }
    bus.emit('streets', { type: 'family_war_won', who: ch.name, family: g.name });
  }

  let countered = false, manhunt = false;
  const cRoll = process.env.FAMILY_RAID_P != null ? (process.env.FAMILY_COUNTER === 'on' ? 0 : 1) : Math.random();
  if (cRoll < FAMILY_WAR.COUNTER_P) {
    countered = true;
    ch.hosp_until = new Date(now.getTime() + FAMILY_WAR.COUNTER_HOSP_MS);
    bus.emit('streets', { type: 'family_counter', who: ch.name, family: g.name });
  } else {
    await client.query('DELETE FROM family_aggro WHERE gang_id=$1', [gangId]);
    await client.query('INSERT INTO family_aggro (gang_id, target_character, scheduled_at) VALUES ($1,$2,$3)',
      [gangId, ch.id, new Date(now.getTime() + FAMILY_WAR.AGGRO_DELAY_MS)]);
    manhunt = true;
  }
  await h.track(client, ch.account_id, 'family_raid', { gang: gangId, success: true, loot, countered, conquered, warWon });
  bus.emit('streets', { type: 'family_raided', who: ch.name, family: g.name, loot });
  return { ok: true, success: true, family: g.name, loot, countered, conquered, warWon, manhunt,
    manhuntSeconds: manhunt ? Math.round(FAMILY_WAR.AGGRO_DELAY_MS / 1000) : 0,
    hospSeconds: countered ? Math.round(FAMILY_WAR.COUNTER_HOSP_MS / 1000) : 0,
    ...(warWon ? { warRespect: BLOOD_WAR_WINNER_RESPECT, warParticipants } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}) };
}

// ══════════════════ THE FAMILY WAR (formal declaration) ══════════════════
export async function declareNpcWar(ch: CharacterRecord, gangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No declaring wars from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to open a campaign — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't declare war from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no declaring family wars.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss declares a family war.');
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (gangId === h.owned.gangId) throw new GameError('own_family', "You can't declare war on your own family.");
  const W = FAMILY_WAR.WAR;
  let us: DomainValue = null;
  let g: DomainValue = null;
  for (const id of [String(h.owned.gangId), String(gangId)].sort()) {
    const row = (await client.query('SELECT id, name, treasury, npc_flag, held_by_gang FROM gangs WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (id === String(h.owned.gangId)) us = row;
    else g = row;
  }
  if (!us) throw new GameError('no_gang', "You're not in a family.");
  if (us.npc_flag) throw new GameError('npc', 'NPC families do not declare player war campaigns.');
  const liveRole = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [h.owned.gangId, ch.id],
  )).rows[0]?.role;
  if (liveRole !== 'boss' && liveRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss declares a family war.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (!g || !g.npc_flag) throw new GameError('bad_target', 'No outfit by that name to war on.');
  if (g.held_by_gang === h.owned.gangId) throw new GameError('own_vassal', 'You already hold that outfit — no war to declare.');
  if (await pactBetween(client, h.owned.gangId, gangId)) {
    throw new GameError('pact', "You've a sworn peace with them — break the pact first (and wear the mark).");
  }
  const active = (await client.query(
    'SELECT npc_gang FROM npc_wars WHERE attacker_gang=$1 AND NOT resolved AND ends_at > now()', [h.owned.gangId])).rows;
  if (active.some((r: DomainValue) => r.npc_gang === gangId)) throw new GameError('at_war', "You're already at war with that outfit.");
  if (active.length >= W.MAX_PER_FAMILY) throw new GameError('at_war', 'Your family is already running a campaign — finish it first.');
  if (Number(us.treasury) < W.COST) throw new GameError('treasury', `A family war takes a ${usd(W.COST)} war chest in the treasury.`);
  const now = new Date();
  const ms = process.env.NPC_WAR_MS != null ? Number(process.env.NPC_WAR_MS) : W.MS;
  const ends = new Date(now.getTime() + ms);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, W.COST]);
  await h.ledger(client, { currency: 'cash', amount: -W.COST, reason: 'gang:war', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(us.treasury) - W.COST;
  await client.query('DELETE FROM npc_wars WHERE attacker_gang=$1 AND npc_gang=$2', [h.owned.gangId, gangId]);
  await client.query('INSERT INTO npc_wars (attacker_gang, npc_gang, score, ends_at, declared_by) VALUES ($1,$2,0,$3,$4)',
    [h.owned.gangId, gangId, ends, ch.id]);
  await h.track(client, ch.account_id, 'family_war_declare', {
    gangId: h.owned.gangId,
    npcGangId: gangId,
    npcFamily: g.name,
    cost: W.COST,
  });
  bus.emit('streets', { type: 'family_war_declared', who: ch.name, family: g.name });
  return { ok: true, family: g.name, endsSeconds: Math.round(ms / 1000), winScore: W.WIN_SCORE, points: W.RAID_POINTS, cost: W.COST };
}

export async function sweepNpcWars(pool: DbPool) {
  const due = (await pool.query(
    'SELECT attacker_gang, npc_gang FROM npc_wars WHERE NOT resolved AND ends_at <= now()')).rows;
  let lapsed = 0;
  for (const w of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query(
        'SELECT score FROM npc_wars WHERE attacker_gang=$1 AND npc_gang=$2 AND NOT resolved FOR UPDATE',
        [w.attacker_gang, w.npc_gang])).rows[0];
      if (row) { await client.query('UPDATE npc_wars SET resolved=true WHERE attacker_gang=$1 AND npc_gang=$2', [w.attacker_gang, w.npc_gang]); lapsed++; }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcWars]', w.attacker_gang, e?.message || e); }
    finally { client.release(); }
  }
  return { lapsed, due: due.length };
}

export async function familyWarWinsLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.family_wars_won, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.family_wars_won > 0 AND NOT a.agent_flag AND NOT a.npc_flag ORDER BY a.family_wars_won DESC LIMIT 15`)).rows;
  return { chiefs: rows.map((r: DomainValue) => ({ name: r.name, wins: Number(r.family_wars_won), rank: familyWarWinRankOf(r.family_wars_won).name })) };
}

const familyTributePerHr = () => Math.floor(FAMILY_WAR.POOL_REGEN_HR * FAMILY_WAR.TRIBUTE_BPS / 10000);
function familyTribute(tributeAt: DomainValue, now = Date.now()) {
  if (tributeAt == null) return 0;
  const hrs = Math.min(FAMILY_WAR.TRIBUTE_CAP_MS, Math.max(0, now - new Date(tributeAt).getTime())) / 3600000;
  return Math.floor(familyTributePerHr() * hrs);
}

export async function collectFamilyTribute(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (jailed(ch)) throw new GameError('jailed', 'No collecting vassal tribute from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'The runners report to a man on the street, not a ghost — collection waits until you surface.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — collection waits until you leave marshal cover.");
  const now = new Date();
  const lockedGangs = (await client.query(
    'SELECT id, name, tribute_at, treasury, held_by_gang, npc_flag FROM gangs WHERE id=$1 OR (held_by_gang=$1 AND npc_flag) ORDER BY id FOR UPDATE',
    [h.owned.gangId],
  )).rows;
  const g = lockedGangs.find((r: DomainValue) => String(r.id) === String(h.owned.gangId));
  if (!g) throw new GameError('no_gang', "You're not in a family.");
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not collect player vassal tribute.');
  const liveMember = (await client.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id])).rows[0];
  if (!liveMember) throw new GameError('no_gang', "You're not in a family.");
  const held = lockedGangs.filter((r: DomainValue) => String(r.held_by_gang) === String(h.owned.gangId) && r.npc_flag);
  let total = 0; const collected: DomainValue[] = [];
  for (const r of held) {
    const owed = familyTribute(r.tribute_at, now.getTime());
    if (owed > 0) {
      total += owed; collected.push({ name: r.name, tribute: owed });
      await client.query('UPDATE gangs SET tribute_at=$2 WHERE id=$1', [r.id, now]);
    }
  }
  if (total <= 0) return { ok: true, collect: 'vassals', collected: 0, vassals: held.length };
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [h.owned.gangId, total]);
  await h.ledger(client, { currency: 'cash', amount: total, reason: 'family:tribute', counterparty: h.owned.gangId });
  if (h.owned.gang && g) h.owned.gang.treasury = Number(g.treasury) + total;
  return { ok: true, collect: 'vassals', collected: total, tributes: collected };
}

export async function releaseFamilyHolds(client: PoolClientLike, gangId: DomainValue) {
  await client.query('UPDATE gangs SET held_by_gang=NULL, held_since=NULL, tribute_at=NULL WHERE held_by_gang=$1', [gangId]);
  await client.query('DELETE FROM npc_wars WHERE attacker_gang=$1 OR npc_gang=$1', [gangId]);
  await client.query('DELETE FROM npc_aggression WHERE npc_gang=$1 OR target_gang=$1', [gangId]);
}

export async function sweepFamilyAggro(pool: DbPool) {
  const due = (await pool.query('SELECT gang_id, target_character FROM family_aggro WHERE scheduled_at <= now()')).rows;
  let struck = 0;
  for (const a of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const g = (await client.query('SELECT name FROM gangs WHERE id=$1 AND npc_flag', [a.gang_id])).rows[0];
      const t = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [a.target_character])).rows[0];
      const claimed = await client.query(
        'DELETE FROM family_aggro WHERE gang_id=$1 AND target_character=$2 AND scheduled_at <= now() RETURNING gang_id',
        [a.gang_id, a.target_character],
      ); // one shot — hit or lost trail
      if (claimed.rowCount && g && t) {
        const bleeding = !!(await client.query(
          "SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1",
          [t.id],
        )).rows[0];
        const reachable = !bleeding && !jailed(t) && !hospitalized(t) && !safeHoused(t) && !witproActive(t) && !penSafe(t) && !inHole(t);
        const hit = reachable && (process.env.FAMILY_RETAL_P != null ? Number(process.env.FAMILY_RETAL_P) >= 1 : Math.random() < FAMILY_WAR.RETAL_P);
        if (hit) {
          await client.query('UPDATE characters SET hosp_until=$2 WHERE id=$1', [t.id, new Date(Date.now() + FAMILY_WAR.RETAL_HOSP_MS)]);
          await notify(client, t.id, 'family_retaliation', { family: g.name });
          bus.emit('streets', { type: 'family_retaliation', who: t.name, family: g.name });
          struck++;
        }
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepFamilyAggro]', a.gang_id, e?.message || e); }
    finally { client.release(); } // see sweepNpcWars — the same leak, the same permanent consequence
  }
  return { struck, due: due.length };
}

// ══════════════════ THE OFFENSIVE — NPC families that DECLARE FIRST (step four) ══════════════════
function shuffle(a: DomainValue) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function pickWeightedTarget(candidates: DomainValue[], heldCountByGang: DomainRow) {
  if (!candidates.length) return null;
  let totalW = 0;
  const weights = candidates.map((g: DomainValue) => {
    const hc = Math.max(0, Number(heldCountByGang[g.id] || 0));
    const w = 1 + hc * hc;
    totalW += w;
    return w;
  });
  let roll = Math.random() * totalW;
  for (let i = 0; i < candidates.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

const NPCWAR_LOCK_CLASS = 0x4e57;  // 'NW' — a session advisory lock so the OFFENSIVE sweep is single-writer

export async function sweepNpcAggression(pool: DbPool) {
  let lockConn: DomainValue = null;
  let locked = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      const got = (await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [NPCWAR_LOCK_CLASS, 0])).rows[0].ok;
      if (!got) return { opened: 0, struck: 0, lapsed: 0, skipped: 'locked' };
      locked = true;
    }
    return await sweepNpcAggressionInner(pool);
  } finally {
    if (lockConn) {
      if (locked) await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [NPCWAR_LOCK_CLASS, 0]).catch(() => {});
      lockConn.release();
    }
  }
}
async function sweepNpcAggressionInner(pool: DbPool) {
  const A = FAMILY_WAR.AGGRESSION;
  const ms = process.env.NPC_AGGRO_MS != null ? Number(process.env.NPC_AGGRO_MS) : A.MS;
  let opened = 0, struck = 0, lapsed = 0;

  { const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await c.query('DELETE FROM npc_aggression WHERE ends_at <= now()'); lapsed = r.rowCount || 0; await c.query('COMMIT'); }
    catch (e: DomainValue) { await c.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcAggression lapse]', e?.message || e); } finally { c.release(); } }

  const due = (await pool.query('SELECT npc_gang, target_gang FROM npc_aggression WHERE next_strike_at <= now() AND ends_at > now()')).rows;
  for (const ag of due) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // F187 & F090: canonical lock order districts (id ASC) -> gangs (id ASC) -> npc_aggression FOR UPDATE.
      const heldDistricts = (await c.query(
        'SELECT id, garrison FROM districts WHERE holder_gang=$1 ORDER BY id ASC FOR UPDATE',
        [ag.target_gang],
      )).rows;
      const gangPair = [...new Set([String(ag.npc_gang), String(ag.target_gang)])].sort();
      let npcGang: { id?: unknown; npc_flag?: unknown; held_by_gang?: unknown } | null = null;
      let targetGang: { id?: unknown } | null = null;
      for (const gid of gangPair) {
        const gRow = (await c.query('SELECT id, npc_flag, held_by_gang FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0];
        if (gid === String(ag.npc_gang)) npcGang = gRow || null;
        if (gid === String(ag.target_gang)) targetGang = gRow || null;
      }
      const lockedAg = (await c.query(
        'SELECT 1 FROM npc_aggression WHERE npc_gang=$1 AND target_gang=$2 AND ends_at > now() FOR UPDATE',
        [ag.npc_gang, ag.target_gang],
      )).rows[0];
      if (!lockedAg || !npcGang || !npcGang.npc_flag || npcGang.held_by_gang || !targetGang || await pactBetween(c, ag.npc_gang, ag.target_gang)) {
        await c.query('ROLLBACK');
        continue;
      }
      const live = (await c.query(
        `SELECT c.id, c.respect FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc
           WHERE m.gang_id=$1`, [ag.target_gang])).rows.filter((r: DomainValue) => levelOf(Number(r.respect)) >= A.MIN_LVL);
      const pending = Number((await c.query('SELECT COUNT(*) n FROM family_aggro WHERE gang_id=$1', [ag.npc_gang])).rows[0].n) > 0;
      const mark = shuffle(live)[0];
      if (mark && !pending) {
        const ins = await c.query(
          'INSERT INTO family_aggro (gang_id, target_character, scheduled_at) VALUES ($1,$2,now()) ON CONFLICT (gang_id) DO NOTHING',
          [ag.npc_gang, mark.id],
        );
        if (ins.rowCount) struck++;
      }
      if (heldDistricts.length >= 3) {
        const weakest = [...heldDistricts].sort(
          (a: { id?: unknown; garrison?: unknown }, b: { id?: unknown; garrison?: unknown }) =>
            Number(a.garrison || 0) - Number(b.garrison || 0) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0),
        )[0];
        const nextGarrison = Math.max(Number(M3.SEIZE_BASE), Math.floor(Number(weakest.garrison || 0) * 0.96));
        await c.query('UPDATE districts SET garrison=$2 WHERE id=$1', [weakest.id, nextGarrison]);
      }
      if (A.ALLY_JOIN_MAX > 0 && live.length) {
        const allyIds = (await c.query(
          "SELECT gang_a, gang_b FROM gang_relations WHERE kind='pact' AND accepted AND until > now() AND (gang_a=$1 OR gang_b=$1)", [ag.npc_gang])).rows
          .map((r: DomainValue) => (r.gang_a === ag.npc_gang ? r.gang_b : r.gang_a));
        const npc = new Set((await c.query('SELECT id FROM gangs WHERE npc_flag AND held_by_gang IS NULL')).rows.map((r: DomainValue) => r.id));
        let joined = 0;
        for (const allyId of shuffle(allyIds)) {
          if (joined >= A.ALLY_JOIN_MAX) break;
          if (!npc.has(allyId) || allyId === ag.npc_gang) continue;     // only NPC-family allies (skip player↔NPC peace pacts)
          if (await pactBetween(c, allyId, ag.target_gang)) continue;   // an ally at peace with the target stays out
          if (Number((await c.query('SELECT COUNT(*) n FROM family_aggro WHERE gang_id=$1', [allyId])).rows[0].n) > 0) continue; // busy hunting elsewhere
          const mk = shuffle(live.slice())[0];
          if (!mk) break;
          const ins = await c.query(
            'INSERT INTO family_aggro (gang_id, target_character, scheduled_at) VALUES ($1,$2,now()) ON CONFLICT (gang_id) DO NOTHING',
            [allyId, mk.id],
          );
          if (ins.rowCount) { joined++; struck++; }
        }
      }
      await c.query('UPDATE npc_aggression SET next_strike_at=$2 WHERE npc_gang=$1',
        [ag.npc_gang, new Date(Date.now() + A.STRIKE_EVERY_MS)]);
      await c.query('COMMIT');
    } catch (e: DomainValue) { await c.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcAggression strike]', ag.npc_gang, e?.message || e); } finally { c.release(); }
  }

  const liveAg = (await pool.query('SELECT npc_gang, target_gang FROM npc_aggression WHERE ends_at > now()')).rows;
  if (liveAg.length < A.TARGET) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const busyNpc = new Set(liveAg.map((a: DomainValue) => a.npc_gang));       // NPC families already running a campaign
      const underFire = new Set(liveAg.map((a: DomainValue) => a.target_gang));  // player families already targeted
      const allGangs = (await c.query('SELECT id, name, npc_flag, held_by_gang, npc_aggro_until FROM gangs')).rows;
      const memberN: DomainRow = {};
      for (const m of (await c.query(
        'SELECT m.gang_id, COUNT(*) n FROM gang_members m JOIN characters ch ON ch.id=m.character_id AND ch.alive AND NOT ch.is_npc GROUP BY m.gang_id')).rows)
        memberN[m.gang_id] = Number(m.n);
      const nowMs = Date.now();
      const pactSet = new Set((await c.query(
        "SELECT gang_a, gang_b FROM gang_relations WHERE kind='pact' AND accepted AND until > now()")).rows
        .map((r: DomainValue) => [r.gang_a, r.gang_b].sort().join('|')));
      const atPeace = (npcId: DomainValue, tgtId: DomainValue) => pactSet.has([npcId, tgtId].sort().join('|'));
      const aggressors = shuffle(allGangs.filter((g: DomainValue) => g.npc_flag && !g.held_by_gang && !busyNpc.has(g.id)));
      const eligibleTargets = allGangs.filter((g: DomainValue) => !g.npc_flag && !underFire.has(g.id)
        && (g.npc_aggro_until == null || new Date(g.npc_aggro_until).getTime() <= nowMs)
        && (memberN[g.id] || 0) >= A.MIN_MEMBERS);
      const heldCountByGang: DomainRow = {};
      for (const d of (await c.query('SELECT holder_gang, COUNT(*) n FROM districts WHERE holder_gang IS NOT NULL GROUP BY holder_gang')).rows) {
        heldCountByGang[d.holder_gang] = Number(d.n || 0);
      }
      const npc = aggressors[0];
      const tgt = npc ? pickWeightedTarget(shuffle(eligibleTargets.filter((g: DomainValue) => !atPeace(npc.id, g.id))), heldCountByGang) : null;
      if (npc && tgt) {
        const pairIds = [String(npc.id), String(tgt.id)].sort();
        let lockedNpc: DomainValue = null;
        let lockedTgt: DomainValue = null;
        for (const gid of pairIds) {
          const row = (await c.query(
            'SELECT id, name, npc_flag, held_by_gang, npc_aggro_until FROM gangs WHERE id=$1 FOR UPDATE',
            [gid],
          )).rows[0];
          if (gid === String(npc.id)) lockedNpc = row || null;
          if (gid === String(tgt.id)) lockedTgt = row || null;
        }
        const now = Date.now();
        const stillEligible = Boolean(
          lockedNpc && lockedNpc.npc_flag && !lockedNpc.held_by_gang
          && lockedTgt && !lockedTgt.npc_flag
          && (lockedTgt.npc_aggro_until == null || new Date(lockedTgt.npc_aggro_until).getTime() <= now),
        );
        if (stillEligible) {
          const tgtMembers = Number((await c.query(
            'SELECT COUNT(*) n FROM gang_members m JOIN characters ch ON ch.id=m.character_id AND ch.alive AND NOT ch.is_npc WHERE m.gang_id=$1',
            [lockedTgt.id],
          )).rows[0]?.n || 0);
          const activeNow = (await c.query(
            'SELECT npc_gang, target_gang FROM npc_aggression WHERE ends_at > now()',
          )).rows;
          const slotFree = activeNow.length < A.TARGET
            && !activeNow.some((a: DomainValue) => String(a.npc_gang) === String(lockedNpc.id) || String(a.target_gang) === String(lockedTgt.id));
          if (tgtMembers >= A.MIN_MEMBERS && slotFree && !(await pactBetween(c, lockedNpc.id, lockedTgt.id))) {
            // Canonical lock order: gangs (already locked FOR UPDATE above) -> npc_aggression.
            await c.query('UPDATE gangs SET npc_aggro_until=$2 WHERE id=$1', [lockedTgt.id, new Date(now + ms + A.COOLDOWN_MS)]);
            await c.query('DELETE FROM npc_aggression WHERE npc_gang=$1 AND ends_at <= now()', [lockedNpc.id]);
            const ins = await c.query(
              'INSERT INTO npc_aggression (npc_gang, target_gang, ends_at, next_strike_at) VALUES ($1,$2,$3,$4) ON CONFLICT (npc_gang) DO NOTHING',
              [lockedNpc.id, lockedTgt.id, new Date(now + ms), new Date(now + A.STRIKE_EVERY_MS)],
            );
            if (ins.rowCount) {
              for (const mem of (await c.query(
                `SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1`, [lockedTgt.id])).rows)
                await notify(c, mem.id, 'npc_aggression', { family: lockedNpc.name });
              bus.emit('streets', { type: 'npc_aggression', family: lockedNpc.name, target: lockedTgt.name });
              opened++;
            }
          }
        }
      }
      await c.query('COMMIT');
    } catch (e: DomainValue) { await c.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcAggression open]', e?.message || e); } finally { c.release(); }
  }
  return { opened, struck, lapsed };
}

export async function bloodWarLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.family_war, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.family_war > 0 AND NOT a.agent_flag AND NOT a.npc_flag ORDER BY a.family_war DESC LIMIT 15`)).rows;
  return { warmakers: rows.map((r: DomainValue) => ({ name: r.name, war: Number(r.family_war), rank: familyWarRankOf(r.family_war).name })) };
}

export async function conquestLeaderboard(pool: DbPool) {
  const held = (await pool.query('SELECT held_by_gang FROM gangs WHERE npc_flag AND held_by_gang IS NOT NULL')).rows;
  if (!held.length) return { families: [] };
  const by: DomainRow = {};
  for (const r of held) by[r.held_by_gang] = (by[r.held_by_gang] || 0) + 1;
  const names: DomainRow = {};
  for (const g of (await pool.query('SELECT id, name, tag FROM gangs')).rows) if (by[g.id]) names[g.id] = g;
  return { families: Object.entries(by).map(([id, n]: DomainValue) => ({ name: names[id]?.name, tag: names[id]?.tag, vassals: n }))
    .filter((f: DomainValue) => f.name).sort((a: DomainValue, b: DomainValue) => b.vassals - a.vassals).slice(0, 15) };
}
