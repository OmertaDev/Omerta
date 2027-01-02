import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from '../types.ts';
// Violence — jumps, the search, the shot, NPC hits, the hunter, and busting.
import { GameError, assertStreetActor, bumpFamilyTask, bus, effectiveStat, ledger, notify, track, loadOwned, skillMult, npcMult, npcTier, bumpStanding, bumpMastery, masteryFx, trunkCap, gainRespect, bumpCrewObjective, hunterSearchMs, persistAccountFields, ESTATE_ACCOUNT_FIELDS, persistCharacter, persistKitchen, persistAccount, accrueAndLedger, rngLog, bumpDaily, withTwoCharacters } from '../game.ts';
import { rollActivityHotLoot } from '../hotloot.ts';
import { M3, CONSTANTS, LOAN, levelOf, effectiveLevelOf, rankIdxOf, cityEventOf, dayOf, btkOf, gunObjOf, gunConcealOf, vestMultOf, fleetValue, npcHitmanOf, VENDETTA, feudTierOf, bloodlineDoctrineOf, COMMISSION, SKILLS, UNDERWORLD, LAW, PORT, witproActive, penSafe, inHole, HONOR, HEIST_LOOT_RATE, BUSINESSES, seasonModOf, MAX_REVIVES_PER_SEASON, pathFx, RIVALS, carVal, carOf, boatOf, gearOf, SHIPMENT, usd , districtName, bustSpentToday, bustAttemptsLeft, bustRefillSeconds , coolLeft, coolWait, SLEEP_WINDOW, crewRankOf, safehouseSpentToday, safehouseLeftMs, safehouseRefillSeconds, endgameMilestonesOf, dynastyCrownPerksOf, statPerksOf, goodMinLevelOf, jumpStealCapOf } from '../rules.ts';
import { activeDecree, activeOrdinance } from '../commission.ts';
import { pactActive } from '../diplomacy.ts';
import { refundOpenAuctionBidsAtDeath } from '../auction.ts';
import { bumpHonor } from '../honor.ts';
import { recordRival, revengeOwed, revengeWindowOpen } from '../rivals.ts';
import { rescueQuote } from '../rescue-quote.ts';
import { settleFirstBlood } from '../firstblood.ts';   // THE AHA MOMENT — settle the scripted first rival
import { alertMentor } from '../mentor.ts';
import { logCarCollect } from '../collection.ts';
import { assertKnownExcludingOwnBounty, awardHitmanRep, claimBounty, postBounty, postFamilyContract, refundPot } from './contracts.ts';
import { detachFreedInmateFromBreaks } from '../pen.ts';
import { bodyguardAbsorbs } from './defense.ts';
import { bearGrudges, cancelQueuedWithdrawalsAtDeath, collectVictimDeathExternalCharIds, preLockVictimDeathCharacters, runEstate } from './estate.ts';
import { reservedBoxingFighterIds } from '../boxing.ts';
import { estateBonusesOf } from '../estate.ts';
import { recordTurfMomentum } from './gangs.ts';
import { gangsAtWar, hospitalized, isBleedingOut, isWanted, jailed, now, rand, rookieShielded, safeHoused, sleepWindowActive, warActive } from './shared.ts';
import { activeGuardSoldier } from '../soldiers.ts';
import { checkpointCasinoRakeback } from '../casinorakeback.ts';
import { marriedPartnerAccount } from '../dynasty.ts';
import { isCarInOpenGrandPrix } from '../races.ts';
import { takeAccountDailyClaim } from '../accountdaily.ts';

const resolvingBleed = new AsyncLocalStorage<Set<string>>();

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

async function lockGangPair(client: PoolClientLike, a: DomainValue, b: DomainValue) {
  const ids = [...new Set([a, b].filter(Boolean).map(String))].sort();
  for (const id of ids) {
    await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [id]);
  }
}

function buildJumpBreakdown(atk: number, def: number, modifiers: string[]) {
  const atkScore = Math.round(atk * 100) / 100;
  const defScore = Math.round(def * 100) / 100;
  return {
    atkScore,
    defScore,
    margin: Math.round((atk - def) * 100) / 100,
    modifiers,
  };
}

function buildFireBreakdown(
  fired: number,
  effective: number,
  btk: number,
  gunFp: number,
  jammed: boolean,
  decoyArmed: boolean,
  soldierAbsorbed: boolean,
  modifiers: string[],
) {
  return {
    fired,
    effective,
    btk,
    gunFp,
    jammed,
    decoyArmed,
    soldierAbsorbed,
    modifiers,
  };
}

async function tacticalModifiersOf(client: PoolClientLike, actorId: DomainValue) {
  const r = (await client.query(
    'SELECT crippled_until, rattled_until FROM character_tactical_state WHERE actor_id=$1',
    [String(actorId)],
  )).rows[0];
  const t = Date.now();
  const crippled = !!(r?.crippled_until && new Date(r.crippled_until).getTime() > t);
  const rattled = !!(r?.rattled_until && new Date(r.rattled_until).getTime() > t);
  return {
    crippled,
    rattled,
    statMult: crippled ? 0.80 : 1,
    combatMult: rattled ? 0.90 : 1,
  };
}

const bleedOutMs = () => (process.env.BLEED_OUT_MS !== undefined ? Number(process.env.BLEED_OUT_MS) : M3.BLEED_OUT_MS);

function levelGapBully(
  ch: CharacterRecord,
  victim: CharacterRecord,
  h: ActionContext,
  war: boolean,
  revenge: boolean,
  swornVendetta = false,
): { bully: boolean; gap: number } {
  const gap = levelOf(Number(ch.respect || 0)) - levelOf(Number(victim.respect || 0));
  if (gap <= M3.LEVEL_GAP_MAX) return { bully: false, gap };
  if (victim.is_npc || h.victimAcct?.npc_flag || isWanted(victim) || h.victimAcct?.rat) return { bully: false, gap };
  if (war || swornVendetta || revenge) return { bully: false, gap };
  return { bully: true, gap };
}

async function eligibleRescuersFor(
  client: PoolClientLike,
  victim: CharacterRecord,
  victimOwned: DomainValue,
  killerId: DomainValue,
  killerAccountId: DomainValue,
  beforeTs: Date | string | null = null,
): Promise<string[]> {
  const ids = new Set<string>();
  const addId = (id: DomainValue, acctId?: DomainValue) => {
    const s = String(id || '');
    if (!s || s === String(victim.id) || s === String(killerId)) return;
    if (acctId && killerAccountId && String(acctId) === String(killerAccountId)) return;
    ids.add(s);
  };
  if (victimOwned?.gangId) {
    const rows = beforeTs
      ? (await client.query(
          `SELECT c.id, c.account_id FROM gang_members gm JOIN characters c ON c.id=gm.character_id
            WHERE gm.gang_id=$1 AND c.alive AND gm.joined_at <= $2`,
          [victimOwned.gangId, beforeTs],
        )).rows
      : (await client.query(
          `SELECT c.id, c.account_id FROM gang_members gm JOIN characters c ON c.id=gm.character_id
            WHERE gm.gang_id=$1 AND c.alive`,
          [victimOwned.gangId],
        )).rows;
    for (const r of rows) addId(r.id, r.account_id);
  }
  if (victimOwned?.crewId) {
    const rows = beforeTs
      ? (await client.query(
          `SELECT c.id, c.account_id FROM crew_members cm JOIN characters c ON c.account_id=cm.account_id
            WHERE cm.crew_id=$1 AND c.alive AND cm.joined_at <= $2`,
          [victimOwned.crewId, beforeTs],
        )).rows
      : (await client.query(
          `SELECT c.id, c.account_id FROM crew_members cm JOIN characters c ON c.account_id=cm.account_id
            WHERE cm.crew_id=$1 AND c.alive`,
          [victimOwned.crewId],
        )).rows;
    for (const r of rows) addId(r.id, r.account_id);
  }
  if (victim.account_id) {
    const spouseAcct = await marriedPartnerAccount(client, victim.account_id);
    if (spouseAcct) {
      const sp = (await client.query(
        'SELECT id, account_id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [spouseAcct],
      )).rows[0];
      if (sp) addId(sp.id, sp.account_id);
    }
  }
  if (victim.guarded_by && victim.guarded_until && new Date(victim.guarded_until).getTime() > Date.now()) {
    const bg = (await client.query(
      'SELECT id, account_id FROM characters WHERE id=$1 AND alive LIMIT 1',
      [victim.guarded_by],
    )).rows[0];
    if (bg) addId(bg.id, bg.account_id);
  }
  return [...ids];
}

