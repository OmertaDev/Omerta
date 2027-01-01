import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE TRADES — the unified 27-skill mastery board, Skill Seals, District Diaries & leaderboards.
import {
  MASTERY, REGIMEN, SKILL_SEALS, DISTRICT_DIARIES,
  masteryLvlOf, masteryXpFor, masteryRankOf, masteryLegendRankOf, disciplineLvlOf,
  tradeUnlocksOf, skillGridSummary, diaryPerksOf, maxCoatOf, dayOf,
  levelOf, energyCapOf, nerveCapOf, assetEnergyCap, ladderFx,
  inHole, jailed, hospitalized, safeHoused, witproActive,
  type DiaryTierId,
} from './rules.ts';
import { GameError, assertStreetActor, effectiveStat, masteryFx } from './game.ts';
import { grantMaterial } from './items.ts';
import { isCarInOpenGrandPrix } from './races.ts';

export function heirloomSchoolingMultOf(legendTotalXp: DomainValue, generation: DomainValue = 1): number {
  if (Number(generation || 1) < 2) return 1;
  const total = Number(legendTotalXp || 0);
  if (total >= 100000) return 1.25;
  if (total >= 25000) return 1.20;
  if (total >= 5000) return 1.15;
  if (total >= 500) return 1.10;
  return 1;
}

export async function heirloomSchoolingMult(client: { query: DbPool['query'] }, ch: CharacterRecord): Promise<number> {
  if (Number(ch?.generation || 1) < 2 || !ch?.account_id) return 1;
  const row = (await client.query('SELECT COALESCE(SUM(xp),0) s FROM mastery_legend WHERE account_id=$1', [ch.account_id])).rows[0];
  return heirloomSchoolingMultOf(row?.s, ch.generation);
}

export async function masteryBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const legend = Object.fromEntries((await client.query(
    'SELECT track_id, xp FROM mastery_legend WHERE account_id=$1', [ch.account_id]))
    .rows.map((r: DomainValue) => [r.track_id, Number(r.xp)]));
  const mine = h.owned.mastery || {};
  const sealsMap = h.owned.seals || {};
  const today = dayOf();
  const tracks = MASTERY.TRACKS.map((t: DomainValue) => {
    const xp = Number(mine[t.id] || 0);
    const lvl = masteryLvlOf(xp);
    const perk = MASTERY.PERKS[t.id];
    let mi = -1;
    for (const m of MASTERY.MILESTONES) if (lvl >= m) mi++;
    const trait = (h.owned.traits || {})[t.id] || null;
    const sealRow = sealsMap[t.id] || null;
    const sealDef = SKILL_SEALS[String(t.id)] || null;
    const sealUnlocked = lvl >= MASTERY.MAX_LVL || Boolean(sealRow);
    return {
      id: t.id, name: t.name, desc: t.desc, stat: t.stat,
      xp, lvl, rank: masteryRankOf(lvl),
      nextAt: lvl >= MASTERY.MAX_LVL ? null : masteryXpFor(lvl + 1),
      legendXp: Number(legend[t.id] || 0),
      perk: perk ? {
        what: perk.what,
        now: masteryFx(h, t.id),
        nextAt: mi < MASTERY.MILESTONES.length - 1 ? MASTERY.MILESTONES[mi + 1] : null,
        next: mi < MASTERY.MILESTONES.length - 1 ? perk.fx[mi + 1] : null,
      } : null,
      unlocks: tradeUnlocksOf(String(t.id), lvl),
      trait,
      canChooseTrait: lvl >= MASTERY.MAX_LVL && !trait,
      seal: sealDef ? {
        ...sealDef,
        unlocked: sealUnlocked,
        equipped: Boolean(sealRow?.equipped),
        usedToday: Boolean(sealRow && Number(sealRow.usedDay || 0) === today),
        ready: sealUnlocked && (!sealRow || Number(sealRow.usedDay || 0) !== today),
      } : null,
    };
  });
  const legendTotal = Object.values(legend).reduce((a: DomainValue, b: DomainValue) => a + b, 0);
  const schoolingMult = heirloomSchoolingMultOf(legendTotal, ch.generation);
  const skillGrid = skillGridSummary(
    {
      muscle: effectiveStat(ch, 'muscle', h.owned),
      cunning: effectiveStat(ch, 'cunning', h.owned),
      speed: effectiveStat(ch, 'speed', h.owned),
    },
    h.owned,
  );
  return {
    ok: true, tracks,
    skillGrid,
    maxLvl: MASTERY.MAX_LVL,
    xpDivisor: MASTERY.XP_DIVISOR,
    heirKeepBps: MASTERY.HEIR_KEEP_BPS,
    heirloomSchoolingMult: schoolingMult,
    legend: { total: legendTotal, rank: masteryLegendRankOf(legendTotal), schoolingMult, schoolingBonusPct: Math.round((schoolingMult - 1) * 100) },
    milestones: MASTERY.MILESTONES,
    traits: MASTERY.TRAITS,
    traitHeirBps: MASTERY.TRAIT_HEIR_BPS,
    statUse: (() => {
      const refill = ch.statuse_at
        ? (Date.now() - new Date(ch.statuse_at).getTime()) / 86400000 * MASTERY.STAT_USE.CAP_DAY
        : MASTERY.STAT_USE.CAP_DAY;
      const used = Math.max(0, Number(ch.statuse_used || 0) - Math.max(0, refill));
      return { capDay: MASTERY.STAT_USE.CAP_DAY, left: Math.max(0, Math.round((MASTERY.STAT_USE.CAP_DAY - used) * 100) / 100) };
    })(),
  };
}

