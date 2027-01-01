import type { ActionContext, CharacterRecord, DomainRow, DomainValue, OwnedState, PoolClientLike } from './types.ts';
// SKILLS & SPECIALIZATIONS (design: omerta-skills-design.md). The character BUILD layer: three
import { GameError, trunkCap } from './game.ts';
import { SKILLS, skillOf, activeOf, ultimateOf, grandmasteriesFor, activeCdFor, tier2ActivesList, tier2ActiveOf, energyCapOf, nerveCapOf, ladderFx, levelOf, assetEnergyCap, M8, jailed, hospitalized, safeHoused, witproActive, usd, coolLeft, coolWait } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { claimFirst } from './firsts.ts';

const TIER2_ACTIVE_CD_MS = 4 * 3600 * 1000;
const RESPEC_CASH_COST = 75000;
const RESPEC_ONE_CASH_COST = 35000;

const prestigePoints = (prestige: DomainValue) => Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(prestige || 0) / SKILLS.PRESTIGE_PER_POINT));
const pointsOf = (ch: CharacterRecord, owned: OwnedState, prestige = 0) => {
  const fromLevel = Math.min(20, Math.floor(levelOf(Number(ch.respect)) / SKILLS.LVL_PER_POINT));
  const bonus = prestigePoints(prestige);
  const total = fromLevel + bonus;
  const spent = [...(owned.skills || [])].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
  return { total, spent, available: Math.max(0, total - spent), fromLevel, prestigeBonus: bonus };
};

function cargoCountOf(cargo: Record<string, unknown> | null | undefined): number {
  let total = 0;
  for (const qty of Object.values(cargo || {})) total += Number(qty || 0);
  return total;
}

function assertTrunkFitsAfterSkillRemoval(h: ActionContext, nextSkills: Set<string>) {
  const held = cargoCountOf(h.owned?.cargo);
  if (held <= 0) return;
  const nextCap = trunkCap({ acct: h.acct, owned: { ...h.owned, skills: nextSkills } });
  if (held > nextCap) {
    throw new GameError('cargo', `Unload your trunk before unlearning that skill (carrying ${held}/${nextCap} after respec).`);
  }
}