// ═══════════════════ JUMPS (§7.6) ═══════════════════
export async function jump(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext, intent: DomainValue) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  assertStreetActor(ch, { msgs: {
    safe: "Can't throw hands while you're to ground — a safehouse is a shield, not a bunker.",
    witpro: "You're in protective custody — the marshals didn't relocate you to work rivals. (witpro is a shield, not a free-kill window.)",
    hosp: "You're in no shape for a fight — laid up under the Doc's care." } });
  if (Number(ch.health) < M3.JUMP_MIN_HEALTH) throw new GameError('health', "You're in no shape for a fight.");
  const revWindow = await revengeWindowOpen(client, ch.account_id, victim.account_id);
  const jumpCd = Number(process.env.JUMP_CD_MS ?? M3.JUMP_CD_MS);
  const jumpCool = jumpCd > 0 ? coolLeft(ch.jump_at) : 0;
  if (!revWindow && jumpCool)
    throw new GameError('cooldown', `Lay low a minute before another jump — ready in ${coolWait(jumpCool)}.`, { cooldownSeconds: jumpCool });
  const it = (typeof intent === 'string' && Object.hasOwn(M3.JUMP_INTENTS, intent))
    ? M3.JUMP_INTENTS[intent]
    : M3.JUMP_INTENTS.standard;
  const energyCost = Math.max(1, Math.round(M3.JUMP_ENERGY * (it.energyMult ?? 1)));
  if (Number(ch.energy) < energyCost) throw new GameError('energy', `Need ${energyCost} energy for that.`);
  if ((Number(ch.ammo) || 0) < M3.JUMP_AMMO) throw new GameError('ammo', `A jump takes ${M3.JUMP_AMMO} rounds.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (jailed(victim)) throw new GameError('jailed', "They're in lockup — out of your reach.");
  if (safeHoused(victim)) throw new GameError('safe', "They've gone to ground — your people can't find them.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (penSafe(victim) || inHole(victim)) throw new GameError('protected', "They're locked down where you can't reach.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('crew', "They run with your crew. Not you.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars jumping their people — break the pact first.');
  }
  const atWarGate = Boolean(h.owned.gangId && h.victimOwned.gangId && await gangsAtWar(client, h.owned.gangId, h.victimOwned.gangId));
  if (!atWarGate && rookieShielded(victim, h.victimAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  if (victim.loc !== ch.loc) throw new GameError('district', 'They are not in this district — travel to them first.');
  ch.energy = Number(ch.energy) - energyCost;
  ch.ammo = Number(ch.ammo) - M3.JUMP_AMMO;
  if (jumpCd > 0) {
    const jumpAt = new Date(Date.now() + jumpCd);
    await client.query('UPDATE characters SET jump_at=$2 WHERE id=$1', [ch.id, jumpAt]);
    ch.jump_at = jumpAt;
  }
  if (it.heat) ch.heat = Math.min(100, Number(ch.heat || 0) + it.heat);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -M3.JUMP_AMMO, reason: 'jump' });

  const ev = cityEventOf(dayOf());
  const myGang: DomainValue = h.owned.gangId ? (await client.query('SELECT * FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0] : null;
  const war = warActive(myGang) && myGang.war_with === h.victimOwned.gangId;

  const rIdx = rankIdxOf(effectiveLevelOf(ch.respect));
  const eff = (s: DomainValue) => effectiveStat(ch, s, h.owned, { pvpScale: 0.5 });
  const vEff = (s: DomainValue) => effectiveStat(victim, s, h.victimOwned, { pvpScale: 0.5 });
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const atkTac = await tacticalModifiersOf(client, ch.id);
  const vicTac = await tacticalModifiersOf(client, victim.id);
  const vicGuardSoldier = await activeGuardSoldier(client, victim.id);
  const soldierGuardDef = vicGuardSoldier ? 5 + vicGuardSoldier.level * 2 : 0;
  const atk = ((eff('muscle') + eff('speed') * 0.5) * atkTac.statMult + (gunObjOf(ch.gun)?.fp || 0) * 0.4 + (rIdx >= 3 ? 5 : 0))
    * atkTac.combatMult
    * (revenge ? RIVALS.REVENGE_ATK_MULT : 1)
    * (revWindow ? M3.REVENGE_WINDOW_MULT : 1)
    * pathFx(ch, 'jumpAtk') * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT) * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT) // PATHS v2 — gun keeps 1.1; the Ledger's soft hands read 0.95
    * masteryFx(h, 'muscle') + Math.random() * 25; // TRADES perk — the bruiser contest-mult precedent
  const jumpNowMs = Date.now();
  const vicRegimenSharp = Boolean(victim.drill_sharp_until && new Date(String(victim.drill_sharp_until)).getTime() > jumpNowMs);
  const vicCitySharp = Boolean(victim.city_drill_sharp_until && new Date(String(victim.city_drill_sharp_until)).getTime() > jumpNowMs);
  const vicSharpMult = (vicRegimenSharp && vicCitySharp) ? 1.14 : (vicRegimenSharp || vicCitySharp) ? 1.08 : 1;
  const def = ((vEff('muscle') + vEff('speed') * 0.5) * vicTac.statMult + (gunObjOf(victim.gun)?.fp || 0) * 0.4 + soldierGuardDef) * vicTac.combatMult * vicSharpMult + Math.random() * 25;
  const jumpModifiers: string[] = [];
  if (war) jumpModifiers.push('war');
  if (revenge) jumpModifiers.push('revenge');
  if (revWindow) jumpModifiers.push('revenge_window');
  if (atkTac.crippled) jumpModifiers.push('attacker_crippled');
  if (atkTac.rattled) jumpModifiers.push('attacker_rattled');
  if (vicTac.crippled) jumpModifiers.push('defender_crippled');
  if (vicTac.rattled) jumpModifiers.push('defender_rattled');
  if (soldierGuardDef > 0) jumpModifiers.push('soldier_guard');
  if (vicRegimenSharp) jumpModifiers.push('defender_drill_sharp');
  if (vicCitySharp) jumpModifiers.push('defender_city_drill_sharp');
  const jumpBreakdown = buildJumpBreakdown(atk, def, jumpModifiers);
  await h.rngLog(client, ch.id, `jump:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');

  if (atk > def) {
    const stealPct = ((war ? 0.25 : 0.15) + (ev.stealAdd || 0)) * it.stealMult;
    const stealCap = jumpStealCapOf(levelOf(Number(victim.respect || 0)));
    const stolen = Math.min(Math.floor(Number(victim.cash) * stealPct), stealCap);
    const crates = Math.min(Number(victim.cb) || 0, rand(1, 3));
    const rival = !!(h.victimOwned.gangId && h.owned.gangId && h.victimOwned.gangId !== h.owned.gangId);
    const atkLvl = effectiveLevelOf(ch.respect);
    const effVicRep = Math.min(Number(victim.respect), Math.max(Number(ch.respect) * 1.5, 500));
    let rep = Math.max(3, Math.floor(effVicRep * 0.01 * (rival ? 1.5 : 1))) + (rival ? 2 : 0);
    if (war) rep *= 2;
    rep = Math.max(1, Math.floor(rep * (ev.jumpRep || 1) * it.repMult));
    rep = Math.min(rep, atkLvl * M3.JUMP_REP_MAX_PER_LVL + M3.JUMP_REP_MAX_BASE);
    const hasSwornVendetta = (ch.account_id && victim.account_id)
      ? Boolean((await client.query(
          `SELECT 1 FROM vendettas
            WHERE avenger_account=$1 AND target_account=$2
              AND NOT COALESCE(concealed, false) AND expires_at > now() LIMIT 1`,
          [ch.account_id, victim.account_id],
        )).rows[0])
      : false;
    const { bully, gap } = levelGapBully(ch, victim, h, !!war, !!revenge, hasSwornVendetta);
    if (bully) {
      rep = 0;
      ch.heat = Math.min(100, Number(ch.heat || 0) + M3.LEVEL_GAP_HEAT);
    }
    const dmg = Math.max(1, Math.round(rand(20, 40) * it.dmgMult));

    ch.cash = Number(ch.cash) + stolen; ch.cb = (Number(ch.cb) || 0) + crates; if (rep > 0) gainRespect(h, ch, rep);
    victim.cash = Number(victim.cash) - stolen; victim.cb = (Number(victim.cb) || 0) - crates;
    victim.health = Math.max(1, Number(victim.health) - dmg);
    const hospMs = Math.round(M3.JUMP_HOSP_MS * it.hospMult);
    victim.hosp_until = new Date(Date.now() + hospMs);
    if (stolen > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: stolen, reason: 'jump:steal', counterparty: victim.id });
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -stolen, reason: 'jump:stolen', counterparty: ch.id });
    }
    if (crates > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: crates, reason: 'jump:steal', counterparty: victim.id });
      await h.ledger(client, { characterId: victim.id, currency: 'cb', amount: -crates, reason: 'jump:stolen', counterparty: ch.id });
    }
    const { total: bounty } = await claimBounty(client, h, ch, victim.id, ['hospitalize']); // a jump only fulfils hospitalize contracts
    if (war) {
      await lockGangPair(client, h.owned.gangId, h.victimOwned.gangId);
      const lockedGang = (await client.query('SELECT * FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
      if (warActive(lockedGang) && lockedGang.war_with === h.victimOwned.gangId) {
        await client.query(
          `UPDATE gangs SET war_score_us = war_score_us + CASE WHEN id=$1 THEN 1 ELSE 0 END,
                            war_score_them = war_score_them + CASE WHEN id=$2 THEN 1 ELSE 0 END
            WHERE id IN ($1,$2)`, [h.owned.gangId, h.victimOwned.gangId]);
      }
    }
    let rattledSeconds = 0;
    if (ch.path === 'ring' && atkLvl >= 25) {
      const rattledUntil = new Date(Date.now() + 30 * 60 * 1000);
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, rattled_until) VALUES ($1,$2)
         ON CONFLICT (actor_id) DO UPDATE SET rattled_until=EXCLUDED.rattled_until`,
        [String(victim.id), rattledUntil],
      );
      rattledSeconds = 1800;
    }
    await h.notify(client, victim.id, 'attack', { from: ch.name, stolen, cb: crates, dmg, hospMs, rattledSeconds });
    await recordRival(client, victim.account_id, ch, 'jump', { stolen });
    if (bully) {
      await recordRival(client, victim.account_id, ch, 'bully', { gap });
      await h.notify(client, victim.id, 'revenge_window', {
        from: ch.name, gap, windowMinutes: Math.round(M3.REVENGE_WINDOW_MS / 60000),
      });
    }
    await alertMentor(client, victim.account_id, victim.name, ch.name, 'jumped'); // THE MENTOR — tell their mentor so they can settle it
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR);
    const firstBlood = await settleFirstBlood(client, ch, victim, h, { ledger, notify, gainRespect });
    await h.bumpDaily(client, ch.id, 'jump');
    await bumpFamilyTask(client, h, 'jump', 1);
    await bumpMastery(client, h, ch, 'muscle', 'jump'); // THE TRADES — a won jump works the protection racketeer's craft
    let hotLootDrop: DomainValue = null;
    if (!bully && levelOf(Number(victim.respect)) >= 10) {
      await client.query('SAVEPOINT jump_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'pvp_jump',
          dropChance: 0.22,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT jump_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT jump_hl').catch(() => {});
        await client.query('RELEASE SAVEPOINT jump_hl').catch(() => {});
      }
    }
    let turfMomentum = 0;
    if (rival && h.owned.gangId) {
      const mTotal = await recordTurfMomentum(client, h.owned.gangId, ch.loc, 5);
      if (mTotal > 0) turfMomentum = 5;
    }
    bus.emit('streets', { type: 'jump', by: ch.name, on: victim.name, war: !!war });
    return {
      ok: true, win: true, intent: it.id, energy: energyCost, hospSeconds: Math.round(hospMs / 1000),
      stolen, crates, rep, bounty, war: !!war, revenge, firstBlood, breakdown: jumpBreakdown,
      levelGap: gap, zeroRep: bully,
      ...(hotLootDrop ? { hotLootDrop } : {}),
      ...(turfMomentum > 0 ? { turfMomentum } : {}),
      ...(bully ? { revengeWindowSeconds: Math.round(M3.REVENGE_WINDOW_MS / 1000) } : {}),
      ...(revWindow ? { revengeWindow: true } : {}),
      ...(rattledSeconds ? { rattledSeconds } : {}),
    };
  }
  const dmg = rand(10, 25);
  ch.health = Math.max(1, Number(ch.health) - dmg);
  return { ok: true, win: false, intent: it.id, energy: energyCost, dmg, breakdown: jumpBreakdown, ...(revWindow ? { revengeWindow: true } : {}) };
}

// ═══════════════════ BOUNTIES / THE CONTRACT BOARD (§5.2, M7 Phase 1) ═══════════════════

// ═══════════════════ HIT CONTRACTS (§7.7) ═══════════════════
export async function startSearch(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No running searches from lockup.',
    safe: "Can't run a search from a safehouse — a shield, not a bunker.",
    witpro: "You're in protective custody — no running searches under marshal cover.",
    hosp: "You're laid up under the Doc's care — no hunting from a hospital bed.",
  } });
  if (targetCharacterId === ch.id) throw new GameError('self', 'You know where you are.');
  await assertKnownExcludingOwnBounty(client, ch, targetCharacterId, h.owned?.gangId);
  const t = (await client.query(
    `SELECT c.id, c.account_id, c.name, c.respect, c.is_npc, c.wanted_until, c.witpro_until, a.rat, a.npc_flag FROM characters c JOIN account_persistent a ON a.account_id=c.account_id
      WHERE c.id=$1 AND c.alive`, [targetCharacterId])).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  if (witproActive(t)) throw new GameError('witpro', 'They vanished into witness protection.');
  const tg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [targetCharacterId])).rows[0];
  if (tg?.gang_id && tg.gang_id === h.owned.gangId && !t.rat && !isWanted(t)) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.gangId && tg?.gang_id && tg.gang_id !== h.owned.gangId && !t.rat && !isWanted(t)
    && await pactActive(client, h.owned.gangId, tg.gang_id)) {
    throw new GameError('pact', 'A sworn family treaty bars hunting their people — break the pact first.');
  }
  const atWar = Boolean(h.owned.gangId && tg?.gang_id && await gangsAtWar(client, h.owned.gangId, tg.gang_id));
  if (!atWar && rookieShielded(t, t)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  if (h.owned.crewId && !t.rat && !isWanted(t)) {
    const tc = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [t.account_id])).rows[0];
    if (tc?.crew_id && tc.crew_id === h.owned.crewId) throw new GameError('crew', "They run with your crew. Omertà.");
  }
  const cur = (await client.query('SELECT * FROM searches WHERE hunter=$1', [ch.id])).rows[0];
  if (cur) throw new GameError('searching', 'Your people are already out looking. Call them off first.');
  const ord = await activeOrdinance(client);
  let warSearchMult = 1;
  if (atWar) {
    warSearchMult = 0.12;
    if (h.owned.gangId) {
      const tipRow = (await client.query('SELECT war_tipoff_until FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
      if (tipRow?.war_tipoff_until && new Date(tipRow.war_tipoff_until).getTime() > Date.now()) {
        warSearchMult *= 0.65;
      }
    }
  }
  const rawSearchMs = hunterSearchMs(h, ch);
  let targetShieldMult = 1;
  const targetAccountId = (await client.query('SELECT account_id FROM characters WHERE id=$1', [targetCharacterId])).rows[0]?.account_id;
  if (targetAccountId) {
    const est = (await client.query('SELECT features FROM estates WHERE account_id=$1', [targetAccountId])).rows[0];
    const feats = String(est?.features || '').split(',').map((s: string) => s.trim());
    if (feats.includes('panic_room')) targetShieldMult *= 1.15;
  }
  const targetTact = (await client.query('SELECT cloak_until FROM character_tactical_state WHERE actor_id=$1', [String(targetCharacterId)])).rows[0];
  if (targetTact?.cloak_until && new Date(targetTact.cloak_until).getTime() > Date.now()) {
    targetShieldMult *= 1.35;
  }
  let crewSearchMult = 1;
  if (h.owned.crewId) {
    const crewRow = (await client.query('SELECT objectives_total FROM crews WHERE id=$1', [h.owned.crewId])).rows[0];
    const objectivesDone = Number((await client.query(
      'SELECT COUNT(*) n FROM crew_objectives WHERE crew_id=$1 AND done',
      [h.owned.crewId],
    )).rows[0]?.n || 0);
    const objectivesTotal = Math.max(objectivesDone, Number(crewRow?.objectives_total || 0));
    const cMult = Number(crewRankOf(objectivesTotal)?.searchMult || 1);
    if (Number.isFinite(cMult) && cMult > 0) crewSearchMult = cMult;
  }
  const doc: DomainValue = bloodlineDoctrineOf(h.acct?.bloodline_doctrine);
  const doctrineSearchMult = typeof doc?.searchMult === 'number' ? doc.searchMult : (doc?.id === 'butcher' ? 0.85 : 1);
  const searchMult = (ord?.searchMult || 1) * warSearchMult * targetShieldMult * doctrineSearchMult * crewSearchMult;
  const shiftMs = Number.isFinite(rawSearchMs) && searchMult !== 1
    ? Math.floor(rawSearchMs * (1 - searchMult))
    : 0;
  const startedAt = new Date(Date.now() - shiftMs);
  await client.query('INSERT INTO searches (hunter, target, started_at) VALUES ($1,$2,$3)', [ch.id, targetCharacterId, startedAt]);
  return { ok: true, placedAt: new Date(Date.now() + rawSearchMs - shiftMs) };
}

const shootCdMs = () => Number(process.env.SHOOT_CD_MS || CONSTANTS.SHOOT_CD_MS);

export async function callOffSearch(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calling off street tails from solitary.");
  await client.query('DELETE FROM searches WHERE hunter=$1', [ch.id]);
  if (h?.owned) h.owned.hunt = null; // the sheet ships in this response — don't send back a hunt we just dropped
  return { ok: true, calledOff: 'you', name: null };
}

async function sackEmpire(client: PoolClientLike, ch: CharacterRecord, victim: CharacterRecord, h: ActionContext) {
  if (!M3.SACK_ON_KILL) return null;
  if (victim.is_npc) return null;
  if (levelOf(Number(victim.respect)) < (M3.LOOT_MIN_LVL || 0)) return null;
  const fronts = (await client.query('SELECT id, kind, tier FROM businesses WHERE character_id=$1', [victim.id])).rows;
  if (!fronts.length) return null;
  const killerLvl = levelOf(Number(ch.respect));
  const killerKinds = new Set((await client.query('SELECT kind FROM businesses WHERE character_id=$1', [ch.id])).rows.map((r: DomainValue) => r.kind));
  let best: DomainValue = null;
  for (const f of fronts) {
    if (victim.will_business_kind && f.kind === victim.will_business_kind) continue;
    const cat = BUSINESSES.find((b: DomainValue) => b.kind === f.kind); if (!cat) continue;
    if (killerLvl < cat.lvl || killerKinds.has(f.kind)) continue;
    const income = cat.tiers[f.tier - 1]?.incomePerHr || 0;
    if (!best || income > best.income) best = { id: f.id, kind: f.kind, tier: f.tier, name: cat.name, income };
  }
  if (!best) {
    // Veteran Raze & Liquidate: if the killer already holds the same front kind on a Tier 2+ unwilled rival front,
    // razing it pays a bounded salvage bounty (24h anti-farm kill_log gated) instead of leaving veteran kills empty.
    let bestRaze: DomainValue = null;
    for (const f of fronts) {
      if (victim.will_business_kind && f.kind === victim.will_business_kind) continue;
      if (Number(f.tier) < 2) continue;
      const cat = BUSINESSES.find((b: DomainValue) => b.kind === f.kind); if (!cat) continue;
      if (killerLvl < cat.lvl || !killerKinds.has(f.kind)) continue;
      const tierSpec = cat.tiers?.[f.tier - 1];
      if (!tierSpec) continue;
      const cost = Number(tierSpec.cost || 0);
      if (!bestRaze || cost > bestRaze.cost) {
        bestRaze = { id: f.id, kind: f.kind, tier: f.tier, name: cat.name, cost };
      }
    }
    if (bestRaze) {
      const recentVictimKill = (await client.query(
        "SELECT 1 FROM kill_log WHERE victim_account=$1 AND at > now() - interval '24 hours' LIMIT 1",
        [victim.account_id],
      )).rows[0];
      if (!recentVictimKill) {
        const razeBounty = Math.min(500_000, Math.max(25_000, Math.floor(bestRaze.cost * 0.05)));
        ch.cash = Number(ch.cash) + razeBounty;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: razeBounty, reason: 'whack:chop', counterparty: victim.id });
        return { kind: bestRaze.kind, tier: bestRaze.tier, name: bestRaze.name, razedOnly: true, salvage: razeBounty };
      }
      return null;
    }
    const willedFront = victim.will_business_kind
      ? fronts.find((f: DomainValue) => f.kind === victim.will_business_kind)
      : null;
    if (willedFront) {
      const recentVictimKill = (await client.query(
        "SELECT 1 FROM kill_log WHERE victim_account=$1 AND at > now() - interval '24 hours' LIMIT 1",
        [victim.account_id],
      )).rows[0];
      if (recentVictimKill) return null;
      const cat = BUSINESSES.find((b: DomainValue) => b.kind === willedFront.kind);
      const tierSpec = cat?.tiers?.[willedFront.tier - 1];
      if (cat && tierSpec && killerLvl >= cat.lvl) {
        const costSalvage = Math.floor(Number(tierSpec.cost || 0) * 0.05);
        const incomeSalvage = Math.floor((tierSpec.incomePerHr || 2000) * 3);
        const salvage = Math.min(350_000, Math.max(10_000, costSalvage, incomeSalvage));
        ch.cash = Number(ch.cash) + salvage;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: salvage, reason: 'whack:chop', counterparty: victim.id });
        return { kind: willedFront.kind, tier: willedFront.tier, name: cat.name, salvageOnly: true, salvage };
      }
    }
    return null;
  }
  const rake = best.kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  const denVol = rake?.volume ?? Number((await client.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
  await client.query(
    `UPDATE businesses SET character_id=$2, spec=NULL, spec_at=NULL, scrutiny=0, scrutiny_at=now(),
       last_collect_at=now(), launder_used=0, launder_at=now(), upkeep_at=now(), shakedown_at=NULL,
       torched_until=NULL, torch_shield_until=NULL, refuse_protection=false, rake_cursor=$3, rake_index_cursor=$4
     WHERE id=$1`, [best.id, ch.id, denVol, rake?.index ?? null]);
  if (h.victimOwned?.businesses) h.victimOwned.businesses = h.victimOwned.businesses.filter((b: DomainValue) => b.id !== best.id);
  return { id: best.id, kind: best.kind, tier: best.tier, name: best.name };
}

type CombatLockOptions = { prelockedCharIds?: ReadonlySet<string> | null; prelockedAcctIds?: ReadonlySet<string> | null };

export async function fire(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext, rounds: DomainValue, opts?: CombatLockOptions) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  assertStreetActor(ch, { msgs: {
    jailed: 'No wet work from lockup.',
    safe: "No wet work while you're to ground — hiding, not hunting.",
    witpro: "No wet work from witness protection — untargetable is a shield, not a licence to kill.",
    hosp: "You're laid up under the Doc's care — no wet work from a hospital bed. (R40: the offense action-lock every sibling enforces.)" } });
  const s = (await client.query('SELECT * FROM searches WHERE hunter=$1', [ch.id])).rows[0];
  if (!s || s.target !== victim.id) throw new GameError('no_search', 'Your people have no fix on them. Start a search.');
  if (new Date(s.started_at).getTime() + hunterSearchMs(h, ch) > Date.now())
    throw new GameError('searching', "They haven't been placed yet. Patience is a caliber.");
  const triggerCool = coolLeft(ch.shoot_cd_until);
  if (triggerCool)
    throw new GameError('cooldown', `Your trigger's still hot — ${coolWait(triggerCool)} before the next shot.`, { cooldownSeconds: triggerCool });
  const gun = gunObjOf(ch.gun);
  if (!gun) throw new GameError('gun', 'You need iron equipped for this kind of work.');
  if (Number(ch.energy) < M3.FIRE_ENERGY) throw new GameError('energy', `A hit takes ${M3.FIRE_ENERGY} energy.`);
  let parsedRounds = 50;
  if (rounds !== undefined && rounds !== null && rounds !== '') {
    parsedRounds = parseStrictInt(rounds, 'rounds', 'Rounds fired must be a whole number.');
    if (parsedRounds < 0) throw new GameError('rounds', 'Rounds fired must be a non-negative whole number.');
  }
  const fired = Math.max(50, parsedRounds); // §7.7 rounds ≥ 50
  if ((Number(ch.ammo) || 0) < fired) throw new GameError('ammo', `Calling for ${fired} rounds with ${ch.ammo} on hand.`);
  if (await isBleedingOut(client, victim.id)) {
    throw new GameError('bleeding', "They're already bleeding out in the street.");
  }
  if (hospitalized(victim))
    throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (safeHoused(victim)) throw new GameError('safe', "They've gone to ground — your people can't place them.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', "The marshals have them. That one's untouchable for now.");
  if (penSafe(victim)) throw new GameError('protected', "They're covered inside — you can't get to them in the yard.");
  if (inHole(victim)) throw new GameError('segregated', "They're in the hole — nobody reaches them there.");
  if (jailed(victim)) throw new GameError('jailed', "They're in lockup — no reaching them on the street. Shank them inside.");
  const callOff = async (why: DomainValue, message: DomainValue) => {
    await client.query('DELETE FROM searches WHERE hunter=$1', [ch.id]);
    if (h.owned) h.owned.hunt = null; // keep the loaded view honest — the sheet ships in this response
    return { ok: true, kill: false, calledOff: why, name: victim.name, message };
  };
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId && !h.victimAcct.rat && !isWanted(victim))
    return callOff('family', "They've been made family since you took the contract. It's off.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim))
    return callOff('crew', "They run with your crew now. The hit's off.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId))
    return callOff('pact', "A sworn family treaty stands between your houses now. The hit's off.");
  if (victim.loc !== ch.loc) throw new GameError('district', 'Your tail lost them — get a fresh fix before firing.');
  if (await isBleedingOut(client, victim.id)) {
    throw new GameError('bleeding', "They're already bleeding out in the street.");
  }
  const atWarFire = Boolean(h.owned.gangId && h.victimOwned.gangId && await gangsAtWar(client, h.owned.gangId, h.victimOwned.gangId));
  if (!atWarFire && rookieShielded(victim, h.victimAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }

  const concealHeatCut = (ch.gun && (gunConcealOf(ch.gun) ?? 0) >= 7) ? 2 : 0;
  const fireHeat = Math.max(0, M3.FIRE_HEAT - concealHeatCut);
  ch.energy = Number(ch.energy) - M3.FIRE_ENERGY;
  ch.ammo = Number(ch.ammo) - fired;
  ch.heat = Math.min(100, Number(ch.heat || 0) + fireHeat); // §7 interlock: wet work draws law heat, like a deal
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -fired, reason: 'fire' });
  ch.shoot_cd_until = new Date(Date.now() + shootCdMs());
  const shootCdSeconds = Math.ceil(shootCdMs() / 1000);

  const vicLvl = levelOf(Number(victim.respect));
  const vicKevlarMult = Number(h.victimOwned?.items?.mod_kevlar || 0) > 0 ? 1.18 : 1;
  const vicEstate = victim.account_id ? await estateBonusesOf(client, String(victim.account_id)) : null;
  const vicHouseCapoMult = vicEstate ? Math.max(1, Number(vicEstate.defenseCombatMult || 1)) : 1;
  const vicMuscleBtkMult = 1 + statPerksOf(effectiveStat(victim, 'muscle', h.victimOwned, { pvpScale: 0.5 }), 0, 0).brawlBtkBonus;
  const btk = btkOf(vicLvl, victim.muscle, vestMultOf(victim.vest) * vicKevlarMult * vicHouseCapoMult * vicMuscleBtkMult);
  const jamRoll = Math.random();
  const jammed = jamRoll > (gun.rel || 0.9);
  const decoyArmed = Boolean(s.decoy_armed);
  const decoyMult = decoyArmed ? 0.75 : 1;
  const fireNowMs = Date.now();
  const regimenSharpMs = ch.drill_sharp_until ? new Date(String(ch.drill_sharp_until)).getTime() : 0;
  const citySharpMs = ch.city_drill_sharp_until ? new Date(String(ch.city_drill_sharp_until)).getTime() : 0;
  const regimenSharpActive = Number.isFinite(regimenSharpMs) && regimenSharpMs > fireNowMs;
  const citySharpActive = Number.isFinite(citySharpMs) && citySharpMs > fireNowMs;
  const fireSharpMult = (regimenSharpActive && citySharpActive)
    ? 1.16
    : (regimenSharpActive || citySharpActive) ? 1.11 : 1;
  // Consume only the active sharp charge expiring sooner so dual buffs never erase each other.
  if (regimenSharpActive && (!citySharpActive || regimenSharpMs <= citySharpMs)) {
    await client.query('UPDATE characters SET drill_sharp_until=NULL WHERE id=$1', [ch.id]);
    ch.drill_sharp_until = null;
  } else if (citySharpActive) {
    await client.query('UPDATE characters SET city_drill_sharp_until=NULL WHERE id=$1', [ch.id]);
    ch.city_drill_sharp_until = null;
  }
  const shooterTac = await tacticalModifiersOf(client, ch.id);
  const shooterDoc: DomainValue = bloodlineDoctrineOf(h.acct?.bloodline_doctrine);
  const doctrineFireMult = typeof shooterDoc?.fireMult === 'number'
    ? shooterDoc.fireMult
    : (typeof shooterDoc?.hitEffMult === 'number' ? shooterDoc.hitEffMult : (shooterDoc?.id === 'butcher' ? 1.05 : 1));
  const hlRow = ch.account_id
    ? (await client.query('SELECT heirloom_gun, generations_held FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0]
    : null;
  const isHeirloomGun = Boolean(hlRow?.heirloom_gun && ch.gun === hlRow.heirloom_gun);
  const patinaSteps = isHeirloomGun ? Math.min(5, Math.max(0, Number(hlRow?.generations_held || 1) - 1)) : 0;
  const crownPatinaBonus = isHeirloomGun ? dynastyCrownPerksOf(h?.acct?.dynasty_crown).heirloomPatinaBonus : 0;
  const patinaMult = 1 + 0.01 * patinaSteps + crownPatinaBonus;
  const spouseAcct = ch.account_id ? await marriedPartnerAccount(client, ch.account_id) : null;
  const swornVendRow = (ch.account_id && victim.account_id)
    ? (await client.query(
        `SELECT avenger_account, sworn FROM vendettas
          WHERE (avenger_account=$1 OR ($3::text IS NOT NULL AND avenger_account=$3))
            AND target_account=$2
            AND NOT COALESCE(concealed, false)
            AND expires_at > now()
          ORDER BY CASE WHEN avenger_account=$1 THEN 0 ELSE 1 END
          LIMIT 1`,
        [ch.account_id, victim.account_id, spouseAcct],
      )).rows[0]
    : null;
  const vendettaMult = swornVendRow ? 1.08 : 1;
  const revWindow = await revengeWindowOpen(client, ch.account_id, victim.account_id);
  const tungstenFireMult = Number(h.owned?.items?.mod_tungsten || 0) > 0 ? 1.12 : 1;
  const warProfiteerActive = Boolean(atWarFire && h.owned?.hotLootFx?.activeSet?.id === 'wheelman' && h.owned?.skills?.has?.('executioner'));
  const warProfiteerMult = warProfiteerActive ? 1.12 : 1;
  const endgameWarMult = atWarFire ? (endgameMilestonesOf(levelOf(Number(ch.respect))).warDamageMult || 1) : 1;
  const fireModifiers: string[] = [];
  if (jammed) fireModifiers.push('jammed');
  if (decoyArmed) fireModifiers.push('decoy_armed');
  if (regimenSharpActive) fireModifiers.push('drill_sharp');
  if (citySharpActive) fireModifiers.push('city_drill_sharp');
  if (shooterTac.rattled) fireModifiers.push('rattled');
  if (doctrineFireMult !== 1) fireModifiers.push(`doctrine:${shooterDoc.id}`);
  if (patinaSteps > 0) fireModifiers.push(`heirloom_patina:${patinaSteps}`);
  if (crownPatinaBonus > 0) fireModifiers.push(`dynasty_crown_patina:${Math.round(crownPatinaBonus * 1000)}`);
  if (swornVendRow) fireModifiers.push(swornVendRow.avenger_account === ch.account_id ? 'vendetta' : 'vendetta_inlaw');
  if (revWindow) fireModifiers.push('revenge_window');
  if (tungstenFireMult !== 1) fireModifiers.push('mod:tungsten');
  if (warProfiteerActive) fireModifiers.push('synergy:war_profiteer');
  if (endgameWarMult !== 1) fireModifiers.push('endgame_war_authority');
  if (vicKevlarMult !== 1) fireModifiers.push('victim_mod:kevlar');
  const gunFp = Number(gun.fp || 0);
  const rawEffective = Math.floor(
    fired
      * (0.7 + gunFp / 50)
      * (jammed ? 0.75 : 1)
      * pathFx(ch, 'hitEff')
      * decoyMult
      * fireSharpMult
      * shooterTac.combatMult
      * doctrineFireMult
      * patinaMult
      * vendettaMult
      * tungstenFireMult
      * warProfiteerMult
      * endgameWarMult
      * (revWindow ? M3.REVENGE_WINDOW_MULT : 1),
  );
  let effective = rawEffective;
  await h.rngLog(client, ch.id, `fire:${victim.id}`, jamRoll, effective >= btk ? `kill (eff ${effective} vs btk ${btk})` : `miss (eff ${effective} vs btk ${btk})`);
  await client.query('DELETE FROM searches WHERE hunter=$1', [ch.id]);
  if (h.owned) h.owned.hunt = null;

  let soldierIntercept: { name: string; kia: boolean } | null = null;
  if (effective >= btk) {
    // ── THE BODYGUARD (M7 Phase 4) — the earnable shield burns BEFORE real-ETH insurance ──
    const guard = await bodyguardAbsorbs(client, h, ch, victim, {
      prelockedCharIds: opts?.prelockedCharIds || null,
      prelockedAcctIds: opts?.prelockedAcctIds || null,
    });
    if (guard) {
      fireModifiers.push('bodyguard_absorbed');
      await h.notify(client, ch.id, 'target_guarded', { victim: victim.name, guard: guard.name });
      return {
        ok: true,
        kill: false,
        absorbed: true,
        guard: guard.name,
        jammed,
        shootCdSeconds,
        breakdown: buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, false, fireModifiers),
      };
    }
    const sGuard = await activeGuardSoldier(client, victim.id);
    if (sGuard) {
      const kia = Math.random() < 0.5;
      await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1', [String(victim.id)]);
      if (kia) {
        await client.query(
          'UPDATE soldiers SET alive=false, on_job=false, cause=$2, died_at=now() WHERE id=$1',
          [sGuard.id, `fell shielding ${victim.name} from ${ch.name}`],
        );
      } else {
        await client.query(
          'UPDATE soldiers SET injured_until=$2 WHERE id=$1',
          [sGuard.id, new Date(Date.now() + 6 * 3600 * 1000)],
        );
      }
      const absorbCut = Math.ceil(btk * (0.15 + 0.02 * sGuard.level));
      effective = Math.max(1, effective - absorbCut);
      soldierIntercept = { name: sGuard.name, kia };
      fireModifiers.push('soldier_absorbed');
      await h.notify(client, victim.id, 'attempt', {
        from: ch.name,
        dmg: 0,
        soldier: sGuard.name,
        kia,
        crippledSeconds: effective < btk ? 7200 : 0,
        decoyTriggered: decoyArmed,
        soldierAbsorbed: true,
      });
    }
  }

  if (effective >= btk) {
    // ── PRE-PAID REVIVE INSURANCE (§11) — capped at MAX_REVIVES_PER_SEASON per 90-day season ──
    if (Number(h.victimAcct.respawn_tokens || 0) > 0 && Number(h.victimAcct.season_revives_used || 0) < MAX_REVIVES_PER_SEASON) {
      h.victimAcct.respawn_tokens = Number(h.victimAcct.respawn_tokens) - 1;
      h.victimAcct.season_revives_used = Number(h.victimAcct.season_revives_used || 0) + 1;
      victim.health = 100;
      await h.notify(client, victim.id, 'revived', { from: ch.name });
      await h.notify(client, ch.id, 'target_revived', { victim: victim.name });
      await h.track(client, victim.account_id, 'respawn', { from: ch.id });
      bus.emit('streets', { type: 'revive', who: victim.name });
      return {
        ok: true,
        kill: false,
        revived: true,
        jammed,
        shootCdSeconds,
        breakdown: buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, Boolean(soldierIntercept), fireModifiers),
      };
    }
    // ── BLEEDING OUT RESCUE WINDOW (Track A3) ──
    let warPre = false;
    if (h.owned.gangId && h.victimOwned.gangId) {
      const myGangPre = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
      warPre = Boolean(warActive(myGangPre) && myGangPre.war_with === h.victimOwned.gangId);
    }
    const revengePre = await revengeOwed(client, ch.account_id, victim.account_id);
    const { bully, gap } = levelGapBully(ch, victim, h, warPre, revengePre, Boolean(swornVendRow));
    const bullyHeat = bully ? M3.LEVEL_GAP_HEAT : 0;
    if (bullyHeat > 0) ch.heat = Math.min(100, Number(ch.heat || 0) + bullyHeat);
    const killCtx: DomainValue = {
      fired, effective, btk, gunFp, jammed, decoyArmed, soldierIntercept, fireModifiers,
      fireHeat: fireHeat + bullyHeat, shootCdSeconds, isHeirloomGun, bully, gap, revWindow,
      attackerGangId: h.owned.gangId || null,
      victimGangId: h.victimOwned.gangId || null,
      bullyRecorded: false,
    };
    const bMs = bleedOutMs();
    if (bMs > 0) {
      const rescuers = await eligibleRescuersFor(client, victim, h.victimOwned, ch.id, ch.account_id);
      if (rescuers.length > 0) {
        if (bully) killCtx.bullyRecorded = true;
        // R2-H3-008: Snapshot authorized rescuers at bleed-out creation so mid-bleed marriage/gang/crew joins cannot retroactively rescue.
        killCtx.eligibleRescuers = rescuers;
        const expiresAt = new Date(Date.now() + bMs);
        const bleedSeconds = Math.ceil(bMs / 1000);
        await client.query(
          `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, rescued_by, started_at, expires_at, resolved_at)
           VALUES ($1,$2,$3,$4,$5,$6,'bleeding',NULL,now(),$7,NULL)
           ON CONFLICT (victim_id) DO UPDATE SET
             victim_account=EXCLUDED.victim_account, killer_id=EXCLUDED.killer_id,
             killer_account=EXCLUDED.killer_account, killer_name=EXCLUDED.killer_name,
             ctx=EXCLUDED.ctx, status='bleeding', rescued_by=NULL,
             started_at=now(), expires_at=EXCLUDED.expires_at, resolved_at=NULL`,
          [victim.id, victim.account_id, ch.id, ch.account_id, ch.name, JSON.stringify(killCtx), expiresAt],
        );
        victim.health = 1;
        victim.hosp_until = expiresAt;
        await recordRival(client, victim.account_id, ch, 'bleed', {});
        if (bully) {
          await recordRival(client, victim.account_id, ch, 'bully', { gap });
          await h.notify(client, victim.id, 'revenge_window', {
            from: ch.name, gap, windowMinutes: Math.round(M3.REVENGE_WINDOW_MS / 60000),
          });
        }
        await client.query('SAVEPOINT bleed_notify');
        try {
          await h.notify(client, victim.id, 'bleeding_out', { from: ch.name, bleedSeconds });
          for (const allyId of rescuers) {
            await h.notify(client, allyId, 'ally_bleeding', {
              victimId: victim.id, victim: victim.name, from: ch.name, bleedSeconds,
            });
          }
          await client.query('RELEASE SAVEPOINT bleed_notify');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT bleed_notify').catch(() => {});
          await client.query('RELEASE SAVEPOINT bleed_notify').catch(() => {});
          /* non-fatal notifications */
        }
        bus.emit('streets', { type: 'bleeding_out', by: ch.name, victim: victim.name, bleedSeconds });
        return {
          ok: true,
          kill: false,
          bleeding: true,
          bleedSeconds,
          jammed,
          shootCdSeconds,
          levelGap: gap,
          zeroRep: bully,
          ...(bully ? { revengeWindowSeconds: Math.round(M3.REVENGE_WINDOW_MS / 1000) } : {}),
          ...(revWindow ? { revengeWindow: true } : {}),
          breakdown: buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, Boolean(soldierIntercept), fireModifiers),
        };
      }
    }
    // ── THE KILL ──
    const killResult = await executeKill(ch, victim, client, h, {
      ...killCtx,
      prelockedCharIds: opts?.prelockedCharIds || null,
    });
    return { ...killResult, ok: true, kill: true };
  }
  // ── CRITICAL WOUND / KNEECAPPED BAND ([0.65 * btk, btk) or soldier shield save) ──
  if (effective >= Math.ceil(btk * 0.65) || soldierIntercept) {
    const dmg = Math.max(15, Math.max(1, Number(victim.health) - 1));
    victim.health = 1;
    const hospMs = 20 * 60 * 1000;
    victim.hosp_until = new Date(Date.now() + hospMs);
    const crippledUntil = new Date(Date.now() + 2 * 3600 * 1000);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, crippled_until) VALUES ($1,$2)
       ON CONFLICT (actor_id) DO UPDATE SET crippled_until=EXCLUDED.crippled_until`,
      [String(victim.id), crippledUntil],
    );
    const { total: bounty } = await claimBounty(client, h, ch, victim.id, ['hospitalize']);
    let warWound = false;
    if (h.owned.gangId && h.victimOwned.gangId) {
      const myGang = (await client.query('SELECT * FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
      if (warActive(myGang) && myGang.war_with === h.victimOwned.gangId) {
        await lockGangPair(client, h.owned.gangId, h.victimOwned.gangId);
        const lockedGang = (await client.query('SELECT * FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
        if (warActive(lockedGang) && lockedGang.war_with === h.victimOwned.gangId) {
          await client.query(
            `UPDATE gangs SET war_score_us = war_score_us + CASE WHEN id=$1 THEN 2 ELSE 0 END,
                              war_score_them = war_score_them + CASE WHEN id=$2 THEN 2 ELSE 0 END
              WHERE id IN ($1,$2)`, [h.owned.gangId, h.victimOwned.gangId]);
          warWound = true;
        }
      }
    }
    await h.notify(client, victim.id, 'attempt', {
      from: ch.name,
      dmg,
      criticalWound: true,
      hospSeconds: 1200,
      crippledSeconds: 7200,
      decoyTriggered: decoyArmed,
      soldierAbsorbed: Boolean(soldierIntercept),
      ...(soldierIntercept ? { soldier: soldierIntercept.name, kia: soldierIntercept.kia } : {}),
    });
    return {
      ok: true, kill: false, criticalWound: true, hospitalized: true, hospSeconds: 1200, crippledSeconds: 7200,
      bounty, warWound, dmg, jammed, effective, btk, heat: fireHeat, heatNow: Number(ch.heat || 0),
      fired, energy: M3.FIRE_ENERGY, shootCdSeconds,
      breakdown: buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, Boolean(soldierIntercept), fireModifiers),
      ...(soldierIntercept ? { soldierIntercepted: soldierIntercept.name, soldierKia: soldierIntercept.kia } : {}),
    };
  }
  // ── THE MISS ── (the trigger was cooled with the rest of the shot's cost, above)
  const dmg = rand(5, 15);
  victim.health = Math.max(1, Number(victim.health) - dmg);
  await h.notify(client, victim.id, 'attempt', {
    from: ch.name,
    dmg,
    crippledSeconds: 0,
    decoyTriggered: decoyArmed,
    soldierAbsorbed: Boolean(soldierIntercept),
  });
  return {
    ok: true,
    kill: false,
    jammed,
    effective,
    btk,
    heat: fireHeat,
    heatNow: Number(ch.heat || 0),
    fired,
    energy: M3.FIRE_ENERGY,
    shootCdSeconds,
    breakdown: buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, Boolean(soldierIntercept), fireModifiers),
  };
}

// ═══════════════════ SAFEHOUSE — EARNABLE DEFENSE (M7 Phase 4) ═══════════════════

// ═══════════════════ NPC HITMEN FOR HIRE (M7 Phase 3) ═══════════════════
export async function npcHit(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext, tierId: DomainValue, opts: DomainValue = {}) {
  await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  const tier = npcHitmanOf(tierId);
  if (!tier) throw new GameError('bad_tier', 'No such contractor for hire.');
  assertStreetActor(ch, { jailWaived: !!opts.fromBurner, msgs: {
    jailed: 'No arranging wet work from lockup.',
    safe: "You can't reach your contacts from a safehouse.",
    witpro: "You can't run contractors from witness protection — untargetable is a shield, not a licence to kill.",
    hosp: "You're laid up under the Doc's care — no arranging wet work from a hospital bed. (R40: the offense action-lock, symmetric with the victim gate.)" } });
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('family', "They're family. Omertà."); // a rat OR a WANTED welsher forfeits family protection
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('crew', "They run with your crew — call it off.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars hiring contractors on their people — break the pact first.');
  }
  const vicLvl = levelOf(Number(victim.respect));
  if (vicLvl < M3.NPC_MIN_TARGET_LVL) throw new GameError('newbie', "The Commission doesn't sanction hits on nobodies.");
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (safeHoused(victim)) throw new GameError('safe', "The contractor can't find them — they've gone to ground.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — no contractor hits a sleeping block.");
  if (penSafe(victim)) throw new GameError('protected', "They're covered inside — no contractor gets to them.");
  if (inHole(victim)) throw new GameError('segregated', "They're in the hole — nobody reaches them there.");
  if (witproActive(victim)) throw new GameError('witpro', "The marshals have them locked away — no contractor gets near.");
  if (jailed(victim)) throw new GameError('jailed', "They're in lockup — no contractor reaches them on the street.");
  if (await isBleedingOut(client, victim.id)) {
    throw new GameError('bleeding', "They're already bleeding out in the street.");
  }
  const contactCool = coolLeft(ch.npchit_at);
  if (contactCool) throw new GameError('cooldown', `Your contact needs ${coolWait(contactCool)} between jobs.`, { cooldownSeconds: contactCool });
  const pair = (await client.query('SELECT last_at FROM npc_hits WHERE payer=$1 AND target=$2', [ch.id, victim.id])).rows[0];
  if (pair && Date.now() - new Date(pair.last_at).getTime() < M3.NPC_HIT_TARGET_CD_MS)
    throw new GameError('target_cd', 'The contractors already went at them for you — pick another mark or wait a day.');
  const cost = Math.floor(tier.cost * npcMult(h, 'fixer', 1, UNDERWORLD.FX.NPCHIT_MULT));
  if (Number(ch.cash) < cost) throw new GameError('cash', `${tier.name} charges ${usd(cost)}.`);

  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'npchit:hire', counterparty: victim.id });
  await bumpHonor(client, ch, HONOR.NPC_HIT); // #1: paying strangers for your killing is cowards' work
  await bumpStanding(client, h, ch, 'fixer', 4, { action: 'hire' }); // arranged work is business with the Match
  await bumpStanding(client, h, ch, 'doc', -UNDERWORLD.STEP2.RIVAL_LOSS);
  ch.heat = Math.min(100, Number(ch.heat || 0) + M3.NPC_HIT_HEAT);
  ch.npchit_at = new Date(Date.now() + M3.NPC_HIT_CD_MS);
  if (pair) await client.query('UPDATE npc_hits SET last_at=now() WHERE payer=$1 AND target=$2', [ch.id, victim.id]);
  else await client.query('INSERT INTO npc_hits (payer, target) VALUES ($1,$2)', [ch.id, victim.id]);

  const success = Math.min(M3.NPC_MAX_SUCCESS, Math.max(M3.NPC_MIN_SUCCESS, tier.base - vicLvl * M3.NPC_DEF_PER_LVL));
  const terms = { op: 'npchit', success, cost,
    cooldownSeconds: Math.round(M3.NPC_HIT_CD_MS / 1000),
    targetCdSeconds: Math.round(M3.NPC_HIT_TARGET_CD_MS / 1000) };
  const roll = Math.random();
  await h.rngLog(client, ch.id, `npchit:${victim.id}`, roll, roll < success ? `hit (p=${success.toFixed(2)})` : `miss (p=${success.toFixed(2)})`);
  await h.track(client, ch.account_id, 'npchit', { tier: tierId, target: victim.id, success: roll < success });
  if (roll >= success) {
    await h.notify(client, victim.id, 'npchit_survived', {}); // "you feel someone wants you dead" — nudge to insure
    return { ok: true, ...terms, hit: false };
  }
  // ── the contractor lands the kill ──
  const guard = await bodyguardAbsorbs(client, h, ch, victim, {
    remote: true,
    prelockedCharIds: opts?.prelockedCharIds || null,
    prelockedAcctIds: opts?.prelockedAcctIds || null,
  });
  if (guard) return { ok: true, ...terms, hit: true, absorbed: true, guard: guard.name };
  if (Number(h.victimAcct.respawn_tokens || 0) > 0 && Number(h.victimAcct.season_revives_used || 0) < MAX_REVIVES_PER_SEASON) { // pre-paid insurance absorbs it (capped per season)
    h.victimAcct.respawn_tokens = Number(h.victimAcct.respawn_tokens) - 1;
    h.victimAcct.season_revives_used = Number(h.victimAcct.season_revives_used || 0) + 1;
    victim.health = 100;
    await h.notify(client, victim.id, 'revived', { from: 'a hired gun' });
    return { ok: true, ...terms, hit: true, revived: true };
  }
  const grudges = await bearGrudges(client, h, ch, h.victimOwned.npc);
  const estate = await runEstate(client, h, victim, 'A HIRED GUN', {
    killerCh: ch,
    prelockedCharIds: opts?.prelockedCharIds || null,
  });
  let sealedVendetta = false;
  if (!victim.is_npc && victim.account_id && ch.account_id && victim.account_id !== ch.account_id) {
    const existingVend = (await client.query(
      'SELECT kills, concealed, expires_at FROM vendettas WHERE avenger_account=$1 AND target_account=$2',
      [victim.account_id, ch.account_id],
    )).rows[0];
    const priorKills = existingVend ? Number(existingVend.kills || 0) : 0;
    const kills = priorKills + 1;
    const fTier = feudTierOf(kills);
    const until = new Date(Date.now() + VENDETTA.TTL_MS * fTier.ttlMult);
    const alreadyOpen = Boolean(existingVend && !existingVend.concealed && new Date(existingVend.expires_at) > new Date());
    const concealed = !alreadyOpen;
    const upd = await client.query(
      'UPDATE vendettas SET sworn=$3, expires_at=$4, kills=$5, concealed=$6 WHERE avenger_account=$1 AND target_account=$2',
      [victim.account_id, ch.account_id, victim.name, until, kills, concealed],
    );
    if (!upd.rowCount) {
      await client.query(
        'INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills, concealed) VALUES ($1,$2,$3,$4,$5,$6)',
        [victim.account_id, ch.account_id, victim.name, until, kills, true],
      );
    }
    sealedVendetta = concealed;
    await h.notify(client, estate.heirId, 'sealed_vendetta', {
      for: victim.name,
      concealed,
      days: Math.round(VENDETTA.TTL_MS * fTier.ttlMult / 86400000),
    });
  }
  await h.notify(client, victim.id, 'whacked', { from: 'a hired gun' });
  bus.emit('streets', { type: 'kill', by: 'a hired gun', victim: victim.name });
  return { ok: true, ...terms, hit: true, killed: true, ...(sealedVendetta ? { sealedVendetta: true } : {}), ...(grudges.length ? { grudges } : {}),
    estate: { heirId: estate.heirId } };
}

export async function huntWanted(pool: DbPool) {
  const p = Number(process.env.WANTED_HUNT_P ?? LOAN.WANTED_HUNT_P);
  const marks = (await pool.query("SELECT id FROM characters WHERE alive AND wanted_until > now()")).rows;
  let killed = 0, absorbed = 0, revived = 0;
  for (const m of marks) {
    if (Math.random() >= p) continue; // no hunter came for them this tick
    try {
      let outcome: DomainValue = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = await pool.connect();
        let retry = false;
        try {
          await client.query('BEGIN');
          const peekVictim = (await client.query(
            'SELECT id, account_id, guarded_by, guarded_until FROM characters WHERE id=$1 AND alive',
            [m.id],
          )).rows[0];
          if (!peekVictim) {
            await client.query('COMMIT');
            break;
          }
          const peekGuardId = (peekVictim.guarded_by && peekVictim.guarded_until && new Date(peekVictim.guarded_until) > new Date())
            ? String(peekVictim.guarded_by)
            : null;
          // F188 & F097: lock victim, bodyguard, and death-cleanup external characters in canonical characters.id ASC order before account_persistent.
          const lockedChars = await preLockVictimDeathCharacters(client, String(m.id), peekGuardId ? [peekGuardId] : []);
          const victim = (await client.query<CharacterRecord>('SELECT * FROM characters WHERE id=$1 AND alive', [m.id])).rows[0];
          const liveGuardId = (victim?.guarded_by && victim.guarded_until && new Date(victim.guarded_until) > new Date())
            ? String(victim.guarded_by)
            : null;
          if (liveGuardId && !lockedChars.has(liveGuardId)) {
            await client.query('ROLLBACK');
            retry = true;
            continue;
          }
          const bleeding = victim
            ? Boolean((await client.query("SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1", [victim.id])).rows[0])
            : false;
          if (victim && isWanted(victim) && !bleeding && !safeHoused(victim) && !witproActive(victim) && !penSafe(victim) && !inHole(victim) && !hospitalized(victim) && !jailed(victim)) {
            const guardAcctId = liveGuardId
              ? (await client.query('SELECT account_id FROM characters WHERE id=$1 AND alive', [liveGuardId])).rows[0]?.account_id
              : null;
            const acctIdsToLock = [...new Set([String(victim.account_id), ...(guardAcctId ? [String(guardAcctId)] : [])])].sort();
            const lockedAccts = new Set<string>();
            let victimAcct: DomainValue = null;
            for (const aid of acctIdsToLock) {
              const row = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid])).rows[0];
              lockedAccts.add(aid);
              if (aid === String(victim.account_id)) victimAcct = row;
            }
            const victimOwned = await loadOwned(client, victim);
            const h = { ledger, notify, track, victimAcct, victimOwned };
            const guard = await bodyguardAbsorbs(client, h, { id: null } as DomainValue, victim, {
              prelockedCharIds: lockedChars,
              prelockedAcctIds: lockedAccts,
            });
            if (guard) {
              if (!guard.stillStanding) {
                await client.query('UPDATE characters SET guarded_by=NULL, guarded_until=NULL WHERE id=$1', [victim.id]);
              }
              outcome = { kind: 'absorbed' };
            } else {
              const sGuard = await activeGuardSoldier(client, victim.id);
              if (sGuard) {
                await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1', [String(victim.id)]);
                await client.query(
                  'UPDATE soldiers SET injured_until=$2 WHERE id=$1',
                  [sGuard.id, new Date(Date.now() + 2 * 3600 * 1000)],
                );
                await notify(client, victim.id, 'attempt', { from: 'a bounty hunter', dmg: 0, soldier: sGuard.name, kia: false });
                outcome = { kind: 'absorbed' };
              } else if (Number(victimAcct.respawn_tokens || 0) > 0 && Number(victimAcct.season_revives_used || 0) < MAX_REVIVES_PER_SEASON) {
                await client.query('UPDATE account_persistent SET respawn_tokens = respawn_tokens - 1, season_revives_used = season_revives_used + 1 WHERE account_id=$1', [victim.account_id]);
                await client.query('UPDATE characters SET health=100 WHERE id=$1', [victim.id]);
                await notify(client, victim.id, 'revived', { from: 'a bounty hunter' });
                outcome = { kind: 'revived' };
              } else {
                await runEstate(client, h, victim, 'A BOUNTY HUNTER', { prelockedCharIds: lockedChars });
                await persistAccountFields(client, victim.account_id, victimAcct, ESTATE_ACCOUNT_FIELDS);
                outcome = { kind: 'killed', name: victim.name };
              }
            }
          }
          await client.query('COMMIT');
        } catch (txErr: DomainValue) {
          await client.query('ROLLBACK').catch(() => {});
          if (txErr instanceof GameError && txErr.code === 'contention' && attempt === 0) {
            retry = true;
          } else {
            throw txErr;
          }
        } finally {
          client.release();
        }
        if (!retry) break;
      }
      if (outcome?.kind === 'absorbed') absorbed++;
      if (outcome?.kind === 'revived') revived++;
      if (outcome?.kind === 'killed') { killed++; bus.emit('streets', { type: 'kill', by: 'a bounty hunter', victim: outcome.name }); }
    } catch (e: DomainValue) { console.error('huntWanted', m.id, e.message); }
  }
  return { killed, absorbed, revived, marks: marks.length };
}

// ═══════════════════ BUSTING (§7.8) ═══════════════════
export async function bust(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  if (jailed(ch)) throw new GameError('jailed', "You're in the same cage.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to spring anybody — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const preview = rescueQuote(ch, victim);
  if (!preview.jailed) throw new GameError('free', 'They already walked.');
  const bustCap = M3.BUST_ATTEMPTS_DAY || 0;
  if (bustCap > 0) {
    const used = bustSpentToday(ch);
    if (used + 1 > bustCap) {
      const wait = bustRefillSeconds(ch);
      throw new GameError('bust_cap',
        `You've pushed your luck at the jailhouse today — the guards know your face. ${bustCap} tries a day, and the next one is ${Math.ceil(wait / 60)}m out.`,
        { refillSeconds: wait, attemptsDay: bustCap });
    }
    await client.query('UPDATE characters SET bust_used=$2, bust_at=now() WHERE id=$1', [ch.id, used + 1]);
    ch.bust_used = used + 1; ch.bust_at = new Date();
  }
  const { chance, reward } = preview;
  const roll = Math.random();
  await h.rngLog(client, ch.id, `bust:${victim.id}`, roll, roll < chance ? 'success' : 'fail');
  if (roll < chance) {
    ch.cash = Number(ch.cash) + reward;
    gainRespect(h, ch, 3);
    ch.busts = (Number(ch.busts) || 0) + 1;
    victim.jail_until = null;
    victim.hole_until = null;
    await detachFreedInmateFromBreaks(client, victim.id);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'bust:reward' });
    await h.bumpDaily(client, ch.id, 'bust');
    await h.notify(client, victim.id, 'busted', { from: ch.name });
    bus.emit('streets', { type: 'bust', by: ch.name, freed: victim.name });
    return { ok: true, bust: true, success: true, reward, busts: ch.busts, attemptsLeft: bustAttemptsLeft(ch) };
  }
  ch.jail_until = new Date(Date.now() + M3.BUST_FAIL_JAIL_S * 1000);
  return { ok: true, bust: true, success: false, jailSeconds: M3.BUST_FAIL_JAIL_S, attemptsLeft: bustAttemptsLeft(ch) };
}