export async function chooseTrait(ch: CharacterRecord, trackId: DomainValue, traitId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const track = MASTERY.TRACKS.find((t: DomainValue) => t.id === trackId);
  if (!track) throw new GameError('bad_track', 'No such trade.');
  if (!Object.hasOwn(MASTERY.TRAITS, traitId)) throw new GameError('bad_trait', 'Pick virtuoso or dynast.');
  const lvl = masteryLvlOf(Number(h.owned.mastery?.[trackId] || 0));
  if (lvl < MASTERY.MAX_LVL) throw new GameError('level', `Master the trade first (L${MASTERY.MAX_LVL}).`);
  if (h.owned.traits?.[trackId]) throw new GameError('chosen', 'That die is already cast.');
  await client.query('INSERT INTO character_traits (character_id, track_id, trait_id) VALUES ($1,$2,$3)',
    [ch.id, trackId, traitId]);
  if (h.owned.traits) h.owned.traits[trackId] = traitId; // keep the returned view honest (in-txn mirror)
  if (ch.account_id) {
    await client.query(
      'INSERT INTO account_skill_seals (account_id, track_id) VALUES ($1,$2) ON CONFLICT (account_id, track_id) DO NOTHING',
      [ch.account_id, trackId],
    );
    if (h.owned.seals && !h.owned.seals[trackId]) h.owned.seals[trackId] = { usedDay: 0, equipped: false };
  }
  return { ok: true, track: trackId, trackName: track.name, trait: traitId,
    name: MASTERY.TRAITS[traitId].name, desc: MASTERY.TRAITS[traitId].desc };
}

async function ensureSealUnlocked(ch: CharacterRecord, trackId: string, client: PoolClientLike, h: ActionContext) {
  const sealDef = Object.hasOwn(SKILL_SEALS, trackId) ? SKILL_SEALS[trackId] : null;
  if (!sealDef) throw new GameError('bad_track', 'No such trade seal.');
  let row = (await client.query(
    'SELECT account_id, track_id, used_day, equipped FROM account_skill_seals WHERE account_id=$1 AND track_id=$2 FOR UPDATE',
    [ch.account_id, trackId],
  )).rows[0];
  if (!row) {
    const lvl = masteryLvlOf(Number(h.owned.mastery?.[trackId] || 0));
    if (lvl < MASTERY.MAX_LVL) {
      throw new GameError('level', `Reach Level ${MASTERY.MAX_LVL} in that trade to unlock the ${sealDef.name}.`);
    }
    await client.query(
      'INSERT INTO account_skill_seals (account_id, track_id) VALUES ($1,$2) ON CONFLICT (account_id, track_id) DO NOTHING',
      [ch.account_id, trackId],
    );
    row = (await client.query(
      'SELECT account_id, track_id, used_day, equipped FROM account_skill_seals WHERE account_id=$1 AND track_id=$2 FOR UPDATE',
      [ch.account_id, trackId],
    )).rows[0];
  }
  return { sealDef, row };
}