export async function learnSkill(ch: CharacterRecord, skillId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No training skills from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before learning skills.");
  if (safeHoused(ch)) throw new GameError('safe', "No training skills while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No training skills under witness protection.');
  const s = skillOf(skillId);
  if (!s) throw new GameError('bad_skill', 'Nobody teaches that around here.');
  if (h.owned.skills.has(s.id)) throw new GameError('owned', 'You already know it.');
  if (s.tier > 1) {
    const prereq: DomainValue = SKILLS.TREE.find((x: DomainValue) => x.branch === s.branch && x.tier === s.tier - 1);
    if (!h.owned.skills.has(prereq.id))
      throw new GameError('prereq', `${s.name} builds on ${prereq.name} — learn that first.`);
  }
  const pts = pointsOf(ch, h.owned, h.acct?.prestige);
  if (s.cost > pts.available)
    throw new GameError('points', `${s.name} takes ${s.cost} point(s) — you have ${pts.available}. Points come with levels.`);
  const before = new Set(grandmasteriesFor(h.owned.skills).map((g: DomainValue) => g.id));
  await client.query('INSERT INTO character_skills (character_id, skill_id) VALUES ($1,$2)', [ch.id, s.id]);
  h.owned.skills.add(s.id); // the view (and any same-txn touchpoint) sees it immediately
  await h.track(client, ch.account_id, 'skill_learned', { skill: s.id });
  for (const g of grandmasteriesFor(h.owned.skills)) {
    if (!before.has(g.id) && ch.account_id) await claimFirst(client, ch.account_id, `grandmastery:${g.id}`, { name: ch.name });
  }
  return { ok: true, learned: s.id, name: s.name, points: pointsOf(ch, h.owned, h.acct?.prestige) };
}

export async function useActive(ch: CharacterRecord, abilityId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const t2 = tier2ActiveOf(abilityId);
  const a = t2 ? null : activeOf(abilityId);
  const ult: DomainValue = t2 || a ? null : ultimateOf(abilityId);
  if (!t2 && !a && !ult) throw new GameError('bad_active', 'No such ability.');
  if (t2 && !h.owned.skills.has(t2.req)) throw new GameError('locked', `${t2.name} is unlocked by ${skillOf(t2.req)?.name}.`);
  if (a && !h.owned.skills.has(a.req)) throw new GameError('locked', `${a.name} is unlocked by ${skillOf(a.req)?.name}.`);
  if (ult && !ult.reqs.every((r: DomainValue) => h.owned.skills.has(r)))
    throw new GameError('locked', `${ult.active.name} needs ${ult.reqs.map((r: DomainValue) => skillOf(r)?.name).join(' + ')}.`);
  if (jailed(ch)) throw new GameError('jailed', "You can't pull that off from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before firing tactical abilities.");
  if (safeHoused(ch)) throw new GameError('safe', "No firing active abilities while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No firing active abilities under witness protection.');
  const lvl = levelOf(Number(ch.respect));
  const energyMax = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy'));
  const nerveMax = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
  const result: DomainRow = {};
  if (t2) {
    const t2Cool = ch.tier2_active_at ? coolLeft(new Date(ch.tier2_active_at).getTime() + TIER2_ACTIVE_CD_MS) : 0;
    if (t2Cool)
      throw new GameError('cooldown', `You need ${coolWait(t2Cool)} to catch your breath before the next tactical move.`, { cooldownSeconds: t2Cool });
    if (abilityId === 'field_stitch') {
      ch.energy = Math.max(Number(ch.energy || 0), Math.min(energyMax, Math.floor(Number(ch.energy || 0)) + Math.ceil(energyMax * 0.5)));
      if (!hospitalized(ch)) ch.health = Math.min(100, Number(ch.health) + 25);
      result.energy = Math.floor(Number(ch.energy));
      result.health = Math.floor(Number(ch.health));
    } else if (abilityId === 'calm_nerves') {
      ch.nerve = Math.max(Number(ch.nerve || 0), Math.min(nerveMax, Math.floor(Number(ch.nerve || 0)) + Math.ceil(nerveMax * 0.5)));
      ch.heat = Math.max(0, Number(ch.heat || 0) - 8);
      result.nerve = Math.floor(Number(ch.nerve));
      result.heat = Math.round(Number(ch.heat));
    } else if (abilityId === 'slip_clutch') {
      const nowMs = Date.now();
      const halveUntil = (ts: DomainValue) => {
        if (!ts) return null;
        const rem = new Date(ts).getTime() - nowMs;
        return rem > 0 ? new Date(nowMs + Math.floor(rem / 2)) : null;
      };
      ch.heist_at = halveUntil(ch.heist_at);
      ch.solo_heist_at = halveUntil(ch.solo_heist_at);
      ch.crew_heist_at = halveUntil(ch.crew_heist_at);
      await client.query('UPDATE characters SET heist_at=$2, solo_heist_at=$3, crew_heist_at=$4 WHERE id=$1',
        [ch.id, ch.heist_at, ch.solo_heist_at, ch.crew_heist_at]);
      result.heistCooldownHalved = true;
    }
    await client.query('UPDATE characters SET tier2_active_at=now() WHERE id=$1', [ch.id]);
    ch.tier2_active_at = new Date();
    await h.track(client, ch.account_id, 'skill_active', { ability: abilityId, tier2: true });
    return { ok: true, op: 'skill_tier2_active', ability: abilityId, name: t2.name, tier2: true, ...result, cooldownSeconds: Math.ceil(TIER2_ACTIVE_CD_MS / 1000) };
  }
  const cd = activeCdFor(h.owned.skills);
  const actCool = coolLeft(new Date(ch.active_at).getTime() + cd);
  if (actCool)
    throw new GameError('cooldown', `You need ${coolWait(actCool)} to catch your breath before the next one.`, { cooldownSeconds: actCool });
  const name = a ? a.name : ult.active.name;
  const givesEnergy = ['adrenaline', 'kingpins_rush', 'full_throttle'].includes(abilityId);
  const givesNerve  = ['moxie', 'kingpins_rush', 'ghost_protocol'].includes(abilityId);
  const clearsOps   = ['hot_wire', 'full_throttle', 'ghost_protocol'].includes(abilityId);
  if (givesEnergy) { ch.energy = Math.max(Number(ch.energy || 0), energyMax); result.energy = Math.floor(Number(ch.energy)); }
  if (givesNerve)  { ch.nerve = Math.max(Number(ch.nerve || 0), nerveMax);   result.nerve = Math.floor(Number(ch.nerve)); }
  if (clearsOps) {
    ch.heist_at = null;
    ch.solo_heist_at = null;
    ch.crew_heist_at = null;
    ch.world_raid_at = null;
    await client.query('UPDATE characters SET solo_heist_at=NULL, crew_heist_at=NULL WHERE id=$1', [ch.id]);
    result.cooldownsCleared = ['heist', 'world_raid'];
  }
  await client.query('UPDATE characters SET active_at=now() WHERE id=$1', [ch.id]);
  ch.active_at = new Date();
  await h.track(client, ch.account_id, 'skill_active', { ability: abilityId, ultimate: !!ult });
  return { ok: true, ability: abilityId, name, ...result, cooldownSeconds: Math.ceil(cd / 1000) };
}

export async function respecOne(ch: CharacterRecord, skillId: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No respeccing skills from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before respeccing.");
  if (safeHoused(ch)) throw new GameError('safe', "No respeccing skills while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No respeccing skills under witness protection.');
  const rawCurrency = opts?.currency;
  if (rawCurrency !== undefined && rawCurrency !== null && rawCurrency !== 'cash' && rawCurrency !== 'omr') {
    throw new GameError('bad_currency', "Currency must be 'cash' or 'omr'.");
  }
  const useCash = rawCurrency === 'cash';
  const s = skillOf(skillId);
  if (!s) throw new GameError('bad_skill', 'Nobody teaches that around here.');
  if (!h.owned.skills.has(s.id)) throw new GameError('not_known', "You don't know that one.");
  const dependent = SKILLS.TREE.find((x: DomainValue) => x.branch === s.branch && x.tier === s.tier + 1);
  if (dependent && h.owned.skills.has(dependent.id))
    throw new GameError('dependent', `Unlearn ${dependent.name} first — it builds on this.`);
  const respecCool = coolLeft(new Date(ch.respec_at).getTime() + M8.RESPEC_CD_MS);
  if (respecCool)
    throw new GameError('cooldown', `The trainer sees you once a day — ${coolWait(respecCool)} to go.`, { cooldownSeconds: respecCool });
  const remaining = new Set<string>([...h.owned.skills].map((id: DomainValue) => String(id)));
  remaining.delete(String(s.id));
  assertTrunkFitsAfterSkillRemoval(h, remaining);
  if (useCash) {
    if (Number(ch.cash) < RESPEC_ONE_CASH_COST)
      throw new GameError('cash', `The trainer wants ${usd(RESPEC_ONE_CASH_COST)} in pocket cash.`);
    ch.cash = Number(ch.cash) - RESPEC_ONE_CASH_COST;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [RESPEC_ONE_CASH_COST]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -RESPEC_ONE_CASH_COST, reason: 'respec:skills:cash' });
  } else {
    await spendOmr(client, h, SKILLS.RESPEC_ONE_OMR, 'respec:skills'); // rides the respec omr vocabulary — zero invariant change
  }
  await client.query('DELETE FROM character_skills WHERE character_id=$1 AND skill_id=$2', [ch.id, s.id]);
  h.owned.skills.delete(s.id);
  ch.respec_at = new Date();
  await h.track(client, ch.account_id, 'skill_respec_one', { skill: s.id, ...(useCash ? { currency: 'cash' } : {}) });
  return { ok: true, unlearned: s.id, name: s.name,
    omr: useCash ? 0 : SKILLS.RESPEC_ONE_OMR,
    ...(useCash ? { cash: RESPEC_ONE_CASH_COST } : {}),
    points: pointsOf(ch, h.owned, h.acct?.prestige) };
}

export async function respecSkills(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No respeccing skills from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before respeccing.");
  if (safeHoused(ch)) throw new GameError('safe', "No respeccing skills while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No respeccing skills under witness protection.');
  const rawCurrency = opts?.currency;
  if (rawCurrency !== undefined && rawCurrency !== null && rawCurrency !== 'cash' && rawCurrency !== 'omr') {
    throw new GameError('bad_currency', "Currency must be 'cash' or 'omr'.");
  }
  const useCash = rawCurrency === 'cash';
  if (!h.owned.skills.size) throw new GameError('none', 'Nothing to unlearn.');
  const respecCool = coolLeft(new Date(ch.respec_at).getTime() + M8.RESPEC_CD_MS);
  if (respecCool)
    throw new GameError('cooldown', `The trainer sees you once a day — ${coolWait(respecCool)} to go.`, { cooldownSeconds: respecCool });
  assertTrunkFitsAfterSkillRemoval(h, new Set<string>());
  if (useCash) {
    if (Number(ch.cash) < RESPEC_CASH_COST)
      throw new GameError('cash', `Wiping the slate runs ${usd(RESPEC_CASH_COST)} in pocket cash.`);
    ch.cash = Number(ch.cash) - RESPEC_CASH_COST;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [RESPEC_CASH_COST]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -RESPEC_CASH_COST, reason: 'respec:skills:cash' });
  } else {
    await spendOmr(client, h, SKILLS.RESPEC_OMR, 'respec:skills'); // balance-guarded burn
  }
  await client.query('DELETE FROM character_skills WHERE character_id=$1', [ch.id]);
  const unlearned = [...h.owned.skills];
  h.owned.skills = new Set();
  ch.respec_at = new Date();
  await h.track(client, ch.account_id, 'skill_respec', { unlearned, ...(useCash ? { currency: 'cash' } : {}) });
  return { ok: true, unlearned, names: unlearned.map((id: DomainValue) => skillOf(id)?.name || id),
    omr: useCash ? 0 : SKILLS.RESPEC_OMR,
    ...(useCash ? { cash: RESPEC_CASH_COST } : {}),
    points: pointsOf(ch, h.owned, h.acct?.prestige) };
}