// ═══════════════════ THE EXCHANGE (§5.4 — escrowed order book) ═══════════════════

// ══════════ THE STREET WAR — grand theft, PvP (omerta-street-rivals-design.md §2) ══════════
export async function stealCar(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  const T = RIVALS.CAR_THEFT;
  assertStreetActor(ch, { energy: T.ENERGY, msgs: {
    witpro: "You're in protective custody — the marshals didn't relocate you to boost cars.",
    energy: `Boosting takes ${T.ENERGY} energy.` } });
  const ironCool = coolLeft(new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS);
  if (ironCool)
    throw new GameError('cooldown', `The heat's still on from the last job — lay off the iron for ${coolWait(ironCool)}.`, { cooldownSeconds: ironCool });
  if (h.owned.cars.length >= CONSTANTS.GARAGE_CAP)
    throw new GameError('full', `The garage holds ${CONSTANTS.GARAGE_CAP} — theft is opportunism, not a purchase. Make room first.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (safeHoused(victim)) throw new GameError('safe', "They've gone to ground — their garage is locked down.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — their garage is quiet until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', 'They vanished into witness protection — the marshals took the cars too.');
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('crew', "They run with your crew. Omertà.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct?.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars boosting their cars — break the pact first.');
  }
  if (levelOf(Number(victim.respect)) < RIVALS.VICTIM_MIN_LVL)
    throw new GameError('rookie', "A corner kid's beater isn't worth the heat — pick a made mark.");
  if (victim.car_stolen_at && Date.now() - new Date(victim.car_stolen_at).getTime() < T.VICTIM_SHIELD_MS)
    throw new GameError('shielded', 'Their block is crawling with cops after the last job — come back another night.');
  const vHl = !victim.is_npc && victim.account_id
    ? (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [victim.account_id])).rows[0]
    : null;
  const heirloomCarId = vHl?.heirloom_car_id ? String(vHl.heirloom_car_id) : null;
  const rawCars = (await client.query(
    `SELECT * FROM cars
      WHERE character_id=$1
        AND ($2::text IS NULL OR id<>$2)
        AND NOT listed
        AND NOT pledged
        AND NOT minted_onchain
        AND NOT EXISTS (
          SELECT 1
            FROM convoy_contracts cc
            JOIN convoys cv ON cv.id = cc.convoy_id
           WHERE cc.lead_car_id = cars.id
             AND cv.status IN ('loading', 'transit')
        )
      ORDER BY id
      FOR UPDATE`,
    [victim.id, heirloomCarId],
  )).rows;
  const cars: DomainValue[] = [];
  for (const c of rawCars) {
    if (await isCarInOpenGrandPrix(client, c.id)) continue;
    cars.push(c);
  }
  if (!cars.length) throw new GameError('no_car', 'They keep nothing on the street worth taking.');
  const car = cars[Math.floor(Math.random() * cars.length)];
  ch.energy = Number(ch.energy) - T.ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + T.HEAT);
  ch.gta_at = new Date(); // the attempt burns the window win or lose, exactly like a street boost
  const val = carVal(car.model_id, car.trim_id);
  const cun = effectiveStat(ch, 'cunning', h.owned, { pvpScale: 0.5 });
  const spd = effectiveStat(ch, 'speed', h.owned, { pvpScale: 0.5 });
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const p = Number(process.env.CAR_THEFT_P
    ?? Math.min(T.MAX_P, Math.max(T.MIN_P, (T.BASE_P + (cun + spd / 2) / T.STAT_SCALE - Math.sqrt(Math.max(0, val)) / T.ALARM_DIV)
      * (revenge ? RIVALS.REVENGE_ATK_MULT : 1))));
  const roll = Math.random();
  await h.rngLog(client, ch.id, `cartheft:${victim.id}`, roll, roll < p ? `stole ${car.model_id} (P ${p.toFixed(3)})` : `caught (P ${p.toFixed(3)})`);
  if (roll < p) {
    await client.query(
      'UPDATE cars SET character_id=$2, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [car.id, ch.id]);
    if (String(victim.getaway_car_id || '') === String(car.id)) {
      victim.getaway_car_id = null;
      await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [victim.id]);
    }
    await client.query('UPDATE characters SET car_stolen_at=now() WHERE id=$1', [victim.id]);
    h.owned.cars.push({ ...car, character_id: ch.id, race_limit: null, pink_slip: false, nos: 0 });
    h.victimOwned.cars = (h.victimOwned.cars || []).filter((c: DomainValue) => c.id !== car.id); // keep the in-memory fleet honest
    await logCarCollect(client, ch.id, car.id); // THE COLLECTION — the sixth car-transfer site
    await h.notify(client, victim.id, 'car_stolen', { from: ch.name, model: car.model_id, name: carOf(car.model_id)?.name });
    await recordRival(client, victim.account_id, ch, 'car_theft', { model: car.model_id });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR);
    bus.emit('streets', { type: 'car_theft', by: ch.name, on: victim.name });
    return { ok: true, win: true, theft: true, car: { id: car.id, model: car.model_id, name: carOf(car.model_id)?.name || car.model_id, trim: car.trim_id, dmg: Number(car.dmg) }, revenge };
  }
  ch.jail_until = new Date(Date.now() + T.JAIL_S * 1000);
  await h.notify(client, victim.id, 'car_theft_failed', { from: ch.name });
  await recordRival(client, victim.account_id, ch, 'car_theft', { failed: true });
  return { ok: true, win: false, theft: true, jailedS: T.JAIL_S };
}

// ══════════ THE STREET WAR step two (omerta-street-rivals-design.md §4) ══════════

async function assertStreetCrime(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext, energy: DomainValue) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  assertStreetActor(ch, { energy });
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (safeHoused(victim)) throw new GameError('safe', "They've gone to ground — nothing of theirs is out in the open.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim)) throw new GameError('crew', "They run with your crew. Omertà.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct?.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars moving against their people — break the pact first.');
  }
  if (levelOf(Number(victim.respect)) < RIVALS.VICTIM_MIN_LVL)
    throw new GameError('rookie', "Nothing worth taking off a corner kid — pick a made mark.");
}

function stealthContest(ch: CharacterRecord, victim: CharacterRecord, h: ActionContext, revenge = false) {
  const eff = (st: 'cunning' | 'speed') => effectiveStat(ch, st, h.owned, { pvpScale: 0.5 });
  const vEff = (st: 'cunning' | 'speed') => effectiveStat(victim, st, h.victimOwned, { pvpScale: 0.5 });
  return { atk: (eff('cunning') + eff('speed') * 0.5 + Math.random() * 25) * (revenge ? RIVALS.REVENGE_ATK_MULT : 1),
           def: vEff('cunning') + vEff('speed') * 0.5 + Math.random() * 25 };
}

export async function robTrunk(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const TR = RIVALS.TRUNK;
  await assertStreetCrime(ch, victim, client, h, TR.ENERGY);
  if (victim.loc !== ch.loc) throw new GameError('district', "They're not in this district — track down their freight first.");
  if (jailed(victim)) throw new GameError('jailed', "They're in lockup — the freight went in with them.");
  if (penSafe(victim) || inHole(victim)) throw new GameError('protected', "They're locked down where you can't reach.");
  if (victim.trunk_robbed_at && Date.now() - new Date(victim.trunk_robbed_at).getTime() < TR.SHIELD_MS)
    throw new GameError('shielded', 'They just got turned over — the freight moved to safe hands for the night.');
  const rawLines = (await client.query(
    'SELECT good_id, qty FROM character_cargo WHERE character_id=$1 AND qty > 0', [victim.id])).rows;
  const actorLvl = levelOf(Number(ch.respect));
  const lines = rawLines.filter((l: DomainValue) => actorLvl >= goodMinLevelOf(l.good_id));
  if (!rawLines.length) throw new GameError('empty', "They're not carrying freight.");
  if (!lines.length) throw new GameError('level', 'Their freight is above your level to move.');
  const free = trunkCap(h) - Object.values(h.owned.cargo).reduce((a: DomainValue, n: DomainValue) => a + (n || 0), 0);
  if (free <= 0) throw new GameError('cargo', 'Your own trunk is full — where would you even put it?');
  ch.energy = Number(ch.energy) - TR.ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + TR.HEAT);
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const { atk, def } = stealthContest(ch, victim, h, revenge);
  await h.rngLog(client, ch.id, `trunkrob:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');
  if (atk > def) {
    const line = lines[Math.floor(Math.random() * lines.length)];
    const take = Math.min(Number(line.qty), free);
    const vLeft = Number(line.qty) - take;
    await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [victim.id, line.good_id]);
    if (vLeft > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [victim.id, line.good_id, vLeft]);
    const mine = (h.owned.cargo[line.good_id] || 0) + take;
    await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [ch.id, line.good_id]);
    await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [ch.id, line.good_id, mine]);
    h.owned.cargo[line.good_id] = mine;
    if (h.victimOwned?.cargo) h.victimOwned.cargo[line.good_id] = vLeft;
    await client.query('UPDATE characters SET trunk_robbed_at=now() WHERE id=$1', [victim.id]);
    await h.notify(client, victim.id, 'trunk_robbed', { from: ch.name, good: line.good_id, qty: take });
    await recordRival(client, victim.account_id, ch, 'trunk_rob', { good: line.good_id, qty: take });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR);
    bus.emit('streets', { type: 'trunk_rob', by: ch.name, on: victim.name });
    return { ok: true, win: true, trunk: true, good: line.good_id, qty: take, revenge };
  }
  ch.jail_until = new Date(Date.now() + TR.JAIL_S * 1000);
  await h.notify(client, victim.id, 'trunk_rob_failed', { from: ch.name });
  await recordRival(client, victim.account_id, ch, 'trunk_rob', { failed: true });
  return { ok: true, win: false, trunk: true, jailedS: TR.JAIL_S };
}

