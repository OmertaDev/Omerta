import type { ActionContext, CharacterRecord, DomainRow, DomainValue, OwnedState, PoolClientLike } from './types.ts';
// SKILLS & SPECIALIZATIONS (design: omerta-skills-design.md). The character BUILD layer: three
import { GameError } from './game.ts';
import { SKILLS, skillOf, activeOf, ultimateOf, grandmasteriesFor, activeCdFor, levelOf, assetEnergyCap, M8, jailed , coolLeft, coolWait } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { claimFirst } from './firsts.ts';

const prestigePoints = (prestige: DomainValue) => Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(prestige || 0) / SKILLS.PRESTIGE_PER_POINT));
const pointsOf = (ch: CharacterRecord, owned: OwnedState, prestige = 0) => {
  const fromLevel = Math.floor(levelOf(Number(ch.respect)) / SKILLS.LVL_PER_POINT);
  const bonus = prestigePoints(prestige);
  const total = fromLevel + bonus;
  const spent = [...(owned.skills || [])].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
  return { total, spent, available: Math.max(0, total - spent), fromLevel, prestigeBonus: bonus };
};

export async function learnSkill(ch: CharacterRecord, skillId: DomainValue, client: PoolClientLike, h: ActionContext) {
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
  const a = activeOf(abilityId);
  const ult: DomainValue = a ? null : ultimateOf(abilityId);
  if (!a && !ult) throw new GameError('bad_active', 'No such ability.');
  if (a && !h.owned.skills.has(a.req)) throw new GameError('locked', `${a.name} is unlocked by ${skillOf(a.req)?.name}.`);
  if (ult && !ult.reqs.every((r: DomainValue) => h.owned.skills.has(r)))
    throw new GameError('locked', `${ult.active.name} needs ${ult.reqs.map((r: DomainValue) => skillOf(r)?.name).join(' + ')}.`);
  if (jailed(ch)) throw new GameError('jailed', "You can't pull that off from a cell.");
  const cd = activeCdFor(h.owned.skills);
  const actCool = coolLeft(new Date(ch.active_at).getTime() + cd);
  if (actCool)
    throw new GameError('cooldown', `You need ${coolWait(actCool)} to catch your breath before the next one.`, { cooldownSeconds: actCool });
  const energyMax = 50 + 2 * levelOf(Number(ch.respect)) + assetEnergyCap(h.owned.assets || []);
  const nerveMax = 10 + levelOf(Number(ch.respect));
  const name = a ? a.name : ult.active.name;
  const result: DomainRow = {};
  const givesEnergy = ['adrenaline', 'kingpins_rush', 'full_throttle'].includes(abilityId);
  const givesNerve  = ['moxie', 'kingpins_rush', 'ghost_protocol'].includes(abilityId);
  const clearsOps   = ['hot_wire', 'full_throttle', 'ghost_protocol'].includes(abilityId);
  if (givesEnergy) { ch.energy = energyMax; result.energy = energyMax; }
  if (givesNerve)  { ch.nerve = nerveMax;   result.nerve = nerveMax; }
  if (clearsOps)   { ch.heist_at = null; ch.world_raid_at = null; result.cooldownsCleared = ['heist', 'world_raid']; }
  await client.query('UPDATE characters SET active_at=now() WHERE id=$1', [ch.id]);
  ch.active_at = new Date();
  await h.track(client, ch.account_id, 'skill_active', { ability: abilityId, ultimate: !!ult });
  return { ok: true, ability: abilityId, name, ...result, cooldownSeconds: Math.ceil(cd / 1000) };
}

export async function respecOne(ch: CharacterRecord, skillId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const s = skillOf(skillId);
  if (!s) throw new GameError('bad_skill', 'Nobody teaches that around here.');
  if (!h.owned.skills.has(s.id)) throw new GameError('not_known', "You don't know that one.");
  const dependent = SKILLS.TREE.find((x: DomainValue) => x.branch === s.branch && x.tier === s.tier + 1);
  if (dependent && h.owned.skills.has(dependent.id))
    throw new GameError('dependent', `Unlearn ${dependent.name} first — it builds on this.`);
  const respecCool = coolLeft(new Date(ch.respec_at).getTime() + M8.RESPEC_CD_MS);
  if (respecCool)
    throw new GameError('cooldown', `The trainer sees you once a day — ${coolWait(respecCool)} to go.`, { cooldownSeconds: respecCool });
  await spendOmr(client, h, SKILLS.RESPEC_ONE_OMR, 'respec:skills'); // rides the respec omr vocabulary — zero invariant change
  await client.query('DELETE FROM character_skills WHERE character_id=$1 AND skill_id=$2', [ch.id, s.id]);
  h.owned.skills.delete(s.id);
  ch.respec_at = new Date();
  await h.track(client, ch.account_id, 'skill_respec_one', { skill: s.id });
  return { ok: true, unlearned: s.id, name: s.name, omr: SKILLS.RESPEC_ONE_OMR, points: pointsOf(ch, h.owned, h.acct?.prestige) };
}

export async function respecSkills(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.skills.size) throw new GameError('none', 'Nothing to unlearn.');
  const respecCool = coolLeft(new Date(ch.respec_at).getTime() + M8.RESPEC_CD_MS);
  if (respecCool)
    throw new GameError('cooldown', `The trainer sees you once a day — ${coolWait(respecCool)} to go.`, { cooldownSeconds: respecCool });
  await spendOmr(client, h, SKILLS.RESPEC_OMR, 'respec:skills'); // balance-guarded burn
  await client.query('DELETE FROM character_skills WHERE character_id=$1', [ch.id]);
  const unlearned = [...h.owned.skills];
  h.owned.skills = new Set();
  ch.respec_at = new Date();
  await h.track(client, ch.account_id, 'skill_respec', { unlearned });
  return { ok: true, unlearned, names: unlearned.map((id: DomainValue) => skillOf(id)?.name || id),
    omr: SKILLS.RESPEC_OMR, points: pointsOf(ch, h.owned, h.acct?.prestige) };
}

export function skillsBoard(ch: CharacterRecord, h: DomainValue) {
  const owned = h.owned.skills;
  const cd = activeCdFor(owned); // step four: a grandmaster's shared active cooldown is shorter
  const cdLeft = ch.active_at ? Math.max(0, cd - (Date.now() - new Date(ch.active_at).getTime())) : 0;
  const prestige = Number(h.acct?.prestige || 0);
  const grands = grandmasteriesFor(owned);
  return {
    lvlPerPoint: SKILLS.LVL_PER_POINT, respecOmr: SKILLS.RESPEC_OMR, respecOneOmr: SKILLS.RESPEC_ONE_OMR,
    points: pointsOf(ch, h.owned, prestige),
    tree: SKILLS.TREE.map((s: DomainValue) => ({ ...s, known: owned.has(s.id) })),
    actives: SKILLS.ACTIVES.map((a: DomainValue) => ({ id: a.id, name: a.name, desc: a.desc, req: a.req, unlocked: owned.has(a.req) })),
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