export async function equipSkillSeal(ch: CharacterRecord, rawTrackId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const trackId = String(rawTrackId || '').trim();
  const { sealDef, row } = await ensureSealUnlocked(ch, trackId, client, h);
  await client.query('UPDATE account_skill_seals SET equipped=false WHERE account_id=$1 AND track_id<>$2', [ch.account_id, trackId]);
  await client.query('UPDATE account_skill_seals SET equipped=true WHERE account_id=$1 AND track_id=$2', [ch.account_id, trackId]);
  if (h.owned.seals) {
    for (const k of Object.keys(h.owned.seals)) h.owned.seals[k].equipped = false;
    h.owned.seals[trackId] = { usedDay: Number(row?.used_day || 0), equipped: true };
  }
  return {
    ok: true,
    op: 'skill_seal_equip',
    track: trackId,
    seal: sealDef,
  };
}

export async function activateSkillSeal(ch: CharacterRecord, rawTrackId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const trackId = String(rawTrackId || '').trim();
  const { sealDef, row } = await ensureSealUnlocked(ch, trackId, client, h);
  if (trackId === 'larceny') {
    if (inHole(ch)) throw new GameError('hole', "Not even the Master Thief's Seal unlocks solitary confinement.");
    if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
    if (safeHoused(ch)) throw new GameError('safe', "No activating Skill Seals while you're to ground — surface first.");
    if (witproActive(ch)) throw new GameError('witpro', 'No activating Skill Seals under witness protection.');
    if (!jailed(ch)) throw new GameError('not_jailed', "You're not in county lockup — save the Master Thief's Seal for when you get pinched.");
  } else {
    assertStreetActor(ch, {
      msgs: {
        jailed: `No activating the ${sealDef.name} from lockup.`,
        hosp: `No activating the ${sealDef.name} from a hospital bed.`,
        safe: `No activating the ${sealDef.name} from a safehouse — surface first.`,
        witpro: `No activating the ${sealDef.name} under witness protection.`,
      },
    });
  }
  const today = dayOf();
  if (Number(row?.used_day || 0) === today) {
    throw new GameError('cooldown', `You already activated the ${sealDef.name} today.`);
  }
  const lvl = levelOf(Number(ch.respect || 0));
  const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy'));
  const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve'));
  const addEnergy = (amt: number) => {
    const before = Number(ch.energy || 0);
    ch.energy = Math.max(before, Math.min(maxE, before + amt));
    return Math.max(0, Math.round(Number(ch.energy) - before));
  };
  const addNerve = (amt: number) => {
    const before = Number(ch.nerve || 0);
    ch.nerve = Math.max(before, Math.min(maxN, before + amt));
    return Math.max(0, Math.round(Number(ch.nerve) - before));
  };

  let detail = '';
  switch (trackId) {
    case 'larceny':
      ch.jail_until = null;
      await client.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [ch.id]);
      await client.query('DELETE FROM pen_break_members WHERE character_id=$1', [ch.id]);
      detail = 'Slipped the cuffs — cleared county jail sentence.';
      break;
    case 'wetwork': {
      const gained = addEnergy(30);
      ch.shoot_cd_until = null;
      await client.query('UPDATE characters SET shoot_cd_until=NULL WHERE id=$1', [ch.id]);
      detail = `Cold reload — +${gained} energy & shoot cooldown cleared.`;
      break;
    }
    case 'chemistry': {
      const b = (await client.query('SELECT done_at FROM batches WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
      if (b) {
        await client.query("UPDATE batches SET done_at = done_at - interval '30 minutes' WHERE character_id=$1", [ch.id]);
        detail = 'Flash distilled active Kitchen batch by 30 minutes.';
      } else {
        const gained = addEnergy(15);
        detail = `Bench prepped — +${gained} energy.`;
      }
      break;
    }
    case 'wheels': {
      ch.gta_at = null;
      await client.query('UPDATE characters SET gta_at=NULL WHERE id=$1', [ch.id]);
      const candCars = (await client.query(
        `SELECT c.id, c.dmg FROM cars c
          WHERE c.character_id=$1
            AND c.dmg > 0
            AND NOT c.minted_onchain
            AND NOT COALESCE(c.listed, false)
            AND NOT COALESCE(c.pledged, false)
            AND c.race_limit IS NULL
            AND NOT COALESCE(c.pink_slip, false)
            AND NOT EXISTS (
              SELECT 1 FROM convoy_contracts cc
                JOIN convoys cv ON cv.id = cc.convoy_id
               WHERE cc.lead_car_id = c.id AND cv.status IN ('loading', 'transit')
            )
          ORDER BY c.dmg DESC
          FOR UPDATE OF c`,
        [ch.id],
      )).rows;
      let worstCar: { id: string; dmg: number } | null = null;
      for (const c of candCars) {
        if (await isCarInOpenGrandPrix(client, c.id)) continue;
        worstCar = { id: String(c.id), dmg: Number(c.dmg) };
        break;
      }
      if (worstCar) {
        const nextDmg = Math.max(0, Number(worstCar.dmg) - 25);
        await client.query('UPDATE cars SET dmg=$2 WHERE id=$1', [worstCar.id, nextDmg]);
        detail = `Pit stop — GTA cooldown cleared & car damage reduced to ${nextDmg}%.`;
      } else {
        detail = 'Pit stop — GTA cooldown cleared.';
      }
      break;
    }
    case 'seamanship': {
      const boat = (await client.query(
        'SELECT id FROM boats WHERE character_id=$1 AND run_until > now() ORDER BY run_until ASC LIMIT 1 FOR UPDATE',
        [ch.id],
      )).rows[0];
      if (boat) {
        await client.query("UPDATE boats SET run_until = run_until - interval '20 minutes' WHERE id=$1", [boat.id]);
        detail = 'Tailwind — trimmed active boat ETA by 20 minutes.';
      } else {
        const gained = addEnergy(15);
        detail = `Rigging inspected — +${gained} energy.`;
      }
      break;
    }
    case 'gambling': {
      const nG = addNerve(15);
      const eG = addEnergy(15);
      detail = `House comp — +${nG} nerve & +${eG} energy.`;
      break;
    }
    case 'muscle': {
      const hBefore = Number(ch.health || 0);
      ch.health = Math.min(100, hBefore + 40);
      const eG = addEnergy(20);
      detail = `Iron Second Wind — +${Math.round(Number(ch.health) - hBefore)} health & +${eG} energy.`;
      break;
    }
    case 'commerce': {
      const nG = addNerve(15);
      const clearedAt = new Date(Date.now() - 1000);
      ch.street_action_at = clearedAt;
      await client.query('UPDATE characters SET street_action_at=$2 WHERE id=$1', [ch.id, clearedAt]);
      detail = `Express Desk — +${nG} nerve & street action cooldown cleared.`;
      break;
    }
    case 'scores':
      ch.solo_heist_at = null;
      ch.heist_at = null;
      await client.query('UPDATE characters SET solo_heist_at=NULL, heist_at=NULL WHERE id=$1', [ch.id]);
      detail = 'Fresh Blueprint — solo heist cooldown reset.';
      break;
    case 'fists': {
      const f = (await client.query(
        'SELECT id, name FROM fighters WHERE character_id=$1 AND injured_until > now() ORDER BY injured_until DESC LIMIT 1 FOR UPDATE',
        [ch.id],
      )).rows[0];
      if (f) {
        await client.query('UPDATE fighters SET injured_until=NULL WHERE id=$1', [f.id]);
        detail = `Ringside Cutman — cleared injury on ${f.name}.`;
      } else {
        const eG = addEnergy(20);
        detail = `Ringside Cutman — +${eG} energy.`;
      }
      break;
    }
    case 'craft': {
      const owner = { scope: 'account' as const, id: String(ch.account_id) };
      await grantMaterial(client, owner, 'mat:scrap_steel', 1);
      await grantMaterial(client, owner, 'mat:salvage_parts', 1);
      detail = 'Master Reclaim — recovered 1x Scrap Steel & 1x Salvage Parts.';
      break;
    }
    case 'empire': {
      await client.query('UPDATE businesses SET scrutiny = GREATEST(0, COALESCE(scrutiny, 0) - 10) WHERE character_id=$1', [ch.id]);
      detail = 'Clean Audit — shaved 10 federal scrutiny off all owned fronts.';
      break;
    }
    case 'syndicate': {
      ch.heat = Math.max(0, Number(ch.heat || 0) - 10);
      const eG = addEnergy(15);
      detail = `Back-Channel — shaved 10 heat & +${eG} energy.`;
      break;
    }
    case 'espionage': {
      ch.heat = Math.max(0, Number(ch.heat || 0) - 15);
      ch.heat_exposure = Math.max(0, Number(ch.heat_exposure || 0) - 100);
      detail = 'Burn the Wire — shaved 15 heat & 100 federal RICO exposure.';
      break;
    }
    case 'stables': {
      const r = (await client.query(
        'SELECT id, name FROM racers WHERE character_id=$1 AND injured_until > now() ORDER BY injured_until DESC LIMIT 1 FOR UPDATE',
        [ch.id],
      )).rows[0];
      if (r) {
        await client.query('UPDATE racers SET injured_until=NULL WHERE id=$1', [r.id]);
        detail = `Paddock Vet — cleared injury on ${r.name}.`;
      } else {
        const eG = addEnergy(20);
        detail = `Paddock Vet — +${eG} energy.`;
      }
      break;
    }
    case 'hospitality': {
      const sp = (await client.query(
        'SELECT district_id, cellar_units FROM speakeasies WHERE owner_character=$1 LIMIT 1 FOR UPDATE',
        [ch.id],
      )).rows[0];
      const eG = addEnergy(15);
      if (sp) {
        const nextU = Math.min(50, Number(sp.cellar_units || 0) + 15);
        await client.query('UPDATE speakeasies SET cellar_units=$2 WHERE district_id=$1', [sp.district_id, nextU]);
        detail = `Private Reserve — stocked cellar to ${nextU}/50 & +${eG} energy.`;
      } else {
        detail = `Private Reserve — +${eG} energy.`;
      }
      break;
    }
    default:
      throw new GameError('bad_track', 'No such trade seal.');
  }

  await client.query(
    'UPDATE account_skill_seals SET used_day=$3 WHERE account_id=$1 AND track_id=$2',
    [ch.account_id, trackId, today],
  );
  if (h.owned.seals) {
    h.owned.seals[trackId] = { usedDay: today, equipped: Boolean(row?.equipped) };
  }
  await h.track(client, ch.account_id, 'skill_seal_activate', { track: trackId });
  return {
    ok: true,
    op: 'skill_seal_activate',
    track: trackId,
    seal: sealDef,
    detail,
  };
}

const DIARY_TIER_ORDER: readonly DiaryTierId[] = ['easy', 'medium', 'hard', 'elite'];

function evaluateDiaryTier(
  ch: CharacterRecord,
  h: ActionContext,
  tierDef: (typeof DISTRICT_DIARIES)[number]['tiers'][number],
) {
  const stats = {
    muscle: effectiveStat(ch, 'muscle', h.owned),
    cunning: effectiveStat(ch, 'cunning', h.owned),
    speed: effectiveStat(ch, 'speed', h.owned),
  };
  const reqs: Array<{ kind: 'stat' | 'trade' | 'discipline'; id: string; name: string; have: number; need: number; met: boolean }> = [];
  if (tierDef.req.stats) {
    for (const [k, rawNeed] of Object.entries(tierDef.req.stats)) {
      if (rawNeed == null) continue;
      const need = Number(rawNeed);
      const have = Number(stats[k as 'muscle' | 'cunning' | 'speed'] || 0);
      reqs.push({ kind: 'stat', id: k, name: k[0].toUpperCase() + k.slice(1), have, need, met: have >= need });
    }
  }
  if (tierDef.req.trades) {
    for (const [tid, rawNeed] of Object.entries(tierDef.req.trades)) {
      if (rawNeed == null) continue;
      const need = Number(rawNeed);
      const have = masteryLvlOf(Number(h.owned?.mastery?.[tid] || 0));
      const tr = MASTERY.TRACKS.find((t: DomainValue) => t.id === tid);
      reqs.push({ kind: 'trade', id: tid, name: tr?.name || tid, have, need, met: have >= need });
    }
  }
  if (tierDef.req.disciplines) {
    for (const [did, rawNeed] of Object.entries(tierDef.req.disciplines)) {
      if (rawNeed == null) continue;
      const need = Number(rawNeed);
      const have = disciplineLvlOf(Number(h.owned?.disciplines?.[did] || 0));
      const ds = REGIMEN.DISCIPLINES.find((d: DomainValue) => d.id === did);
      reqs.push({ kind: 'discipline', id: did, name: ds?.name || did, have, need, met: have >= need });
    }
  }
  return { requirements: reqs, eligible: reqs.every((r) => r.met) };
}

export async function diariesBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const claimedRows = (await client.query(
    'SELECT district, tier, claimed_at FROM account_skill_diaries WHERE account_id=$1',
    [ch.account_id],
  )).rows as Array<{ district: string; tier: string; claimed_at: string | Date }>;
  const claimedSet = new Set(claimedRows.map((r) => `${r.district}:${r.tier}`));
  const diaries = DISTRICT_DIARIES.map((d) => {
    const tiers = d.tiers.map((t, idx) => {
      const claimed = claimedSet.has(`${d.district}:${t.tier}`);
      const prevClaimed = idx === 0 || claimedSet.has(`${d.district}:${DIARY_TIER_ORDER[idx - 1]}`);
      const ev = evaluateDiaryTier(ch, h, t);
      return {
        tier: t.tier,
        label: t.label,
        prestige: t.prestige,
        perkSummary: t.perkSummary,
        requirements: ev.requirements,
        eligible: ev.eligible && prevClaimed,
        claimed,
        claimable: !claimed && prevClaimed && ev.eligible,
      };
    });
    return {
      district: d.district,
      name: d.name,
      completedTiers: tiers.filter((t) => t.claimed).length,
      tiers,
    };
  });
  return {
    ok: true,
    diaries,
    completedCount: claimedRows.length,
    totalCount: DISTRICT_DIARIES.length * DIARY_TIER_ORDER.length,
    perks: diaryPerksOf(claimedRows),
  };
}