export async function stealBoat(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const BT = RIVALS.BOAT_THEFT, C = RIVALS.CAR_THEFT;
  await assertStreetCrime(ch, victim, client, h, BT.ENERGY);
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `Boats are stolen where they float — ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  const boatCool = coolLeft(new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS);
  if (boatCool)
    throw new GameError('cooldown', `The heat's still on from the last job — lay off for ${coolWait(boatCool)}.`, { cooldownSeconds: boatCool });
  const fleet = Number((await client.query('SELECT COUNT(*) n FROM boats WHERE character_id=$1 AND NOT minted_onchain', [ch.id])).rows[0].n);
  if (fleet >= PORT.FLEET_MAX + (Number(ch.berths) || 0))
    throw new GameError('fleet', 'Your berths are full — theft is opportunism, not a purchase.');
  if (victim.car_stolen_at && Date.now() - new Date(victim.car_stolen_at).getTime() < C.VICTIM_SHIELD_MS)
    throw new GameError('shielded', 'The harbor patrol is crawling over their berths after the last job.');
  const boats = (await client.query(
    'SELECT * FROM boats WHERE character_id=$1 AND run_until IS NULL AND NOT minted_onchain AND NOT listed ORDER BY id FOR UPDATE',
    [victim.id])).rows;
  if (!boats.length) throw new GameError('no_boat', 'Nothing of theirs is tied up at the docks.');
  const boat = boats[Math.floor(Math.random() * boats.length)];
  ch.energy = Number(ch.energy) - BT.ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + BT.HEAT);
  ch.gta_at = new Date(); // the attempt burns the GTA window win or lose — the stealCar rule
  const spec = boatOf(boat.kind);
  const cun = effectiveStat(ch, 'cunning', h.owned, { pvpScale: 0.5 });
  const spd = effectiveStat(ch, 'speed', h.owned, { pvpScale: 0.5 });
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const p = Number(process.env.CAR_THEFT_P
    ?? Math.min(C.MAX_P, Math.max(C.MIN_P, (C.BASE_P + (cun + spd / 2) / C.STAT_SCALE - Math.sqrt(Math.max(0, spec?.cost || 0)) / C.ALARM_DIV)
      * (revenge ? RIVALS.REVENGE_ATK_MULT : 1))));
  const roll = Math.random();
  await h.rngLog(client, ch.id, `boattheft:${victim.id}`, roll, roll < p ? `stole ${boat.kind} (P ${p.toFixed(3)})` : `caught (P ${p.toFixed(3)})`);
  if (roll < p) {
    const offer = (await client.query('SELECT fee FROM port_rendezvous_offers WHERE boat_id=$1 FOR UPDATE', [boat.id])).rows[0];
    if (offer) {
      await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [boat.id]);
      const offerFee = Math.floor(Number(offer.fee || 0));
      if (offerFee > 0) {
        victim.cash = Number(victim.cash) + offerFee;
        await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: offerFee, reason: 'port:rendezvous:refund', counterparty: boat.id });
      }
    }
    await client.query('UPDATE boats SET character_id=$2, rendezvous=false WHERE id=$1', [boat.id, ch.id]);
    await client.query('DELETE FROM port_intercepts WHERE boat_id=$1', [boat.id]);
    await client.query('UPDATE characters SET car_stolen_at=now() WHERE id=$1', [victim.id]);
    await h.notify(client, victim.id, 'boat_stolen', { from: ch.name, kind: boat.kind, kindName: spec?.name || boat.kind });
    await recordRival(client, victim.account_id, ch, 'boat_theft', { kind: boat.kind });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR);
    bus.emit('streets', { type: 'boat_theft', by: ch.name, on: victim.name });
    return { ok: true, win: true, boatTheft: true, boat: { id: boat.id, kind: boat.kind, name: spec?.name || boat.kind }, revenge };
  }
  ch.jail_until = new Date(Date.now() + BT.JAIL_S * 1000);
  await h.notify(client, victim.id, 'boat_theft_failed', { from: ch.name });
  await recordRival(client, victim.account_id, ch, 'boat_theft', { failed: true });
  return { ok: true, win: false, boatTheft: true, jailedS: BT.JAIL_S };
}