export function skillsBoard(ch: CharacterRecord, h: DomainValue) {
  const owned = h.owned.skills;
  const cd = activeCdFor(owned); // step four: a grandmaster's shared active cooldown is shorter
  const cdLeft = ch.active_at ? Math.max(0, cd - (Date.now() - new Date(ch.active_at).getTime())) : 0;
  const t2Left = ch.tier2_active_at ? Math.max(0, TIER2_ACTIVE_CD_MS - (Date.now() - new Date(ch.tier2_active_at).getTime())) : 0;
  const prestige = Number(h.acct?.prestige || 0);
  const grands = grandmasteriesFor(owned);
  return {
    lvlPerPoint: SKILLS.LVL_PER_POINT, respecOmr: SKILLS.RESPEC_OMR, respecOneOmr: SKILLS.RESPEC_ONE_OMR,
    respecCash: RESPEC_CASH_COST, respecOneCash: RESPEC_ONE_CASH_COST,
    points: pointsOf(ch, h.owned, prestige),
    tree: SKILLS.TREE.map((s: DomainValue) => ({ ...s, known: owned.has(s.id) })),
    actives: SKILLS.ACTIVES.map((a: DomainValue) => ({ id: a.id, name: a.name, desc: a.desc, req: a.req, unlocked: owned.has(a.req) })),
    tier2Actives: tier2ActivesList.map((a: DomainValue) => ({ ...a, unlocked: owned.has(a.req) })),
    tier2CooldownSeconds: Math.ceil(t2Left / 1000),
    activeCooldownSeconds: Math.ceil(cdLeft / 1000),
    grandmasteries: SKILLS.GRANDMASTERIES.map((g: DomainValue) => ({ id: g.id, name: g.name, reqs: g.reqs,
      unlocked: g.reqs.every((r: DomainValue) => owned.has(r)),
      active: { id: g.active.id, name: g.active.name, desc: g.active.desc } })),
    grandmaster: grands.length > 0, grandmasterTitles: grands.map((g: DomainValue) => g.name),
    activeCdSeconds: Math.ceil(cd / 1000),
    prestige, memorySlots: memorySlotsOf(prestige), memoryMax: SKILLS.MEMORY_MAX,
    prestigePerSlot: SKILLS.PRESTIGE_PER_SLOT, prestigePerPoint: SKILLS.PRESTIGE_PER_POINT,
  };
}

export const memorySlotsOf = (prestige: DomainValue) =>
  Math.min(SKILLS.MEMORY_MAX, Math.floor(Number(prestige || 0) / SKILLS.PRESTIGE_PER_SLOT));

export function rememberedSkills(skillIds: DomainValue, prestige: DomainValue) {
  const slots = memorySlotsOf(prestige);
  if (slots <= 0) return [];
  return [...skillIds]
    .map((id: DomainValue) => skillOf(id))
    .filter(Boolean)
    .sort((a: DomainValue, b: DomainValue) => a.tier - b.tier || a.branch.localeCompare(b.branch))
    .slice(0, slots)
    .map((s: DomainValue) => s.id);
}
