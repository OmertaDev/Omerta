import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE LIVING WORLD Phase 2 — NPC RIVAL FAMILIES (design omerta-living-world-design.md).
import crypto from 'node:crypto';
import { GameError, accrueAndLedger, bus, assignedSoldier, effectiveStat, loadOwned, persistAccount, persistCharacter, persistKitchen, skillMult, masteryFx, soldierResult } from './game.ts';
import { primeTimeActiveBuffs } from './primetime.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { grantMaterial } from './items.ts';
import { pactActive } from './diplomacy.ts';
import { assertNoPendingTruceOffer } from './social/shared.ts';
import { WORLD_NPCS, worldNpcOf, worldRankOf, WORLD, LIVING, PACING, M3, SKILLS, levelOf, cityHourOf, frontierTributePerHr, cartelUprisingOf, dayOf, soldierFxOf, seasonActFx, combatModOf, activeSyndicateSynergies , jailed, hospitalized, safeHoused, witproActive , SHIPMENT, usd , coolLeft, coolWait } from './rules.ts';

function rejectNulId(val: unknown, code: string, msg: string): string {
  const s = String(val ?? '');
  if (s.includes('\0')) throw new GameError(code, msg);
  return s;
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

async function resolveRoutHoldUpdate(
  client: PoolClientLike,
  liveGang: { id: string; name: string } | null,
  prevHeldGang: string | null,
  prevGarrison: number,
): Promise<{ preserveIncumbent: boolean; heldGang: string | null; garrison: number; seized: boolean }> {
  let incumbentAlive = false;
  if (prevHeldGang) {
    incumbentAlive = Boolean((await client.query('SELECT 1 FROM gangs WHERE id=$1', [prevHeldGang])).rows[0]);
  }
  if (incumbentAlive && prevHeldGang && prevHeldGang !== liveGang?.id) {
    return {
      preserveIncumbent: true,
      heldGang: prevHeldGang,
      garrison: Math.floor(Number(prevGarrison || 0)),
      seized: false,
    };
  }
  const heldGang = liveGang?.id || null;
  const sameHolder = Boolean(heldGang && incumbentAlive && prevHeldGang === heldGang);
  const garrison = heldGang
    ? (sameHolder ? Math.max(Number(prevGarrison || 0), WORLD.FRONTIER.ROUT_GARRISON) : WORLD.FRONTIER.ROUT_GARRISON)
    : 0;
  return {
    preserveIncumbent: false,
    heldGang,
    garrison,
    seized: Boolean(heldGang && !sameHolder),
  };
}

const uid = () => crypto.randomUUID();
const enragedNow = (enragedUntil: DomainValue, now = new Date()) => !!(enragedUntil && new Date(enragedUntil) > now);
const risingNow = (fixture: DomainValue, day = dayOf()) => cartelUprisingOf(day)?.id === fixture.id; // step six: is this outfit rising today
const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';
function frontierTribute(fixture: DomainValue, tributeAt: DomainValue, now = Date.now()) {
  if (!tributeAt) return 0;
  const hrs = Math.min(WORLD.FRONTIER.TRIBUTE_CAP_MS, Math.max(0, now - new Date(tributeAt).getTime())) / 3600000;
  return Math.floor(frontierTributePerHr(fixture) * hrs);
}
const invadeCost = (garrison: DomainValue, fixtureMax: DomainValue) => Math.max(WORLD.FRONTIER.INVADE_BASE,
  Math.floor(Number(fixtureMax || 0) * (WORLD.FRONTIER.INVADE_BASE_BPS || 0) / 10000),
  Math.floor(Number(garrison || 0) * WORLD.FRONTIER.INVADE_OUTBID));

const cooling = (ch: CharacterRecord) => coolLeft(ch.world_raid_at);

async function verifiedLiveGang(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<{ id: string; name: string } | null> {
  if (!gangId) return null;
  const row = (await client.query(
    'SELECT g.id, g.name FROM gangs g JOIN gang_members m ON m.gang_id = g.id WHERE g.id=$1 AND m.character_id=$2 AND NOT COALESCE(g.npc_flag, false) FOR NO KEY UPDATE OF g',
    [gangId, characterId],
  )).rows[0];
  return row ? { id: String(row.id), name: String(row.name) } : null;
}

async function currentStrength(client: PoolClientLike, fixture: DomainValue, now: DomainValue = new Date()) {
  let row = (await client.query(
    'SELECT strength, strength_at, enraged_until, held_by_gang, garrison FROM world_npcs WHERE npc_id=$1 FOR UPDATE',
    [fixture.id],
  )).rows[0];
  if (!row) {
    await client.query(
      'INSERT INTO world_npcs (npc_id, strength, strength_at) VALUES ($1,$2,$3) ON CONFLICT (npc_id) DO NOTHING',
      [fixture.id, fixture.max, now],
    );
    row = (await client.query(
      'SELECT strength, strength_at, enraged_until, held_by_gang, garrison FROM world_npcs WHERE npc_id=$1 FOR UPDATE',
      [fixture.id],
    )).rows[0];
  }
  const hrs = Math.max(0, (now - new Date(row.strength_at).getTime()) / 3600000);
  const regened = Math.min(fixture.max, Number(row.strength) + fixture.regenPerHr * hrs);
  return {
    strength: regened,
    enragedUntil: row.enraged_until,
    heldByGang: row.held_by_gang || null,
    garrison: Number(row.garrison || 0),
  };
}

export async function outfitStrengthFrac(client: Queryable, fixture: DomainValue) {
  if (!fixture) return 1;
  const row = (await client.query('SELECT strength, strength_at FROM world_npcs WHERE npc_id=$1', [fixture.id])).rows[0];
  if (!row) return 1;
  const hrs = Math.max(0, (Date.now() - new Date(row.strength_at).getTime()) / 3600000);
  const strength = Math.min(fixture.max, Number(row.strength) + fixture.regenPerHr * hrs);
  return Math.max(0, Math.min(1, strength / fixture.max));
}

export async function worldBoard(pool: DomainValue, ch: DomainValue = null, h: DomainValue = null) {
  const now: DomainValue = new Date();
  const today = dayOf();
  const rising = cartelUprisingOf(today); // step six: the outfit rising up today (or null)
  const patrol = cityHourOf(now.getTime()).patrol;
  const rows = Object.fromEntries((await pool.query('SELECT npc_id, strength, strength_at, enraged_until, held_by_gang, held_since, garrison, tribute_at FROM world_npcs')).rows
    .map((r: DomainValue) => [r.npc_id, r]));
  const lvl = ch ? levelOf(Number(ch.respect)) : 0;
  const power = ch ? raiderPower(ch, h) : 0;
  const heldIds = [...new Set(Object.values(rows).map((r: DomainValue) => r.held_by_gang).filter(Boolean))];
  const gangNames: DomainRow = {};
  if (heldIds.length) {
    const ph = heldIds.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
    for (const g of (await pool.query(`SELECT id, name, tag FROM gangs WHERE id IN (${ph})`, heldIds)).rows) gangNames[g.id] = g;
  }
  let effort: DomainValue = null, myRaid: DomainValue = null;
  if (ch) {
    const dmg = Number((await pool.query('SELECT cartel_damage FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.cartel_damage || 0);
    effort = { damage: dmg, rank: worldRankOf(dmg).name };
    const r = (await pool.query(
      `SELECT r.id, r.npc_id, r.leader_character, r.created_at FROM world_raid_members m JOIN world_raids r ON r.id=m.raid_id
        WHERE m.character_id=$1 AND r.status='planning' ORDER BY r.created_at DESC LIMIT 1`, [ch.id])).rows[0];
    if (r) {
      const mrows = (await pool.query(
        `SELECT m.character_id, m.hired, c.name FROM world_raid_members m JOIN characters c ON c.id=m.character_id
          WHERE m.raid_id=$1 ORDER BY (m.character_id=$2) DESC, m.hired ASC, c.name`, [r.id, r.leader_character])).rows;
      const members = mrows.map((m: DomainValue) => ({ name: m.name, hired: !!m.hired, leader: m.character_id === r.leader_character }));
      const crew = members.length, hired = members.filter((m: DomainValue) => m.hired).length;
      const leader = r.leader_character === ch.id;
      myRaid = { id: r.id, npc: r.npc_id, name: worldNpcOf(r.npc_id)?.name || r.npc_id, leader, crew, hired, members, crewMax: WORLD.COOP_MAX_CREW,
        expired: staleRaid(r),
        needMore: Math.max(0, WORLD.COOP_MIN - crew),   // how many more bodies before the go is legal
        canHire: leader && crew < WORLD.COOP_MAX_CREW && hired < WORLD.HIRE_MAX, hireFee: WORLD.HIRE_FEE };
    }
  }
  return {
    phase: patrol ? 'day' : 'night',
    nightRaidBonus: !patrol,                       // the small hours favour a raid (NPCs -10% defense)
    warEffort: effort,
    myRaid,                                        // step three: your active co-op raid, if any
    coop: { min: WORLD.COOP_MIN, max: WORLD.COOP_MAX_CREW },
    npcs: WORLD_NPCS.map((f: DomainValue) => {
      const row = rows[f.id];
      const strength = row
        ? Math.min(f.max, Number(row.strength) + f.regenPerHr * Math.max(0, (now - new Date(row.strength_at).getTime()) / 3600000))
        : f.max;
      const routed = strength <= f.max * WORLD.ROUT_FLOOR_BPS / 10000;
      const enraged = enragedNow(row?.enraged_until, now); // a routed cartel on high alert defends harder
      const isRising = rising?.id === f.id;               // step six: this outfit is in revolt today
      const holder = row?.held_by_gang && gangNames[row.held_by_gang];
      const mine = !!(h?.owned?.gangId && h.owned.gangId === row?.held_by_gang);
      const tributePerHr = frontierTributePerHr(f);
      return {
        id: f.id, name: f.name, minLvl: f.minLvl, coop: !!f.coop,
        strengthPct: Math.round(strength / f.max * 100),
        routed, enraged, rising: isRising,               // step six: RISING flag (heightened defense + tribute suspended)
        heldBy: holder ? { name: holder.name, tag: holder.tag, mine } : null,
        tributePerHr,
        tributePending: mine ? (isRising ? 0 : frontierTribute(f, row.tribute_at, now.getTime())) : null, // a rebelling vassal pays no tribute
        garrison: holder ? Math.floor(Number(row.garrison || 0)) : null,
        upriseNeed: mine && isRising ? Math.floor(f.max * WORLD.UPRISING.THRESHOLD_BPS / 10000) : null,
        reinforceMin: mine ? WORLD.UPRISING.REINFORCE_MIN : null, // the floor to stiffen your garrison
        invadeCost: holder && !mine ? invadeCost(row.garrison, f.max) : null, // what it'd cost your family to take it
        canRaid: !!ch && lvl >= f.minLvl && !f.coop, // SIGN-OFF (1.3): apex (coop) outfits need a crew, not a solo hit
        odds: ch && lvl >= f.minLvl ? Math.round(raidChance(f, power, patrol, enraged, isRising) * 100) : null,
      };
    }),
    frontier: h?.owned?.gangId ? (() => {
      let pending = 0, held = 0;
      for (const f of WORLD_NPCS) { const row = rows[f.id]; if (row?.held_by_gang === h.owned.gangId) { held++; if (rising?.id !== f.id) pending += frontierTribute(f, row.tribute_at, now.getTime()); } }
      return { held, tributePending: pending, canCommand: canCommand({ owned: { gangRole: h.owned.gangRole } } as DomainValue) };
    })() : null,
    uprising: rising ? { npc: rising.id, name: rising.name } : null,
  };
}

export async function raidBoard(pool: DomainValue, characterId: DomainValue = null) {
  const raids = (await pool.query(
    `SELECT r.id, r.npc_id, r.leader_character, r.created_at, c.name AS leader_name
       FROM world_raids r JOIN characters c ON c.id=r.leader_character
      WHERE r.status='planning' AND r.created_at > $1 ORDER BY r.created_at DESC`,
    [new Date(Date.now() - WORLD.COOP_TTL_MS)])).rows;
  if (!raids.length) return { raids: [] };
  const ph = raids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const counts: DomainRow = {}, hiredCounts: DomainRow = {};
  for (const m of (await pool.query(`SELECT raid_id, COUNT(*) n FROM world_raid_members WHERE raid_id IN (${ph}) GROUP BY raid_id`,
    raids.map((r: DomainValue) => r.id))).rows) counts[m.raid_id] = Number(m.n);
  for (const m of (await pool.query(`SELECT raid_id, COUNT(*) n FROM world_raid_members WHERE hired AND raid_id IN (${ph}) GROUP BY raid_id`,
    raids.map((r: DomainValue) => r.id))).rows) hiredCounts[m.raid_id] = Number(m.n);
  return {
    raids: raids.map((r: DomainValue) => {
      const f = worldNpcOf(r.npc_id);
      const crew = counts[r.id] || 0, hired = hiredCounts[r.id] || 0;
      const mine = characterId === r.leader_character;
      return { id: r.id, npc: r.npc_id, name: f?.name, minLvl: f?.minLvl, leader: r.leader_name,
        mine, crew, hired, crewMax: WORLD.COOP_MAX_CREW,
        canHire: mine && crew < WORLD.COOP_MAX_CREW && hired < WORLD.HIRE_MAX, hireFee: WORLD.HIRE_FEE, hireMax: WORLD.HIRE_MAX };
    }),
  };
}

export async function frontierLeaderboard(pool: DbPool) {
  const held = (await pool.query('SELECT npc_id, held_by_gang FROM world_npcs WHERE held_by_gang IS NOT NULL')).rows;
  const by: DomainRow = {};
  for (const r of held) {
    const f = worldNpcOf(r.npc_id);
    (by[r.held_by_gang] = by[r.held_by_gang] || { outfits: [], weight: 0 });
    by[r.held_by_gang].outfits.push(f?.name || r.npc_id);
    by[r.held_by_gang].weight += f?.max || 0; // the reservoir max as a scale weight
  }
  const ids = Object.keys(by);
  if (!ids.length) return { families: [] };
  const ph = ids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const names = Object.fromEntries((await pool.query(`SELECT id, name, tag FROM gangs WHERE id IN (${ph})`, ids)).rows.map((g: DomainValue) => [g.id, g]));
  return {
    families: ids.filter((id: DomainValue) => names[id])   // a dissolved family drops off (its holds read open elsewhere)
      .map((id: DomainValue) => ({ name: names[id].name, tag: names[id].tag, held: by[id].outfits.length, outfits: by[id].outfits, weight: by[id].weight }))
      .sort((a: DomainValue, b: DomainValue) => b.held - a.held || b.weight - a.weight).slice(0, 15),
  };
}

export async function worldLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.cartel_damage, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.cartel_damage > 0 AND NOT c.is_npc AND NOT COALESCE(a.agent_flag,false) AND NOT COALESCE(a.npc_flag,false) ORDER BY a.cartel_damage DESC LIMIT 15`)).rows;
  return { hunters: rows.map((r: DomainValue) => ({ name: r.name, damage: Number(r.cartel_damage), rank: worldRankOf(r.cartel_damage).name })) };
}

function hasCartelBreaker(h: { owned?: Record<string, unknown> } | null): boolean {
  const owned = h?.owned as { hotLootFx?: { activeSet?: { id?: string } | null }; skills?: ReadonlySet<string> | readonly string[] } | undefined;
  if (!owned) return false;
  const syns = activeSyndicateSynergies({
    activeSetId: owned.hotLootFx?.activeSet?.id || null,
    skills: owned.skills || null,
  });
  return syns.some((s) => s.id === 'cartel_breaker');
}

function raiderPower(ch: CharacterRecord, h: { owned?: Record<string, unknown> } | null) {
  const base = effectiveStat(ch, 'muscle', h?.owned, { pvpScale: 1 }) + effectiveStat(ch, 'speed', h?.owned, { pvpScale: 1 }) / 2;
  const ownedItems = (h?.owned as { items?: Record<string, number> } | undefined)?.items;
  const tungstenMult = Number(ownedItems?.mod_tungsten || 0) > 0 ? (combatModOf('mod_tungsten')?.raidPowerMult || 1.12) : 1;
  const synergyMult = hasCartelBreaker(h) ? 1.15 : 1;
  const buildMult = skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(h, 'muscle')
    * tungstenMult
    * synergyMult;
  const ptMult = primeTimeActiveBuffs().pveRaidPowerMult;
  return base * buildMult * ptMult;
}
function raidChance(fixture: DomainValue, power: DomainValue, patrol: DomainValue, enraged = false, rising = false) {
  const actDefBonus = rising ? seasonActFx('uprisingDefBonus') : 0;
  const def = fixture.def * (patrol ? 1 : LIVING.NIGHT_RAID_MULT) + (enraged ? WORLD.ENRAGE_DEF : 0) + (rising ? WORLD.UPRISING.DEF + actDefBonus : 0);
  return Math.max(0.1, Math.min(0.9, fixture.base + (power - def) / 400));
}

export async function raidNpc(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanNpcId = rejectNulId(npcId, 'bad_npc', 'No outfit by that name to hit.');
  const fixture = worldNpcOf(cleanNpcId);
  if (!fixture) throw new GameError('bad_npc', 'No outfit by that name to hit.');
  if (fixture.coop) throw new GameError('crew', `${fixture.name} is too well-defended to hit alone — put a crew together (plan a raid).`);
  if (jailed(ch)) throw new GameError('jailed', 'No moves from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't run an op from a safehouse.");
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to run an op — see the Doc first.'); // parity with convoy/heist ambush
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running ops under marshal cover.");
  const lvl = levelOf(Number(ch.respect));
  if (lvl < fixture.minLvl) throw new GameError('level', `Hitting ${fixture.name} takes level ${fixture.minLvl}.`);
  const soloCool = coolLeft(ch.world_raid_at);
  if (soloCool) throw new GameError('cooldown', `Your crew needs ${coolWait(soloCool)} to regroup before the next hit.`, { cooldownSeconds: soloCool });
  if (Number(ch.energy) < WORLD.RAID_ENERGY) throw new GameError('energy', `A raid takes ${WORLD.RAID_ENERGY} energy.`);
  if (Number(ch.ammo) < WORLD.RAID_AMMO) throw new GameError('ammo', `Bring at least ${WORLD.RAID_AMMO} rounds.`);

  const now = new Date();
  const patrol = cityHourOf(now.getTime()).patrol;
  const liveGang = await verifiedLiveGang(client, h.owned.gangId, ch.id);
  const { strength, enragedUntil, heldByGang: prevHeldGang, garrison: prevGarrison } = await currentStrength(client, fixture, now); // regened + row-locked
  const enraged = enragedNow(enragedUntil, now); // a recently-routed cartel defends harder
  const rising = risingNow(fixture); // step six: an outfit mid-uprising defends harder

  ch.energy = Number(ch.energy) - WORLD.RAID_ENERGY;
  ch.ammo = Number(ch.ammo) - WORLD.RAID_AMMO;
  ch.heat = Math.min(100, Number(ch.heat || 0) + WORLD.RAID_HEAT);
  ch.world_raid_at = new Date(now.getTime() + WORLD.RAID_CD_MS);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -WORLD.RAID_AMMO, reason: 'world:raid' });

  const second = await assignedSoldier(client, ch.id);
  const power = raiderPower(ch, h)
    + (second?.trait === 'gunner' ? soldierFxOf(second) : 0);
  const p = process.env.WORLD_RAID_P != null ? Number(process.env.WORLD_RAID_P) : raidChance(fixture, power, patrol, enraged, rising);
  const roll = Math.random();
  await h.rngLog(client, ch.id, `world:${fixture.id}`, roll, roll < p ? 'raid' : 'repelled');

  if (roll >= p) {
    ch.hosp_until = new Date(now.getTime() + WORLD.FAIL_HOSP_MS);
    await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3 WHERE npc_id=$1', [fixture.id, strength, now]);
    await h.track(client, ch.account_id, 'world_raid', { npc: fixture.id, success: false });
    const soldier = second ? await soldierResult(client, h, ch, second, { success: false, cause: `repelled by ${fixture.name}` }) : null;
    return { ok: true, success: false, npc: fixture.id, outfit: fixture.name, enraged, hospSeconds: Math.round(WORLD.FAIL_HOSP_MS / 1000), soldier };
  }

  const loot = Math.min(Math.floor(strength * WORLD.GRAB_BPS / 10000), WORLD.GRAB_MAX, Math.floor(strength));
  let after = strength - loot;
  ch.cash = Number(ch.cash) + loot;
  if (loot > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: loot, reason: 'world:raid', counterparty: fixture.id });
  const escCheck = await import('./season.ts').then((m) => m.activeCrownEscalation(client)).catch(() => null);
  const crownCartelMatch = Boolean(escCheck?.active && escCheck.cartelTarget?.npcId === fixture.id);
  if (loot > 0) {
    await ensureWeeklyBulletinSnapshot(client, ch.account_id, 'cartel_damage');
    await client.query('UPDATE account_persistent SET cartel_damage = cartel_damage + $2 WHERE account_id=$1', [ch.account_id, loot]);
    if (crownCartelMatch) {
      await client.query('UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + 1 WHERE account_id=$1', [ch.account_id]);
      if (h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + 1;
    }
  }

  const floorVal = fixture.max * WORLD.ROUT_FLOOR_BPS / 10000;
  let routed = false, routBonus = 0, newEnraged = enragedUntil, routUnits = 0;
  if (strength > floorVal && after <= floorVal) {
    routed = true; routBonus = fixture.routBonus;
    ch.cash = Number(ch.cash) + routBonus;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: routBonus, reason: 'world:raid', counterparty: fixture.id });
    await ensureWeeklyBulletinSnapshot(client, ch.account_id, 'cartel_damage');
    await client.query('UPDATE account_persistent SET cartel_damage = cartel_damage + $2 WHERE account_id=$1', [ch.account_id, routBonus]);
    if (crownCartelMatch) {
      await client.query('UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + 2 WHERE account_id=$1', [ch.account_id]);
      if (h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + 2;
    }
    if (SHIPMENT.ROUT_UNITS > 0) {
      const synSteel = hasCartelBreaker(h) ? 1 : 0;
      routUnits = Math.max(1, Math.floor((SHIPMENT.ROUT_UNITS || 2) / 2)) + synSteel;
      ch.shipment = Number(ch.shipment || 0) + routUnits;
    }
    newEnraged = new Date(now.getTime() + WORLD.ENRAGE_MS); // the cartel goes to high alert — harder to raid for a window
    bus.emit('streets', { type: 'world_routed', who: ch.name, npc: fixture.name });
  }
  const soloGangRaidDmg = Math.max(0, Number(loot || 0)) + Math.max(0, Number(routBonus || 0));
  if (soloGangRaidDmg > 0 && liveGang?.id) {
    await client.query(
      'UPDATE gangs SET season_cartel_damage = COALESCE(season_cartel_damage, 0) + $2 WHERE id=$1',
      [liveGang.id, soloGangRaidDmg],
    );
  }
  let frontierClaimed = false;
  if (routed) {
    const hold = await resolveRoutHoldUpdate(client, liveGang, prevHeldGang, prevGarrison);
    if (hold.preserveIncumbent) {
      await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4 WHERE npc_id=$1',
        [fixture.id, after, now, newEnraged]);
    } else {
      frontierClaimed = Boolean(hold.heldGang);
      await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4, held_by_gang=$5, held_since=CASE WHEN held_by_gang=$5 THEN COALESCE(held_since,$6) ELSE $6 END, garrison=$7, tribute_at=CASE WHEN held_by_gang=$5 THEN COALESCE(tribute_at,$8) ELSE $8 END WHERE npc_id=$1',
        [fixture.id, after, now, newEnraged, hold.heldGang, hold.heldGang ? now : null, hold.garrison, hold.heldGang ? now : null]);
      if (hold.seized) bus.emit('streets', { type: 'frontier_seized', gang: liveGang?.name || h.owned.gang?.name, npc: fixture.name });
    }
  } else {
    await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4 WHERE npc_id=$1', [fixture.id, after, now, newEnraged]);
  }
  await h.track(client, ch.account_id, 'world_raid', { npc: fixture.id, success: true, loot, routed });
  if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'worldraid', 1);
  let hotLootDrop: Record<string, unknown> | null = null;
  if (routed) {
    await client.query('SAVEPOINT world_solo_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'world_solo_rout',
        dropChance: 0.40 + seasonActFx('cartelRoutDropBonus'),
        pityDelta: 1 + seasonActFx('cartelRoutPityBonus'),
        minTier: 'uncommon',
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT world_solo_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT world_solo_hl').catch(() => {});
    }
  }
  const materialsGained: Array<{ templateId: string; qty: number }> = [];
  if (ch.account_id) {
    const matOwner = { scope: 'account' as const, id: String(ch.account_id) };
    await grantMaterial(client, matOwner, 'mat:salvage_parts', 1);
    materialsGained.push({ templateId: 'mat:salvage_parts', qty: 1 });
    if (routed) {
      await grantMaterial(client, matOwner, 'mat:wire', 1);
      await grantMaterial(client, matOwner, 'material:hardened_steel', 1);
      materialsGained.push({ templateId: 'mat:wire', qty: 1 }, { templateId: 'material:hardened_steel', qty: 1 });
    }
  }
  const soldier = second ? await soldierResult(client, h, ch, second, { success: true }) : null;
  return {
    ok: true, success: true, npc: fixture.id, outfit: fixture.name, loot, routed, routBonus, routUnits,
    material: routUnits ? SHIPMENT.MATERIAL : null, enraged, frontier: frontierClaimed,
    strengthPct: Math.round(Math.max(0, after) / fixture.max * 100), soldier,
    ...(materialsGained.length ? { materialsGained } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}),
  };
}

// ── STEP THREE — CO-OP CREW RAIDS on the apex outfits (the crew-heist machinery) ──
const staleRaid = (row: DomainValue) => Date.now() - new Date(row.created_at).getTime() > WORLD.COOP_TTL_MS;

async function activeRaidMembership(client: PoolClientLike, characterId: DomainValue) {
  return (await client.query(
    `SELECT m.raid_id FROM world_raid_members m JOIN world_raids r ON r.id = m.raid_id
      WHERE m.character_id=$1 AND r.status='planning' AND r.created_at > $2`,
    [characterId, new Date(Date.now() - WORLD.COOP_TTL_MS)],
  )).rows[0] || null;
}
function gateRaider(ch: CharacterRecord, fixture: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'No raids from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to run an op — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't run an op from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running ops under marshal cover.");
  const planCool = cooling(ch);
  if (planCool) throw new GameError('cooldown', `Your crew needs ${coolWait(planCool)} to regroup before the next hit.`, { cooldownSeconds: planCool });
  if (levelOf(Number(ch.respect)) < fixture.minLvl) throw new GameError('level', `Hitting ${fixture.name} takes level ${fixture.minLvl}.`);
  if (Number(ch.energy) < WORLD.RAID_ENERGY) throw new GameError('energy', `A raid takes ${WORLD.RAID_ENERGY} energy.`);
  if (Number(ch.ammo) < WORLD.RAID_AMMO) throw new GameError('ammo', `Bring at least ${WORLD.RAID_AMMO} rounds.`);
}

export async function planRaid(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanNpcId = rejectNulId(npcId, 'bad_npc', 'No outfit by that name to hit.');
  const fixture = worldNpcOf(cleanNpcId);
  if (!fixture) throw new GameError('bad_npc', 'No outfit by that name to hit.');
  if (!fixture.coop) throw new GameError('solo', `${fixture.name} is a solo hit — no crew needed.`);
  gateRaider(ch, fixture);
  if (await activeRaidMembership(client, ch.id)) throw new GameError('busy', "You're already on a raid.");
  const id = uid();
  await client.query('INSERT INTO world_raids (id, npc_id, leader_character) VALUES ($1,$2,$3)', [id, fixture.id, ch.id]);
  await client.query('INSERT INTO world_raid_members (raid_id, character_id) VALUES ($1,$2)', [id, ch.id]);
  await h.track(client, ch.account_id, 'world_raid_plan', { npc: fixture.id });
  return { ok: true, op: 'raid', id, npc: fixture.id, name: fixture.name, crewMin: WORLD.COOP_MIN, crewMax: WORLD.COOP_MAX_CREW };
}

export async function joinRaid(ch: CharacterRecord, raidId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanRaidId = rejectNulId(raidId, 'no_raid', 'That raid is gone.');
  const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
  if (!row) throw new GameError('no_raid', 'That raid is gone.');
  if (staleRaid(row)) throw new GameError('stale', 'That plan went cold.');
  const fixture: DomainValue = worldNpcOf(row.npc_id);
  gateRaider(ch, fixture);
  if (await activeRaidMembership(client, ch.id)) throw new GameError('busy', "You're already on a raid.");
  const crew = (await client.query('SELECT 1 FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows.length;
  if (crew >= WORLD.COOP_MAX_CREW) throw new GameError('full', 'The crew is set.');
  await client.query('INSERT INTO world_raid_members (raid_id, character_id) VALUES ($1,$2)', [cleanRaidId, ch.id]);
  await h.track(client, ch.account_id, 'world_raid_join', { npc: fixture.id });
  return { ok: true, op: 'raid', id: cleanRaidId, npc: fixture.id, name: fixture.name, outfit: fixture.name, crew: crew + 1, crewMax: WORLD.COOP_MAX_CREW };
}

export async function hireRaid(ch: CharacterRecord, raidId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (WORLD.HIRE_MAX <= 0) throw new GameError('no_hire', 'The outfits want real crews.');
  if (jailed(ch)) throw new GameError('jailed', 'No hiring guns from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to hire guns — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't hire guns from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running ops under marshal cover.");
  const cleanRaidId = rejectNulId(raidId, 'no_raid', 'That raid is gone.');
  const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
  if (!row) throw new GameError('no_raid', 'That raid is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader hires the guns.');
  if (staleRaid(row)) throw new GameError('stale', 'That plan went cold.');
  const fixture: DomainValue = worldNpcOf(row.npc_id);
  const members = (await client.query('SELECT hired FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows;
  if (members.length >= WORLD.COOP_MAX_CREW) throw new GameError('full', 'The crew is set.');
  const hiredCount = members.filter((m: DomainValue) => m.hired).length;
  if (hiredCount >= WORLD.HIRE_MAX)
    throw new GameError('hire_capped', `${fixture.name} takes at most ${WORLD.HIRE_MAX} hired gun${WORLD.HIRE_MAX === 1 ? '' : 's'} — the rest are real bodies.`);
  if (Number(ch.cash) < WORLD.HIRE_FEE) throw new GameError('cash', `A gun wants ${usd(WORLD.HIRE_FEE)} up front — tools and their silence.`);
  const lock = 'FOR UPDATE SKIP LOCKED';
  const minRespect = PACING.LEVEL_DIVISOR * (fixture.minLvl - 1) ** 2;
  const freshCutoff = new Date(Date.now() - WORLD.COOP_TTL_MS);
  const freeQ = (extra: DomainValue, params: DomainValue) => client.query(
    `SELECT id FROM characters WHERE is_npc AND alive
       AND (jail_until IS NULL OR jail_until < now())
       AND (hosp_until IS NULL OR hosp_until < now())
       AND (safe_until IS NULL OR safe_until < now())
       AND (witpro_until IS NULL OR witpro_until < now())
       AND respect >= $${params.length + 1}
       AND id NOT IN (SELECT victim_id FROM bleed_outs WHERE status='bleeding')
       AND id NOT IN (SELECT m.character_id FROM world_raid_members m
                        JOIN world_raids r2 ON r2.id = m.raid_id WHERE r2.status='planning' AND r2.created_at > $${params.length + 2})
       ${extra} ORDER BY id LIMIT 1 ${lock}`, [...params, minRespect, freshCutoff]);
  const free = (await freeQ('AND loc = $1', [ch.loc])).rows[0] || (await freeQ('', [])).rows[0];
  if (!free) throw new GameError('no_gun', 'Nobody on the street will take a run at that outfit right now.');
  ch.cash = Number(ch.cash) - WORLD.HIRE_FEE;
  await client.query('INSERT INTO world_raid_members (raid_id, character_id, hired) VALUES ($1,$2,true)', [cleanRaidId, free.id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -WORLD.HIRE_FEE, reason: 'world:hire' });
  await h.track(client, ch.account_id, 'world_raid_hire', { npc: fixture.id });
  return { ok: true, id: cleanRaidId, npc: fixture.id, outfit: fixture.name, name: fixture.name, hired: true, fee: WORLD.HIRE_FEE, crew: members.length + 1, crewMax: WORLD.COOP_MAX_CREW };
}

export async function dismissGun(ch: CharacterRecord, raidId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dismissing hired guns from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to dismiss guns — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't manage a raid crew from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no managing raid crews under marshal cover.");
  const cleanRaidId = rejectNulId(raidId, 'no_raid', 'That raid is gone.');
  const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
  if (!row) throw new GameError('no_raid', 'That raid is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader sends the crew home.');
  if (staleRaid(row)) throw new GameError('stale', 'That plan went cold.');
  const fixture: DomainValue = worldNpcOf(row.npc_id);
  const minRespect = fixture ? PACING.LEVEL_DIVISOR * (fixture.minLvl - 1) ** 2 : 0;
  const gun = (await client.query(
    `SELECT m.character_id
       FROM world_raid_members m
       LEFT JOIN characters c ON c.id = m.character_id
      WHERE m.raid_id=$1 AND m.hired
      ORDER BY (
        c.id IS NULL OR NOT c.alive
        OR (c.jail_until IS NOT NULL AND c.jail_until > now())
        OR (c.hosp_until IS NOT NULL AND c.hosp_until > now())
        OR (c.safe_until IS NOT NULL AND c.safe_until > now())
        OR (c.witpro_until IS NOT NULL AND c.witpro_until > now())
        OR COALESCE(c.respect, 0) < $2
        OR EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = m.character_id AND bo.status = 'bleeding')
      ) DESC, m.character_id ASC
      LIMIT 1`,
    [cleanRaidId, minRespect],
  )).rows[0];
  if (!gun) throw new GameError('no_gun', 'No hired guns on this crew to send home.');
  await client.query('DELETE FROM world_raid_members WHERE raid_id=$1 AND character_id=$2', [cleanRaidId, gun.character_id]);
  const crew = Number((await client.query('SELECT COUNT(*) n FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows[0].n);
  return { ok: true, id: cleanRaidId, dismissed: true, crew, crewMax: WORLD.COOP_MAX_CREW, fee: WORLD.HIRE_FEE, refunded: 0 };
}

export async function leaveRaid(ch: CharacterRecord, raidId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanRaidId = rejectNulId(raidId, 'no_raid', 'That raid is gone.');
  const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
  if (!row) throw new GameError('no_raid', 'That raid is gone.');
  const mine = (await client.query('SELECT 1 FROM world_raid_members WHERE raid_id=$1 AND character_id=$2', [cleanRaidId, ch.id])).rows[0];
  if (!mine) throw new GameError('not_crew', "You're not on that raid.");
  if (row.leader_character === ch.id) {
    await client.query("UPDATE world_raids SET status='abandoned' WHERE id=$1", [cleanRaidId]);
    await client.query('DELETE FROM world_raid_members WHERE raid_id=$1', [cleanRaidId]);
    return { ok: true, op: 'raid', disbanded: true };
  }
  await client.query('DELETE FROM world_raid_members WHERE raid_id=$1 AND character_id=$2', [cleanRaidId, ch.id]);
  return { ok: true, op: 'raid', left: true };
}

export async function executeRaid(
  ch: CharacterRecord,
  raidId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedMemberIds: readonly string[] | null = null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No raids from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in any shape to run an op — see the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't run an op from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no running ops under marshal cover.");
  const cleanRaidId = rejectNulId(raidId, 'no_raid', 'That raid is gone.');
  const others: DomainRow = {};
  let fixture: DomainValue;
  let memberRows: Array<Record<string, unknown>>;
  let members: string[];
  if (Array.isArray(prelockedMemberIds)) {
    const prelockedSet = new Set(prelockedMemberIds.map(String));
    const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
    if (!row) throw new GameError('no_raid', 'That raid is gone.');
    if (row.leader_character !== ch.id) throw new GameError('not_leader', 'The leader calls the go.');
    if (staleRaid(row)) throw new GameError('stale', 'That plan went cold — walk away and start fresh.');
    fixture = worldNpcOf(row.npc_id);
    memberRows = (await client.query('SELECT character_id, hired FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows;
    members = memberRows.map((r) => String(r.character_id));
    if (members.some((id) => !prelockedSet.has(id))) {
      throw new GameError('crew_changed', 'The crew shifted under you — call the go again.');
    }
    for (const id of members.filter((id) => id !== String(ch.id)).sort()) {
      const r = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
      if (!r) throw new GameError('crew_not_ready', 'One of the crew is in the ground. Recrew.');
      others[id] = r;
    }
  } else {
    const pre = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning'", [cleanRaidId])).rows[0];
    if (!pre) throw new GameError('no_raid', 'That raid is gone.');
    if (pre.leader_character !== ch.id) throw new GameError('not_leader', 'The leader calls the go.');
    if (staleRaid(pre)) throw new GameError('stale', 'That plan went cold — walk away and start fresh.');
    fixture = worldNpcOf(pre.npc_id);
    const preIds: string[] = (await client.query('SELECT character_id FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows.map((r: Record<string, unknown>) => String(r.character_id));
    for (const id of preIds.filter((id) => id !== String(ch.id)).sort()) {
      const r = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
      if (!r) throw new GameError('crew_not_ready', 'One of the crew is in the ground. Recrew.');
      others[id] = r;
    }
    const row = (await client.query("SELECT * FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [cleanRaidId])).rows[0];
    if (!row) throw new GameError('no_raid', 'That raid is gone.');
    memberRows = (await client.query('SELECT character_id, hired FROM world_raid_members WHERE raid_id=$1', [cleanRaidId])).rows;
    members = memberRows.map((r) => String(r.character_id));
    if (members.slice().sort().join() !== [...preIds].sort().join()) throw new GameError('crew_changed', 'The crew shifted under you — call the go again.');
  }
  const hiredIds = new Set(memberRows.filter((r) => Boolean(r.hired)).map((r) => String(r.character_id)));
  if (members.length < WORLD.COOP_MIN) throw new GameError('crew_short', `A raid on ${fixture.name} needs at least ${WORLD.COOP_MIN} — you have ${members.length}.`);
  const crewRows = [ch, ...Object.values(others)];
  const crewIds = crewRows.map((m: DomainValue) => m.id);
  const bleedIn = crewIds.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
  const bleedingCrew = (await client.query(
    `SELECT victim_id FROM bleed_outs WHERE victim_id IN (${bleedIn}) AND status='bleeding' LIMIT 1`,
    crewIds,
  )).rows[0];
  if (bleedingCrew) {
    throw new GameError('crew_not_ready', 'Someone on the crew is bleeding out on the pavement — patch them up or recrew.');
  }
  const crewPowerContexts: Record<string, { owned: Record<string, unknown> }> = { [ch.id]: h as { owned: Record<string, unknown> } };
  for (const m of crewRows) {
    if (m.id === ch.id) continue;
    const mOwned = await loadOwned(client, m);
    crewPowerContexts[m.id] = { owned: mOwned as Record<string, unknown> };
    if (!hiredIds.has(m.id) && Number(m.energy) < WORLD.RAID_ENERGY && m.account_id) {
      const mAcct = (await client.query(
        'SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE',
        [m.account_id],
      )).rows[0];
      if (mAcct) {
        const origOmr = Number(mAcct.omr || 0);
        const origUnbonding = Number(mAcct.unbonding || 0);
        await accrueAndLedger(client, m, mAcct, mOwned);
        await persistCharacter(client, m);
        await persistKitchen(client, m, mOwned);
        if (Number(mAcct.omr || 0) !== origOmr || Number(mAcct.unbonding || 0) !== origUnbonding) {
          await persistAccount(client, m.account_id, mAcct);
        }
      }
    }
  }
  const checkNow = Date.now();
  for (const m of crewRows) {
    const sleeping = !hiredIds.has(m.id) && m.id !== ch.id && Boolean(m.sleep_until && new Date(m.sleep_until).getTime() > checkNow);
    if (jailed(m) || hospitalized(m) || safeHoused(m) || witproActive(m) || sleeping || (!hiredIds.has(m.id) && m.id !== ch.id && cooling(m)))
      throw new GameError('crew_not_ready', 'The whole crew shows up clean, healthy, rested, and OUT of hiding — or nobody goes.');
    if (levelOf(Number(m.respect)) < fixture.minLvl) throw new GameError('crew_not_ready', `Every raider needs level ${fixture.minLvl} for ${fixture.name}.`);
    if (!hiredIds.has(m.id) && (Number(m.energy) < WORLD.RAID_ENERGY || Number(m.ammo) < WORLD.RAID_AMMO))
      throw new GameError('crew_not_ready', 'Every raider brings the energy and the rounds.');
  }
  const goRaidCool = cooling(ch);
  if (goRaidCool) throw new GameError('cooldown', `Your next raid lines up in ${coolWait(goRaidCool)}.`, { cooldownSeconds: goRaidCool });

  const now = new Date();
  const patrol = cityHourOf(now.getTime()).patrol;
  const liveGang = await verifiedLiveGang(client, h.owned.gangId, ch.id);
  const { strength, enragedUntil, heldByGang: prevHeldGang, garrison: prevGarrison } = await currentStrength(client, fixture, now); // regened + row-locked (singleton, last)
  const enraged = enragedNow(enragedUntil, now);
  await client.query("UPDATE world_raids SET status='done' WHERE id=$1", [cleanRaidId]);

  const cd = new Date(now.getTime() + WORLD.RAID_CD_MS);
  const setMember = async (id: DomainValue, cols: DomainValue, params: DomainValue) => client.query(`UPDATE characters SET ${cols} WHERE id=$1`, [id, ...params]);
  for (const m of crewRows) {
    if (hiredIds.has(m.id)) continue; // a hired gun paid up front (the HIRE_FEE) — no energy/ammo/heat/cooldown
    if (m.id === ch.id) { ch.energy = Number(ch.energy) - WORLD.RAID_ENERGY; ch.ammo = Number(ch.ammo) - WORLD.RAID_AMMO; ch.heat = Math.min(100, Number(ch.heat || 0) + WORLD.RAID_HEAT); ch.world_raid_at = cd; }
    else await setMember(m.id, 'energy=$2, ammo=$3, heat=$4, world_raid_at=$5',
      [Number(m.energy) - WORLD.RAID_ENERGY, Number(m.ammo) - WORLD.RAID_AMMO, Math.min(100, Number(m.heat || 0) + WORLD.RAID_HEAT), cd]);
    await h.ledger(client, { characterId: m.id, currency: 'ammo', amount: -WORLD.RAID_AMMO, reason: 'world:raid' });
  }

  const sumPower = crewRows.reduce((a: number, m: CharacterRecord) => a + raiderPower(m, crewPowerContexts[m.id] || null), 0);
  const def = fixture.def * (patrol ? 1 : LIVING.NIGHT_RAID_MULT) + (enraged ? WORLD.ENRAGE_DEF : 0) + (risingNow(fixture) ? WORLD.UPRISING.DEF + seasonActFx('uprisingDefBonus') : 0);
  const p = process.env.WORLD_RAID_P != null ? Number(process.env.WORLD_RAID_P)
    : Math.max(0.1, Math.min(WORLD.COOP_MAX_P, fixture.base + (sumPower - def) / WORLD.COOP_SCALE));
  const roll = Math.random();
  await h.rngLog(client, ch.id, `world:coop:${fixture.id}`, roll, `${roll < p ? 'raid' : 'repelled'} (crew ${crewRows.length})`);

  if (roll >= p) {
    const hospTo = new Date(now.getTime() + WORLD.FAIL_HOSP_MS);
    for (const m of crewRows) {
      if (hiredIds.has(m.id)) continue;
      if (m.id === ch.id) ch.hosp_until = hospTo;
      else { await setMember(m.id, 'hosp_until=$2', [hospTo]); await h.notify(client, m.id, 'world_raid_fail', { npc: fixture.name }); }
    }
    await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3 WHERE npc_id=$1', [fixture.id, strength, now]);
    await h.track(client, ch.account_id, 'world_raid', { npc: fixture.id, success: false, crew: crewRows.length });
    return { ok: true, success: false, npc: fixture.id, outfit: fixture.name, crew: crewRows.length, hospSeconds: Math.round(WORLD.FAIL_HOSP_MS / 1000) };
  }

  let pot = Math.min(Math.floor(strength * WORLD.GRAB_BPS / 10000), WORLD.GRAB_MAX, Math.floor(strength));
  const after = strength - pot;
  const floorVal = fixture.max * WORLD.ROUT_FLOOR_BPS / 10000;
  let routed = false, newEnraged = enragedUntil;
  if (strength > floorVal && after <= floorVal) { routed = true; pot += fixture.routBonus; newEnraged = new Date(now.getTime() + WORLD.ENRAGE_MS); }

  const realCrew = crewRows.filter((m: DomainValue) => !hiredIds.has(m.id));
  const unit = pot / (WORLD.COOP_LEADER_WEIGHT + (realCrew.length - 1));
  const shares: DomainRow = {};
  for (const m of realCrew) shares[m.id] = Math.floor(unit * (m.id === ch.id ? WORLD.COOP_LEADER_WEIGHT : 1));
  for (const m of realCrew) {
    const share = shares[m.id];
    if (m.id === ch.id) ch.cash = Number(ch.cash) + share;
    else { await setMember(m.id, 'cash=$2', [Number(m.cash) + share]); await h.notify(client, m.id, 'world_raid_score', { npc: fixture.name, share, routed }); }
    if (share > 0) {
      await h.ledger(client, { characterId: m.id, currency: 'cash', amount: share, reason: 'world:raid', counterparty: fixture.id });
    }
  }
  const escCoop = await import('./season.ts').then((m) => m.activeCrownEscalation(client)).catch(() => null);
  const crownCoopMatch = Boolean(escCoop?.active && escCoop.cartelTarget?.npcId === fixture.id);
  const dmgUpdates = [...realCrew]
    .filter((m: DomainValue) => shares[m.id] > 0 && m.account_id)
    .sort((a: DomainValue, b: DomainValue) => String(a.account_id).localeCompare(String(b.account_id)));
  for (const m of dmgUpdates) {
    await ensureWeeklyBulletinSnapshot(client, m.account_id, 'cartel_damage');
    await client.query('UPDATE account_persistent SET cartel_damage = cartel_damage + $2 WHERE account_id=$1', [m.account_id, shares[m.id]]);
    if (crownCoopMatch) {
      const prestigeGain = routed ? 3 : 1;
      await client.query('UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1', [m.account_id, prestigeGain]);
      if (m.id === ch.id && h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + prestigeGain;
    }
  }
  const routUnits: DomainRow = {};
  if (routed && SHIPMENT.ROUT_UNITS > 0) {
    const totalRoutUnits = SHIPMENT.ROUT_UNITS
      + (realCrew.some((m: CharacterRecord) => hasCartelBreaker(crewPowerContexts[m.id] || null)) ? 1 : 0);
    for (let i = 0; i < totalRoutUnits; i++) {
      const m = realCrew[i % realCrew.length];
      routUnits[m.id] = (routUnits[m.id] || 0) + 1;
    }
    for (const m of realCrew) {
      const units = routUnits[m.id] || 0;
      if (!units) continue;
      if (m.id === ch.id) ch.shipment = Number(ch.shipment || 0) + units;
      else {
        await setMember(m.id, 'shipment=$2', [Number(m.shipment || 0) + units]);
        await h.notify(client, m.id, 'world_raid_material', { npc: fixture.name, units, material: SHIPMENT.MATERIAL });
      }
    }
  }

  let frontierClaimed = false;
  const crewGangRaidDmg = Math.max(0, Math.floor(Number(pot || 0)));
  if (crewGangRaidDmg > 0 && liveGang?.id) {
    await client.query(
      'UPDATE gangs SET season_cartel_damage = COALESCE(season_cartel_damage, 0) + $2 WHERE id=$1',
      [liveGang.id, crewGangRaidDmg],
    );
  }
  if (routed) {
    const hold = await resolveRoutHoldUpdate(client, liveGang, prevHeldGang, prevGarrison);
    if (hold.preserveIncumbent) {
      await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4 WHERE npc_id=$1',
        [fixture.id, after, now, newEnraged]);
      bus.emit('streets', { type: 'world_routed', who: ch.name, npc: fixture.name, crew: crewRows.length });
    } else {
      frontierClaimed = Boolean(hold.heldGang);
      await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4, held_by_gang=$5, held_since=CASE WHEN held_by_gang=$5 THEN COALESCE(held_since,$6) ELSE $6 END, garrison=$7, tribute_at=CASE WHEN held_by_gang=$5 THEN COALESCE(tribute_at,$8) ELSE $8 END WHERE npc_id=$1',
        [fixture.id, after, now, newEnraged, hold.heldGang, hold.heldGang ? now : null, hold.garrison, hold.heldGang ? now : null]);
      bus.emit('streets', { type: 'world_routed', who: ch.name, npc: fixture.name, crew: crewRows.length });
      if (hold.seized) bus.emit('streets', { type: 'frontier_seized', gang: liveGang?.name || h.owned.gang?.name, npc: fixture.name });
    }
  } else {
    await client.query('UPDATE world_npcs SET strength=$2, strength_at=$3, enraged_until=$4 WHERE npc_id=$1', [fixture.id, after, now, newEnraged]);
  }
  let leaderHotLoot: Record<string, unknown> | null = null;
  const leaderMaterialsGained: Array<{ templateId: string; qty: number }> = [];
  const sortedRealCrew = [...realCrew].sort((a: CharacterRecord, b: CharacterRecord) => String(a.id).localeCompare(String(b.id)));
  for (const m of sortedRealCrew) {
    if (h.bumpDaily) await h.bumpDaily(client, m.id, 'worldraid', 1);
    if (m.account_id) {
      const mOwner = { scope: 'account' as const, id: String(m.account_id) };
      await grantMaterial(client, mOwner, 'mat:salvage_parts', 1);
      if (routed) {
        await grantMaterial(client, mOwner, 'mat:wire', 1);
        await grantMaterial(client, mOwner, 'material:hardened_steel', 1);
      }
      if (m.id === ch.id) {
        leaderMaterialsGained.push({ templateId: 'mat:salvage_parts', qty: 1 });
        if (routed) {
          leaderMaterialsGained.push({ templateId: 'mat:wire', qty: 1 }, { templateId: 'material:hardened_steel', qty: 1 });
        }
      }
    }
    await client.query('SAVEPOINT world_coop_hl');
    try {
      const mIsHuman = m.id === ch.id
        ? !h.acct?.agent_flag
        : !(await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [m.account_id])).rows[0]?.agent_flag;
      const hl = await rollActivityHotLoot(client, m.id === ch.id ? h : null, m, {
        source: routed ? 'world_coop_rout' : 'world_coop_raid',
        dropChance: (routed ? 0.55 : 0.30) + (routed ? seasonActFx('cartelRoutDropBonus') : 0),
        pityDelta: 1 + (routed ? seasonActFx('cartelRoutPityBonus') : 0),
        minTier: routed ? 'uncommon' : null,
        isHuman: mIsHuman,
      });
      if (m.id === ch.id) {
        leaderHotLoot = hl.drop;
      } else if (hl.drop) {
        await h.notify(client, m.id, 'world_raid_hot_loot', { npc: fixture.name, item: hl.drop.name, tier: hl.drop.tier });
      }
      await client.query('RELEASE SAVEPOINT world_coop_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT world_coop_hl').catch(() => {});
    }
  }
  await h.track(client, ch.account_id, 'world_raid', { npc: fixture.id, success: true, pot, routed, crew: crewRows.length });
  return { ok: true, success: true, npc: fixture.id, outfit: fixture.name, crew: crewRows.length, pot, share: shares[ch.id], routed,
    routUnits: routUnits[ch.id] || 0, material: routUnits[ch.id] ? SHIPMENT.MATERIAL : null,
    frontier: frontierClaimed, strengthPct: Math.round(Math.max(0, after) / fixture.max * 100),
    ...(leaderMaterialsGained.length ? { materialsGained: leaderMaterialsGained } : {}),
    ...(leaderHotLoot ? { hotLootDrop: leaderHotLoot } : {}) };
}

export async function sweepStaleRaids(pool: DbPool) {
  const stale = (await pool.query(
    "SELECT id FROM world_raids WHERE status='planning' AND created_at < $1",
    [new Date(Date.now() - WORLD.COOP_TTL_MS)])).rows;
  let swept = 0;
  for (const { id } of stale) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query("SELECT id FROM world_raids WHERE id=$1 AND status='planning' FOR UPDATE", [id])).rows[0];
      if (row) {
        await client.query("UPDATE world_raids SET status='abandoned' WHERE id=$1", [id]);
        await client.query('DELETE FROM world_raid_members WHERE raid_id=$1', [id]);
        swept++;
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepStaleRaids]', id, e?.code || e?.message || e); } finally { client.release(); }
  }
  return { swept };
}

export async function releaseFrontierHolds(client: PoolClientLike, gangId: DomainValue) {
  await client.query('UPDATE world_npcs SET held_by_gang=NULL, held_since=NULL, garrison=0, tribute_at=NULL WHERE held_by_gang=$1', [gangId]);
  const familyScopeId = `family:${String(gangId || '')}`;
  await client.query('DELETE FROM ux_crew_planning WHERE crew_id=$1', [familyScopeId]);
  await client.query('DELETE FROM ux_crew_community WHERE crew_id=$1', [familyScopeId]);
}

// ── STEP FOUR — THE FRONTIER MADE REAL (productive + contestable outposts) ──
export async function collectFrontier(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (jailed(ch)) throw new GameError('jailed', 'No collecting frontier tribute from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'The runners report to a man on the street, not a ghost — collection waits until you surface.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — collection waits until you leave marshal cover.");
  const now = new Date();
  const g = (await client.query('SELECT treasury FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'Your family no longer exists.');
  const liveMember = (await client.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id])).rows[0];
  if (!liveMember) throw new GameError('no_gang', "You're not in a family.");
  const held = (await client.query('SELECT npc_id, tribute_at FROM world_npcs WHERE held_by_gang=$1 FOR UPDATE', [h.owned.gangId])).rows;
  let total = 0; const collected: DomainValue[] = [];
  for (const r of held) {
    const fixture = worldNpcOf(r.npc_id);
    if (!fixture) continue;
    if (risingNow(fixture)) continue; // step six: a rebelling vassal pays no tribute — wait out the uprising (the clock keeps running, capped)
    const owed = frontierTribute(fixture, r.tribute_at, now.getTime());
    if (owed > 0) {
      total += owed;
      collected.push({ npc: r.npc_id, name: fixture.name, tribute: owed });
      await client.query('UPDATE world_npcs SET tribute_at=$2 WHERE npc_id=$1', [r.npc_id, now]);
    }
  }
  if (total <= 0) return { ok: true, collect: 'frontier', collected: 0, outposts: held.length };
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [h.owned.gangId, total]);
  await h.ledger(client, { currency: 'cash', amount: total, reason: 'world:tribute', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + total;
  return { ok: true, collect: 'frontier', collected: total, tributes: collected };
}

export async function invadeOutpost(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss marches on the frontier.');
  if (jailed(ch)) throw new GameError('jailed', 'No marching on the frontier from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't march on the frontier from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no marching on the frontier.");
  const cleanNpcId = rejectNulId(npcId, 'bad_npc', 'No outfit by that name.');
  const fixture = worldNpcOf(cleanNpcId);
  if (!fixture) throw new GameError('bad_npc', 'No outfit by that name.');
  if (levelOf(Number(ch.respect)) < fixture.minLvl) throw new GameError('level', `Holding ${fixture.name}'s turf takes level ${fixture.minLvl}.`);
  const g = (await client.query('SELECT treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'Your family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not march on player frontier outposts.');
  const liveRole = (await client.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id])).rows[0]?.role;
  if (liveRole !== 'boss' && liveRole !== 'underboss') throw new GameError('rank', 'Only the boss or underboss marches on the frontier.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const row = (await client.query('SELECT held_by_gang, garrison FROM world_npcs WHERE npc_id=$1 FOR UPDATE', [cleanNpcId])).rows[0];
  if (!row || !row.held_by_gang) throw new GameError('unheld', `Nobody holds ${fixture.name} — rout it to take the turf.`);
  if (row.held_by_gang === h.owned.gangId) throw new GameError('held', 'Your family already holds that outpost.');
  if (row.held_by_gang && h.owned.gangId && row.held_by_gang !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, row.held_by_gang)) {
    throw new GameError('pact', 'A sworn family treaty bars invading their frontier outpost — break the pact first.');
  }
  const cost = invadeCost(row.garrison, fixture.max);
  if (Number(g.treasury) < cost) throw new GameError('treasury', `Marching on ${fixture.name} takes ${usd(cost)} from the treasury.`);
  const now = new Date();
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, cost]);
  await client.query('UPDATE world_npcs SET held_by_gang=$2, held_since=$3, garrison=$4, tribute_at=$3 WHERE npc_id=$1',
    [cleanNpcId, h.owned.gangId, now, cost]);
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'world:invade', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  bus.emit('streets', { type: 'frontier_seized', gang: h.owned.gang?.name, npc: fixture.name });
  return { ok: true, npc: cleanNpcId, name: fixture.name, cost, garrison: cost };
}

// ── STEP SIX — THE UPRISING (the world pushes back) ──
export async function reinforceOutpost(ch: CharacterRecord, npcId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss funds the garrison.');
  if (jailed(ch)) throw new GameError('jailed', 'No reinforcing the frontier from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't reinforce the frontier from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no reinforcing the frontier.");
  const cleanNpcId = rejectNulId(npcId, 'bad_npc', 'No outfit by that name.');
  const fixture = worldNpcOf(cleanNpcId);
  if (!fixture) throw new GameError('bad_npc', 'No outfit by that name.');
  const amt = parseStrictInt(amount, 'amount', `Reinforcing the garrison takes a whole dollar amount of at least ${usd(WORLD.UPRISING.REINFORCE_MIN)}.`);
  if (amt < WORLD.UPRISING.REINFORCE_MIN) throw new GameError('amount', `Reinforcing the garrison takes at least ${usd(WORLD.UPRISING.REINFORCE_MIN)}.`);
  const g = (await client.query('SELECT treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'Your family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not reinforce player frontier outposts.');
  const liveRole = (await client.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id])).rows[0]?.role;
  if (liveRole !== 'boss' && liveRole !== 'underboss') throw new GameError('rank', 'Only the boss or underboss funds the garrison.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const row = (await client.query('SELECT held_by_gang, garrison FROM world_npcs WHERE npc_id=$1 FOR UPDATE', [cleanNpcId])).rows[0];
  if (!row || row.held_by_gang !== h.owned.gangId) throw new GameError('not_held', "Your family doesn't hold that outpost.");
  if (Number(g.treasury) < amt) throw new GameError('treasury', `That's more than the treasury holds.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, amt]);
  const garrison = Math.floor(Number(row.garrison || 0)) + amt;
  await client.query('UPDATE world_npcs SET garrison=$2 WHERE npc_id=$1', [cleanNpcId, garrison]);
  await h.ledger(client, { currency: 'cash', amount: -amt, reason: 'world:reinforce', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - amt;
  return { ok: true, npc: cleanNpcId, name: fixture.name, spent: amt, garrison };
}

export async function resolveUprising(client: PoolClientLike, day: DomainValue, npcId: DomainValue) {
  const homeDistrict = Object.entries(WORLD.OCCUPATION || {}).find(([, id]: DomainValue) => id === npcId)?.[0] || null;
  const d = homeDistrict
    ? (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [homeDistrict])).rows[0] || null
    : null;
  const u = (await client.query("SELECT status FROM world_uprisings WHERE day=$1 FOR UPDATE", [day])).rows[0];
  if (!u || u.status !== 'active') return null; // already resolved (idempotent)
  const fixture = worldNpcOf(npcId);
  let outcome = 'quiet';
  if (fixture) {
    const row = (await client.query('SELECT held_by_gang, garrison, strength, strength_at FROM world_npcs WHERE npc_id=$1 FOR UPDATE', [npcId])).rows[0];
    if (row?.held_by_gang) {
      const hrs = Math.max(0, (Date.now() - new Date(row.strength_at).getTime()) / 3600000);
      const strength = Math.min(fixture.max, Number(row.strength) + fixture.regenPerHr * hrs);
      const frac = Math.max(0, Math.min(1, strength / fixture.max));
      const need = Math.floor(fixture.max * WORLD.UPRISING.THRESHOLD_BPS / 10000 * frac);
      const broke = process.env.WORLD_UPRISING_FORCE != null
        ? process.env.WORLD_UPRISING_FORCE === 'break'
        : Number(row.garrison || 0) < need;
      if (broke) {
        await client.query('UPDATE world_npcs SET held_by_gang=NULL, held_since=NULL, garrison=0, tribute_at=NULL WHERE npc_id=$1', [npcId]);
        if (d) {
          if (!d.holder_gang && !d.npc_holder) {
            await client.query('UPDATE districts SET npc_holder=$2 WHERE id=$1', [d.id, npcId]);
          } else if (d.holder_gang) {
            const nextGarrison = Math.max(Number(M3.SEIZE_BASE), Math.floor(Number(d.garrison || 0) * 0.85));
            await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [d.id, nextGarrison]);
          }
        }
        outcome = 'broke_free';
        bus.emit('streets', { type: 'uprising_broke_free', npc: fixture.name });
      } else {
        outcome = 'repelled';
        bus.emit('streets', { type: 'uprising_repelled', npc: fixture.name });
      }
    }
  }
  await client.query("UPDATE world_uprisings SET status='resolved' WHERE day=$1", [day]);
  return { day, npc: npcId, outcome };
}

export async function sweepUprisings(pool: DbPool) {
  const today = dayOf();
  const up = cartelUprisingOf(today);
  if (up) {
    try { await pool.query("INSERT INTO world_uprisings (day, npc_id, status) VALUES ($1,$2,'active')", [today, up.id]); }
    catch (e: DomainValue) { if (e?.code !== '23505') throw e; } // already materialized this day
  }
  const due = (await pool.query("SELECT day, npc_id FROM world_uprisings WHERE day < $1 AND status='active' ORDER BY day", [today])).rows;
  let resolved = 0;
  for (const u of due) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await resolveUprising(client, Number(u.day), u.npc_id); await client.query('COMMIT'); resolved++; }
    catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error(`uprising sweep failed (day ${u.day}, ${u.npc_id}):`, e?.message || e); } // transient → next tick retries; a persistent failure is logged (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { resolved, active: up ? up.id : null };
}

export async function abandonRaidsAtDeath(client: PoolClientLike, characterId: DomainValue) {
  await client.query("UPDATE world_raids SET status='abandoned' WHERE leader_character=$1 AND status='planning'", [characterId]);
  await client.query(
    "DELETE FROM world_raid_members WHERE raid_id IN (SELECT id FROM world_raids WHERE leader_character=$1 AND status='abandoned')", [characterId]);
}