export async function sabotage(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const SB = RIVALS.SABOTAGE;
  await assertStreetCrime(ch, victim, client, h, SB.ENERGY);
  if (victim.loc !== ch.loc) throw new GameError('district', "They're not in this district — travel there before wrecking their stable.");
  if (victim.sabotaged_at && Date.now() - new Date(victim.sabotaged_at).getTime() < SB.SHIELD_MS)
    throw new GameError('shielded', 'Their people are on alert after the last incident.');
  const racers = (await client.query(
    `SELECT id, name FROM racers WHERE character_id=$1
       AND (injured_until IS NULL OR injured_until < now()) ORDER BY id FOR UPDATE`, [victim.id])).rows;
  const fightersLocked = (await client.query(
    `SELECT id, name FROM fighters WHERE character_id=$1
       AND (injured_until IS NULL OR injured_until < now())
       AND (booked_until IS NULL OR booked_until < now()) ORDER BY id FOR UPDATE`, [victim.id])).rows;
  const reservedFighters = await reservedBoxingFighterIds(client);
  const fighters = fightersLocked.filter((f: DomainValue) => !reservedFighters.has(String(f.id)));
  const targets = [...racers.map((r: DomainValue) => ({ ...r, what: 'racer' })), ...fighters.map((f: DomainValue) => ({ ...f, what: 'fighter' }))];
  if (!targets.length) throw new GameError('nothing', 'They keep no stable worth wrecking.');
  ch.energy = Number(ch.energy) - SB.ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + SB.HEAT);
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const { atk, def } = stealthContest(ch, victim, h, revenge);
  await h.rngLog(client, ch.id, `sabotage:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');
  if (atk > def) {
    const t = targets[Math.floor(Math.random() * targets.length)];
    const injuredUntil = new Date(Date.now() + SB.INJURY_MS);
    if (t.what === 'racer') await client.query('UPDATE racers SET injured_until=$2 WHERE id=$1', [t.id, injuredUntil]);
    else await client.query('UPDATE fighters SET injured_until=$2 WHERE id=$1', [t.id, injuredUntil]);
    await client.query('UPDATE characters SET sabotaged_at=now() WHERE id=$1', [victim.id]);
    await h.notify(client, victim.id, 'sabotaged', { from: ch.name, name: t.name, what: t.what });
    await recordRival(client, victim.account_id, ch, 'sabotage', { name: t.name, what: t.what });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR);
    bus.emit('streets', { type: 'sabotage', by: ch.name, on: victim.name });
    return { ok: true, win: true, sabotage: true, what: t.what, name: t.name, revenge };
  }
  ch.jail_until = new Date(Date.now() + SB.JAIL_S * 1000);
  await h.notify(client, victim.id, 'sabotage_failed', { from: ch.name });
  await recordRival(client, victim.account_id, ch, 'sabotage', { failed: true });
  return { ok: true, win: false, sabotage: true, jailedS: SB.JAIL_S };
}

// ── DEFERRED KILL EXECUTION, RESCUE & BLEED-OUT RESOLUTION (Track A3) ──
async function executeKill(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue) {
  const {
    fired = 0, effective = 0, btk = 1, gunFp = 0, jammed = false, decoyArmed = false,
    soldierIntercept = null, fireModifiers = [], fireHeat = 0, shootCdSeconds = 0,
    isHeirloomGun = false, bully = false, gap = 0, revWindow = false,
  } = ctx || {};
  const vicLvl = levelOf(Number(victim.respect));
  const crossCohort = Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag);
  const rep = bully ? 0 : Math.max(10, vicLvl * 2);
  const lootable = vicLvl >= (M3.LOOT_MIN_LVL || 0);
  let preservedHeirloomCarId: string | null = null;
  if (!victim.is_npc && victim.account_id) {
    const vHl = (await client.query('SELECT heirloom_car_id, cash_vault_annex FROM dynasty_heirlooms WHERE account_id=$1', [victim.account_id])).rows[0];
    if (vHl?.heirloom_car_id) {
      const vEst = (await client.query('SELECT features FROM estates WHERE account_id=$1', [victim.account_id])).rows[0];
      const vFeats = String(vEst?.features || '').split(',').map((s: string) => s.trim());
      if (vHl.cash_vault_annex || vFeats.includes('vault') || vFeats.includes('trophy_room')) {
        preservedHeirloomCarId = String(vHl.heirloom_car_id);
      }
    }
  }
  const choppableCars = (h.victimOwned.cars || []).filter(
    (c: DomainValue) => !c.pledged && !c.minted_onchain && (!preservedHeirloomCarId || String(c.id) !== preservedHeirloomCarId),
  );
  const chop = (lootable && !crossCohort) ? Math.floor(fleetValue(choppableCars) * M3.CHOP_RATE) : 0;
  if (rep > 0) gainRespect(h, ch, rep);
  if (chop > 0) {
    ch.cash = Number(ch.cash) + chop;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: chop, reason: 'whack:chop', counterparty: victim.id });
  }
  const inTransit = Math.min(Math.floor(Number(victim.bank_intransit || 0)), Math.floor(Number(victim.bank)));
  const seasonLootMult = seasonModOf().lootMult || 1;
  const bloodOath = (await activeDecree(client))?.id === 'blood_oath' ? (COMMISSION.BLOOD_OATH_LOOT_MULT || 1) : 1;
  let insuredRow: { loadout_insured_until?: string | Date | null } | undefined;
  await client.query('SAVEPOINT kill_insured');
  try {
    insuredRow = (await client.query(
      'SELECT loadout_insured_until FROM character_tactical_state WHERE actor_id=$1',
      [String(victim.id)],
    )).rows[0] as { loadout_insured_until?: string | Date | null } | undefined;
    await client.query('RELEASE SAVEPOINT kill_insured');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT kill_insured').catch(() => {});
    await client.query('RELEASE SAVEPOINT kill_insured').catch(() => {});
  }
  const insuredMult = insuredRow?.loadout_insured_until && new Date(insuredRow.loadout_insured_until).getTime() > Date.now() ? 0.65 : 1;
  const cashLootRate = Math.min(0.5, M3.CASH_LOOT_RATE * seasonLootMult * bloodOath * insuredMult);
  const pocketLoot = lootable ? Math.floor(Number(victim.cash) * cashLootRate) : 0;
  const transitLoot = lootable ? Math.floor(inTransit * cashLootRate) : 0;
  const rawLoot = pocketLoot + transitLoot;
  let loot = 0;
  let crossCohortLootTax = 0;
  if (rawLoot > 0) {
    victim.cash = Number(victim.cash) - pocketLoot;
    victim.bank = Number(victim.bank) - transitLoot;
    victim.bank_intransit = Math.max(0, inTransit - transitLoot);
    if (crossCohort) {
      // R4-H7-002: Never funnel PvP cash loot across Human/Agent cohorts — route to street_tax after runEstate.
      crossCohortLootTax = rawLoot;
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -rawLoot, reason: 'whack:loot', counterparty: ch.id });
    } else {
      loot = rawLoot;
      ch.cash = Number(ch.cash) + rawLoot;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rawLoot, reason: 'whack:loot', counterparty: victim.id });
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -rawLoot, reason: 'whack:loot', counterparty: ch.id });
    }
  }
  await refundOpenAuctionBidsAtDeath(client, victim.account_id, h.victimAcct);
  await cancelQueuedWithdrawalsAtDeath(client, victim.account_id, h.victimAcct, h);
  const liquid = Number(h.victimAcct.omr), unbonding = Number(h.victimAcct.unbonding || 0);
  const staked = Number(h.victimAcct.staked || 0);
  const idleRate = Math.min(1, M3.OMR_LOOT_IDLE * seasonLootMult);
  const commRate = Math.min(1, M3.OMR_LOOT_COMMITTED * seasonLootMult);
  const idleLoot = lootable ? Math.floor((liquid + unbonding) * idleRate) : 0;
  const stakeLoot = lootable ? Math.floor(staked * commRate) : 0;
  const rawOmrLoot = idleLoot + stakeLoot;
  let omrLoot = 0;
  let omrLootBurned = 0;
  if (rawOmrLoot > 0) {
    const fromLiquid = Math.min(idleLoot, liquid);
    h.victimAcct.omr = liquid - fromLiquid;
    h.victimAcct.unbonding = unbonding - (idleLoot - fromLiquid);
    h.victimAcct.staked = staked - stakeLoot;
    if (crossCohort) {
      // R4-H7-002: Burn cross-cohort $OMR death-loot to death:duty instead of crediting killer (mirrors R2-H6-003).
      omrLootBurned = rawOmrLoot;
      await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -rawOmrLoot, reason: 'death:duty', counterparty: ch.id });
    } else {
      omrLoot = rawOmrLoot;
      h.acct.omr = Number(h.acct.omr) + rawOmrLoot;
      await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: rawOmrLoot, reason: 'whack:loot', counterparty: victim.id });
      await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -rawOmrLoot, reason: 'whack:loot', counterparty: ch.id });
    }
  }
  let gearLoot: DomainValue = null;
  const gearRoll = Math.random();
  if (lootable && !crossCohort && gearRoll < Number(process.env.GEAR_LOOT_CHANCE ?? M3.GEAR_LOOT_CHANCE)) {
    const vg = (await client.query('SELECT gear_id FROM account_gear WHERE account_id=$1 AND NOT minted_onchain AND NOT listed', [victim.account_id])).rows.map((x: DomainValue) => x.gear_id);
    const killerGearRows = (await client.query('SELECT gear_id FROM account_gear WHERE account_id=$1', [h.accountId])).rows;
    const killerHas = new Set([
      ...(h.owned.gear || []),
      ...(h.owned.gearOnchain || []),
      ...killerGearRows.map((x: DomainValue) => x.gear_id),
    ]);
    const takeable = vg.filter((g: DomainValue) => !killerHas.has(g));
    if (takeable.length) {
      gearLoot = takeable[Math.floor(Math.random() * takeable.length)];
      await client.query('DELETE FROM account_gear WHERE account_id=$1 AND gear_id=$2', [victim.account_id, gearLoot]);
      await client.query('INSERT INTO account_gear (account_id, gear_id) VALUES ($1,$2)', [h.accountId, gearLoot]);
      h.victimOwned.gear = (h.victimOwned.gear || []).filter((g: DomainValue) => g !== gearLoot);
      h.owned.gear = [...(h.owned.gear || []), gearLoot];
    }
  }
  await h.rngLog(client, ch.id, `gearloot:${victim.id}`, gearRoll, gearLoot ? `looted ${gearLoot}` : 'none');
  let contraLoot = 0;
  const vContra = (lootable && !crossCohort) ? Math.floor(Number(victim.contraband) || 0) : 0;
  if (vContra > 0) {
    contraLoot = Math.floor(vContra * PORT.STEP5.CONTRA_LOOT_RATE);
    if (contraLoot > 0) {
      await client.query('UPDATE characters SET contraband = contraband - $2 WHERE id=$1', [victim.id, contraLoot]);
      await client.query('UPDATE characters SET contraband = contraband + $2 WHERE id=$1', [ch.id, contraLoot]);
    }
  }
  let matLoot = 0;
  const vMat = (lootable && !crossCohort) ? Math.floor(Number(victim.shipment) || 0) : 0;
  if (vMat > 0) {
    matLoot = Math.floor(vMat * SHIPMENT.LOOT_RATE);
    if (matLoot > 0) {
      await client.query('UPDATE characters SET shipment = $2 WHERE id=$1', [victim.id, vMat - matLoot]);
      ch.shipment = Number(ch.shipment || 0) + matLoot;
    }
  }
  let hotLoot = 0;
  const vHot = (lootable && !crossCohort) ? Math.floor(Number(victim.heist_loot) || 0) : 0;
  if (vHot > 0) {
    hotLoot = Math.floor(vHot * HEIST_LOOT_RATE);
    if (hotLoot > 0) {
      await client.query('UPDATE characters SET heist_loot = heist_loot - $2 WHERE id=$1', [victim.id, hotLoot]);
      await client.query('UPDATE characters SET heist_loot = heist_loot + $2 WHERE id=$1', [ch.id, hotLoot]);
    }
  }
  const empireLootRaw = crossCohort ? null : await sackEmpire(client, ch, victim, h);
  const sackedFrontId = (empireLootRaw && !empireLootRaw.salvageOnly && !empireLootRaw.razedOnly && empireLootRaw.id)
    ? String(empireLootRaw.id)
    : null;
  const empireLoot = empireLootRaw
    ? (() => { const { id: _id, ...pub } = empireLootRaw; return pub; })()
    : null;
  if (empireLoot && !empireLoot.salvageOnly) {
    await h.notify(client, ch.id, 'sacked', { kind: empireLoot.kind, name: empireLoot.name, from: victim.name });
    bus.emit('streets', { type: 'sacked', by: ch.name, on: victim.name, front: empireLoot.name });
  }
  const { total: bounty, directed } = await claimBounty(client, h, ch, victim.id, ['hospitalize', 'kill']);
  let ammoBack = 0;
  if (bounty > 0 && M3.CONTRACT_AMMO_REBATE > 0) {
    ammoBack = Math.floor(fired * M3.CONTRACT_AMMO_REBATE);
    if (ammoBack > 0) {
      ch.ammo = Number(ch.ammo) + ammoBack;
      await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: ammoBack, reason: 'contract:rebate', counterparty: victim.id });
    }
  }
  const vend = (await client.query(
    'SELECT sworn FROM vendettas WHERE avenger_account=$1 AND target_account=$2 AND NOT COALESCE(concealed, false) AND expires_at > now()',
    [ch.account_id, victim.account_id])).rows[0];
  if (vend) {
    await client.query('DELETE FROM vendettas WHERE avenger_account=$1 AND target_account=$2', [ch.account_id, victim.account_id]);
    await bumpHonor(client, ch, HONOR.VENDETTA_SETTLE);
    await h.notify(client, ch.id, 'vendetta_settled', { for: vend.sworn, killed: victim.name });
    bus.emit('streets', { type: 'vendetta_settled', by: ch.name, on: victim.name, for: vend.sworn });
  }
  if (isHeirloomGun) {
    await client.query(
      'UPDATE dynasty_heirlooms SET kills_logged = COALESCE(kills_logged, 0) + 1 WHERE account_id=$1',
      [ch.account_id],
    );
  }
  const hit = await awardHitmanRep(client, h, ch, victim, vicLvl, directed, !!vend, { noRep: bully, crossCohort });
  await bumpMastery(client, h, ch, 'wetwork', 'fire');
  await bumpCrewObjective(client, h, ch, { kills: 1 });
  await bumpStanding(client, h, ch, 'fixer', 5, { action: 'kill' });
  await bumpStanding(client, h, ch, 'doc', -UNDERWORLD.STEP2.RIVAL_LOSS);
  const grudges = await bearGrudges(client, h, ch, h.victimOwned.npc);
  const kGangId = ctx?.attackerGangId || h.owned.gangId;
  const vGangId = ctx?.victimGangId || h.victimOwned.gangId;
  await h.notify(client, victim.id, 'whacked', { from: ch.name });
  await recordRival(client, victim.account_id, ch, 'kill', {});
  if (bully && !ctx?.bullyRecorded) {
    await recordRival(client, victim.account_id, ch, 'bully', { gap });
  }
  const wits = (await client.query('SELECT id FROM characters WHERE alive AND id<>$1 AND id<>$2 LIMIT 20', [ch.id, victim.id])).rows;
  for (const w of wits.sort(() => Math.random() - 0.5).slice(0, 3))
    await h.notify(client, w.id, 'witness', { killer: ch.name, victim: victim.name });
  await h.track(client, ch.account_id, 'kill', { rounds: fired, btk, victim: victim.id, rep: hit.repGain, directed });
  // F190: score war kills inside runEstate's unified sorted districts -> gangs lock pass so gangs is never held across runEstate's earlier locks.
  const estate = await runEstate(client, h, victim, ch.name, {
    killerCh: ch,
    vendetta: true,
    loot: !crossCohort,
    bloodOathMult: bloodOath,
    warKillAttackerGangId: (kGangId && vGangId && kGangId !== vGangId) ? kGangId : null,
    warKillVictimGangId: (kGangId && vGangId && kGangId !== vGangId) ? vGangId : null,
    warKillFired: fired,
    sackedFrontId,
    prelockedCharIds: ctx?.prelockedCharIds || null,
  });
  if (crossCohortLootTax > 0) {
    // Canonical lock order: update singleton street_tax strictly AFTER runEstate's districts -> gangs locks.
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [crossCohortLootTax]);
  }
  const warKill = Boolean(estate.warKill);
  const warOfficerImpact = estate.warOfficerImpact || null;
  let hotLootDrop: Record<string, unknown> | null = null;
  if (!bully && !crossCohort && vicLvl >= 10) {
    await client.query('SAVEPOINT kill_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'pvp_kill',
        dropChance: 0.45,
        pityDelta: 1,
        minTier: vicLvl >= 20 ? 'rare' : 'uncommon',
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT kill_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT kill_hl').catch(() => {});
      await client.query('RELEASE SAVEPOINT kill_hl').catch(() => {});
    }
  }
  await alertMentor(client, victim.account_id, victim.name, ch.name, 'killed');
  bus.emit('streets', { type: 'kill', by: ch.name, victim: victim.name });
  const fireBreakdown = buildFireBreakdown(fired, effective, btk, gunFp, jammed, decoyArmed, Boolean(soldierIntercept), fireModifiers);
  return {
    ok: true, kill: true, rep, chop, loot, omrLoot,
    ...(crossCohort ? { crossCohort: true } : {}),
    ...(crossCohortLootTax > 0 ? { lootTaxed: crossCohortLootTax } : {}),
    ...(omrLootBurned > 0 ? { omrLootBurned } : {}),
    gearLoot, gearLootName: gearLoot ? (gearOf(gearLoot)?.name || gearLoot) : null,
    heat: fireHeat, heatNow: Number(ch.heat || 0), fired, effective, btk, energy: M3.FIRE_ENERGY, lootable,
    contraLoot, matLoot, matLootName: matLoot > 0 ? SHIPMENT.MATERIAL : null, hotLoot,
    ...(hotLootDrop ? { hotLootDrop } : {}),
    orderLoot: estate.orderLoot || 0, bounty, jammed, warKill, ...(warOfficerImpact ? { warOfficerImpact } : {}), hitman: hit, shootCdSeconds,
    levelGap: gap, zeroRep: bully,
    ...(bully ? { revengeWindowSeconds: Math.round(M3.REVENGE_WINDOW_MS / 1000) } : {}),
    ...(revWindow ? { revengeWindow: true } : {}),
    breakdown: fireBreakdown,
    ...(empireLoot ? { empireLoot } : {}), ...(ammoBack ? { ammoBack } : {}), vendetta: !!vend, ...(grudges.length ? { grudges } : {}), estate: { heirId: estate.heirId },
  };
}

export async function rescue(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch);
  if (ch.id === victim.id || ch.account_id === victim.account_id)
    throw new GameError('self', 'Someone else has to drag you off the pavement.');
  const bleed = (await client.query(
    'SELECT * FROM bleed_outs WHERE victim_id=$1 FOR UPDATE', [victim.id],
  )).rows[0];
  if (!bleed || bleed.status !== 'bleeding' || new Date(bleed.expires_at).getTime() <= Date.now())
    throw new GameError('not_bleeding', 'No rescue window is open for that target.');
  if (bleed.killer_account === ch.account_id)
    throw new GameError('killer', 'You put them down — you cannot pull them back up.');
  let bleedCtx: DomainValue = {};
  try { bleedCtx = JSON.parse(String(bleed.ctx || '{}')); } catch { bleedCtx = {}; }
  const snapshotted = Array.isArray(bleedCtx?.eligibleRescuers)
    ? bleedCtx.eligibleRescuers.map(String)
    : null;
  const rescuers = snapshotted !== null
    ? snapshotted
    : await eligibleRescuersFor(client, victim, h.victimOwned, bleed.killer_id, bleed.killer_account, bleed.started_at);
  if (!rescuers.includes(String(ch.id)))
    throw new GameError('not_ally', 'Only a family member, crewmate, spouse, or bodyguard who stood with them when they went down can pull them out.');

  await client.query(
    "UPDATE bleed_outs SET status='rescued', rescued_by=$2, resolved_at=now() WHERE victim_id=$1",
    [victim.id, ch.id],
  );
  const hospMs = 20 * 60 * 1000;
  victim.health = Math.max(1, Number(victim.health || 1));
  victim.hosp_until = new Date(Date.now() + hospMs);
  const crippledUntil = new Date(Date.now() + 2 * 3600 * 1000);
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, crippled_until) VALUES ($1,$2)
     ON CONFLICT (actor_id) DO UPDATE SET crippled_until=EXCLUDED.crippled_until`,
    [String(victim.id), crippledUntil],
  );
  await bumpHonor(client, ch, HONOR.BODYGUARD_SAVE);
  const atkGang = bleedCtx?.attackerGangId;
  const vicGang = bleedCtx?.victimGangId;
  if (atkGang && vicGang && atkGang !== vicGang) {
    await lockGangPair(client, atkGang, vicGang);
    const ag = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [atkGang])).rows[0];
    if (warActive(ag) && ag.war_with === vicGang) {
      await client.query(
        `UPDATE gangs SET war_score_us = war_score_us + CASE WHEN id=$1 THEN 2 ELSE 0 END,
                          war_score_them = war_score_them + CASE WHEN id=$2 THEN 2 ELSE 0 END
          WHERE id IN ($1,$2)`,
        [atkGang, vicGang],
      );
    }
  }
  await client.query('SAVEPOINT rescue_notify');
  try {
    await h.notify(client, victim.id, 'target_rescued', { by: ch.name, hospSeconds: 1200 });
    await h.notify(client, bleed.killer_id, 'target_rescued', { victim: victim.name, by: ch.name });
    await client.query('RELEASE SAVEPOINT rescue_notify');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT rescue_notify').catch(() => {});
    await client.query('RELEASE SAVEPOINT rescue_notify').catch(() => {});
    /* non-fatal */
  }
  bus.emit('streets', { type: 'rescued', victim: victim.name, by: ch.name });
  return { ok: true, rescued: true, victim: victim.name, hospSeconds: 1200, crippledSeconds: 7200 };
}