export async function claimSkillDiary(
  ch: CharacterRecord,
  rawDistrict: DomainValue,
  rawTier: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no claiming skill diaries from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No claiming skill diaries from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before claiming skill diaries.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming skill diaries under witness protection.');
  const district = String(rawDistrict || '').trim().toLowerCase();
  const tier = String(rawTier || '').trim().toLowerCase() as DiaryTierId;
  const diary = DISTRICT_DIARIES.find((d) => d.district === district);
  if (!diary) throw new GameError('bad_district', 'No skill diary for that district.');
  const tierIdx = DIARY_TIER_ORDER.indexOf(tier);
  if (tierIdx < 0) throw new GameError('bad_tier', 'Diary tier must be easy, medium, hard, or elite.');
  const tierDef = diary.tiers[tierIdx];
  if (tierIdx > 0) {
    const prevTier = DIARY_TIER_ORDER[tierIdx - 1];
    const hasPrev = (await client.query(
      'SELECT 1 FROM account_skill_diaries WHERE account_id=$1 AND district=$2 AND tier=$3',
      [ch.account_id, district, prevTier],
    )).rows[0];
    if (!hasPrev) {
      throw new GameError('prerequisite', `Claim the ${diary.name} (${prevTier}) tier before claiming ${tier}.`);
    }
  }
  const ev = evaluateDiaryTier(ch, h, tierDef);
  if (!ev.eligible) {
    const missing = ev.requirements.filter((r) => !r.met).map((r) => `${r.name} ${r.have}/${r.need}`).join(', ');
    throw new GameError('requirements', `Requirements not met for ${diary.name} (${tierDef.label}): ${missing}.`);
  }
  const ins = await client.query(
    'INSERT INTO account_skill_diaries (account_id, district, tier) VALUES ($1,$2,$3) ON CONFLICT (account_id, district, tier) DO NOTHING RETURNING district',
    [ch.account_id, district, tier],
  );
  if (!ins.rowCount) {
    throw new GameError('claimed', `You already claimed ${diary.name} (${tierDef.label}).`);
  }
  await client.query(
    'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1',
    [ch.account_id, tierDef.prestige],
  );
  if (h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + tierDef.prestige;
  const claimedAt = new Date().toISOString();
  if (Array.isArray(h.owned?.diaries)) {
    h.owned.diaries.push({ district, tier, claimedAt });
  }
  await h.notify(client, ch.id, 'diary_claimed', {
    district,
    diaryName: diary.name,
    tier,
    prestige: tierDef.prestige,
    perkSummary: tierDef.perkSummary,
  });
  await h.track(client, ch.account_id, 'skill_diary_claim', { district, tier, prestige: tierDef.prestige });
  return {
    ok: true,
    op: 'skill_diary_claim',
    district,
    diaryName: diary.name,
    tier,
    prestige: tierDef.prestige,
    perkSummary: tierDef.perkSummary,
    perks: diaryPerksOf(h.owned?.diaries || [{ district, tier }]),
  };
}

export async function tradesLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ml.account_id, ml.track_id, ml.xp, c.name FROM mastery_legend ml
       JOIN account_persistent ap ON ap.account_id = ml.account_id AND NOT ap.agent_flag AND NOT ap.npc_flag
       JOIN characters c ON c.account_id = ml.account_id AND c.alive
      WHERE ml.xp > 0`)).rows;
  const byAcct = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const a = byAcct.get(r.account_id) || { name: r.name, total: 0, best: null };
    a.total += Number(r.xp);
    if (!a.best || Number(r.xp) > a.best.xp) a.best = { track: r.track_id, xp: Number(r.xp) };
    byAcct.set(r.account_id, a);
  }
  const ranked = [...byAcct.values()].sort((a: DomainValue, b: DomainValue) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 20);
  return { trades: ranked.map((r: DomainValue, i: DomainValue) => ({
    pos: i + 1, name: r.name, xp: r.total, rank: masteryLegendRankOf(r.total),
    bestTrade: MASTERY.TRACKS.find((t: DomainValue) => t.id === r.best.track)?.name || r.best.track,
  })) };
}

export async function skillsLeaderboard(pool: DbPool) {
  const chars = (await pool.query(
    `SELECT c.id, c.account_id, c.name
       FROM characters c
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT ap.agent_flag AND NOT ap.npc_flag`,
  )).rows as Array<{ id: string; account_id: string; name: string }>;
  if (!chars.length) return { skills: [], maxTotalLevel: MASTERY.TRACKS.length * Number(MASTERY.MAX_LVL) + REGIMEN.DISCIPLINES.length * Number(REGIMEN.CAP) };
  const charIds = chars.map((c) => c.id);
  const acctIds = chars.map((c) => c.account_id);
  const [mRows, dRows, diaryRows, sealRows] = await Promise.all([
    pool.query('SELECT character_id, track_id, xp FROM masteries WHERE character_id = ANY($1::text[])', [charIds]),
    pool.query('SELECT character_id, discipline, xp FROM character_disciplines WHERE character_id = ANY($1::text[])', [charIds]),
    pool.query('SELECT account_id, COUNT(*)::int AS n FROM account_skill_diaries WHERE account_id = ANY($1::text[]) GROUP BY account_id', [acctIds]),
    pool.query('SELECT account_id, track_id, equipped FROM account_skill_seals WHERE account_id = ANY($1::text[])', [acctIds]),
  ]);
  const mByChar = new Map<string, Record<string, number>>();
  for (const r of mRows.rows as Array<{ character_id: string; track_id: string; xp: string | number }>) {
    const map = mByChar.get(r.character_id) || {};
    map[r.track_id] = Number(r.xp || 0);
    mByChar.set(r.character_id, map);
  }
  const dByChar = new Map<string, Record<string, number>>();
  for (const r of dRows.rows as Array<{ character_id: string; discipline: string; xp: string | number }>) {
    const map = dByChar.get(r.character_id) || {};
    map[r.discipline] = Number(r.xp || 0);
    dByChar.set(r.character_id, map);
  }
  const diariesByAcct = new Map<string, number>();
  for (const r of diaryRows.rows as Array<{ account_id: string; n: number }>) diariesByAcct.set(r.account_id, Number(r.n || 0));
  const sealsByAcct = new Map<string, { count: number; equipped: string | null }>();
  for (const r of sealRows.rows as Array<{ account_id: string; track_id: string; equipped: boolean }>) {
    const cur = sealsByAcct.get(r.account_id) || { count: 0, equipped: null };
    cur.count += 1;
    if (r.equipped) cur.equipped = r.track_id;
    sealsByAcct.set(r.account_id, cur);
  }
  const maxTotalLevel = MASTERY.TRACKS.length * Number(MASTERY.MAX_LVL) + REGIMEN.DISCIPLINES.length * Number(REGIMEN.CAP);
  const scored = chars.map((c) => {
    const m = mByChar.get(c.id) || {};
    const d = dByChar.get(c.id) || {};
    let totalLevel = 0;
    let totalXp = 0;
    let bestTrack = 'larceny';
    let bestXp = -1;
    for (const t of MASTERY.TRACKS as Array<{ id: string; name: string }>) {
      const xp = Number(m[t.id] || 0);
      totalLevel += masteryLvlOf(xp);
      totalXp += xp;
      if (xp > bestXp) { bestXp = xp; bestTrack = t.name; }
    }
    for (const ds of REGIMEN.DISCIPLINES as Array<{ id: string }>) {
      const xp = Number(d[ds.id] || 0);
      totalLevel += disciplineLvlOf(xp);
      totalXp += xp;
    }
    const coat = maxCoatOf(totalLevel);
    const sealInfo = sealsByAcct.get(c.account_id) || { count: 0, equipped: null };
    return {
      name: c.name,
      totalLevel,
      totalXp: Math.round(totalXp),
      maxCoat: coat.name,
      maxCoatTier: coat.tier,
      diariesCompleted: diariesByAcct.get(c.account_id) || 0,
      sealsUnlocked: sealInfo.count,
      equippedSeal: sealInfo.equipped ? (SKILL_SEALS[sealInfo.equipped]?.name || sealInfo.equipped) : null,
      bestTrade: bestXp > 0 ? bestTrack : null,
    };
  })
    .filter((r) => r.totalXp > 0 || r.diariesCompleted > 0 || r.sealsUnlocked > 0)
    .sort((a, b) => b.totalLevel - a.totalLevel || b.totalXp - a.totalXp || a.name.localeCompare(b.name))
    .slice(0, 20);
  return {
    maxTotalLevel,
    skills: scored.map((r, i) => ({ pos: i + 1, ...r })),
  };
}