export async function resolveBleedOut(pool: DbPool, victimId: string) {
  const active = resolvingBleed.getStore();
  if (active?.has(victimId)) return { resolved: false };
  const nextActive = new Set(active || []);
  nextActive.add(victimId);
  return resolvingBleed.run(nextActive, async () => {
    const row = (await pool.query(
      "SELECT * FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' AND expires_at <= now()",
      [victimId],
    )).rows[0];
    if (!row) return { resolved: false };
    const killerAlive = (await pool.query(
      'SELECT id FROM characters WHERE id=$1 AND alive', [row.killer_id],
    )).rows[0];

    if (killerAlive) {
      let resolved = false;
      let fallthroughToEstate = false;
      let prelockedBleedChars: Set<string> | null = null;
      try {
        await withTwoCharacters(pool, row.killer_account, row.victim_id, async (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          if (String(ch.id) !== String(row.killer_id)) {
            fallthroughToEstate = true;
            return { ok: true, resolved: false };
          }
          const claimed = (await client.query(
            "UPDATE bleed_outs SET status='dead', resolved_at=now() WHERE victim_id=$1 AND status='bleeding' AND expires_at <= now() RETURNING *",
            [victim.id],
          )).rows[0];
          if (!claimed) return { ok: true, resolved: false };
          resolved = true;
          let ctx: DomainValue = {};
          try { ctx = JSON.parse(String(claimed.ctx || '{}')); } catch { ctx = {}; }
          const res = await executeKill(ch, victim, client, h, {
            ...ctx,
            prelockedCharIds: prelockedBleedChars,
          });
          await client.query('SAVEPOINT bleed_done_notify');
          try {
            await h.notify(client, ch.id, 'bled_out', { victim: victim.name });
            await client.query('RELEASE SAVEPOINT bleed_done_notify');
          } catch {
            await client.query('ROLLBACK TO SAVEPOINT bleed_done_notify').catch(() => {});
            await client.query('RELEASE SAVEPOINT bleed_done_notify').catch(() => {});
            /* non-fatal */
          }
          return res;
        }, {
          meet: false,
          allowBleeding: true,
          beforeCharacterLock: async (client: PoolClientLike, myId: string, targetId: string) => {
            const extraCharIds = await collectVictimDeathExternalCharIds(client, String(targetId));
            prelockedBleedChars = new Set([String(myId), String(targetId), ...extraCharIds]);
            return { extraCharIds };
          },
        });
      } catch (e: DomainValue) {
        if (e instanceof GameError && (e.code === 'no_character' || e.code === 'no_target')) {
          fallthroughToEstate = true;
        } else {
          return { resolved: false };
        }
      }
      if (!fallthroughToEstate) return { resolved };
    }

    // Killer died before bleed expired: single-victim estate resolution (no loot, bounties burned)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // F097: pre-lock victim and external death-cleanup characters in sorted characters.id ASC order before account_persistent.
      const lockedChars = await preLockVictimDeathCharacters(client, String(row.victim_id));
      const vRes = await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [row.victim_id]);
      if (!vRes.rows.length) {
        await client.query("UPDATE bleed_outs SET status='dead', resolved_at=now() WHERE victim_id=$1 AND status='bleeding'", [row.victim_id]);
        await client.query('COMMIT');
        return { resolved: false };
      }
      const victim = vRes.rows[0];
      const victimAcct = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [victim.account_id])).rows[0];
      const claimed = (await client.query(
        "UPDATE bleed_outs SET status='dead', resolved_at=now() WHERE victim_id=$1 AND status='bleeding' AND expires_at <= now() RETURNING *",
        [victim.id],
      )).rows[0];
      if (!claimed) {
        await client.query('COMMIT');
        return { resolved: false };
      }
      const victimOwned = await loadOwned(client, victim);
      await accrueAndLedger(client, victim, victimAcct, victimOwned);
      let bleedCtx: DomainValue = {};
      try { bleedCtx = JSON.parse(String(claimed.ctx || '{}')); } catch { bleedCtx = {}; }
      const atkGang = bleedCtx?.attackerGangId;
      const vicGang = bleedCtx?.victimGangId || victimOwned.gangId;
      const h: DomainValue = { ledger, notify, track, rngLog, bumpDaily, accountId: victim.account_id, acct: victimAcct, owned: victimOwned, victimAcct, victimOwned };
      await runEstate(client, h, victim, row.killer_name || 'the streets', {
        vendetta: false,
        loot: false,
        warKillAttackerGangId: (atkGang && vicGang && atkGang !== vicGang) ? atkGang : null,
        warKillVictimGangId: (atkGang && vicGang && atkGang !== vicGang) ? vicGang : null,
        prelockedCharIds: lockedChars,
      });
      await persistAccountFields(client, victim.account_id, victimAcct, ESTATE_ACCOUNT_FIELDS);
      await client.query('COMMIT');
      return { resolved: true };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });
}

export async function sweepBleedOuts(pool: DbPool) {
  const due = (await pool.query(
    "SELECT victim_id FROM bleed_outs WHERE status='bleeding' AND expires_at <= now() LIMIT 100",
  )).rows;
  let resolved = 0;
  for (const r of due) {
    try {
      const out = await resolveBleedOut(pool, String(r.victim_id));
      if (out?.resolved) resolved++;
    } catch { /* per-row isolation */ }
  }
  return { swept: resolved };
}

export async function enterSleepWindow(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (h.acct?.agent_flag) throw new GameError('agent', 'Autonomous agents do not sleep.');
  if (jailed(ch)) throw new GameError('jailed', 'You are already locked down in the Pen.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're already under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already off the grid in a safehouse — surface before going off the clock.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already under marshal protection.");
  if (isWanted(ch)) throw new GameError('wanted', 'WANTED defaulters get no quiet home block.');
  if (h.acct?.rat) throw new GameError('rat', 'Rats do not get a quiet home block.');
  const today = dayOf();
  if (Number(ch.sleep_used_day || 0) === today) {
    throw new GameError('used', 'You already used your free Off the Clock window today.');
  }
  // Unified 12h/24h shelter budget: Off the Clock shares the rolling daily shelter cap with Safehouse
  // so players cannot stack 8h Sleep + 12h Safehouse into 20h/24h permanent invulnerability.
  const cap = M3.SAFEHOUSE_DAILY_CAP_MS || 0;
  if (cap > 0) {
    const used = safehouseSpentToday(ch);
    if (used + SLEEP_WINDOW.MS > cap) {
      const leftMs = safehouseLeftMs(ch);
      const wait = safehouseRefillSeconds(ch, SLEEP_WINDOW.MS);
      throw new GameError('safe_cap',
        `Your rolling 12h daily shelter budget has ${Math.floor(leftMs / 60000)} min left — short of an 8h Off the Clock block. Refills in ${Math.ceil(wait / 60)}m.`,
        { leftMs, stayMs: SLEEP_WINDOW.MS, capMs: cap, refillSeconds: wait });
    }
    if (!await takeAccountDailyClaim(client, ch.account_id, today, 'sleep_window', 'used')) {
      throw new GameError('used', 'Your bloodline already used its free Off the Clock window today.');
    }
    ch.safehouse_used = used + SLEEP_WINDOW.MS;
    ch.safehouse_at = new Date();
  } else if (!await takeAccountDailyClaim(client, ch.account_id, today, 'sleep_window', 'used')) {
    throw new GameError('used', 'Your bloodline already used its free Off the Clock window today.');
  }
  const until = new Date(Date.now() + SLEEP_WINDOW.MS);
  ch.sleep_until = until;
  ch.sleep_used_day = today;
  await h.track(client, ch.account_id, 'sleep_window', { hours: Math.round(SLEEP_WINDOW.MS / 3600000) });
  return { ok: true, sleeping: true, sleepSeconds: Math.round(SLEEP_WINDOW.MS / 1000) };
}
