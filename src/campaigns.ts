import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ═══ FIVE PILLARS #4 — UNDERWORLD CAMPAIGNS (RuneScape quests × Fable choices) ═══
import { GameError, assertStreetActor, bumpStanding, gainRespect } from './game.ts';
import { CAMPAIGNS, campaignOf, CAMPAIGN_MIN_STANDING, levelOf } from './rules.ts';
import { bumpHonor } from './honor.ts';

const stepOf = (c: DomainValue, i: DomainValue) => c.steps[i] || null;

export async function startCampaign(ch: CharacterRecord, campaignId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const c = campaignOf(campaignId);
  if (!c) throw new GameError('bad_campaign', 'No such story.');
  const standing = Number(h.owned.npc?.[c.npc] || 0);
  if (standing < CAMPAIGN_MIN_STANDING)
    throw new GameError('standing', `${c.name} opens at standing ${CAMPAIGN_MIN_STANDING} with the fixer — do some business first.`);
  const existing = (await client.query(
    'SELECT * FROM campaign_progress WHERE character_id=$1 AND campaign_id=$2', [ch.id, campaignId])).rows[0];
  if (existing) throw new GameError(existing.claimed ? 'done' : 'already', existing.claimed
    ? 'That story is already told — it lives in your legend now.' : 'You\'re already in that story.');
  await client.query('INSERT INTO campaign_progress (character_id, campaign_id) VALUES ($1,$2)', [ch.id, campaignId]);
  return { ok: true, campaign: c.name, say: c.steps[0].say };
}

export async function chooseCampaign(ch: CharacterRecord, campaignId: DomainValue, branchId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const c = campaignOf(campaignId);
  if (!c) throw new GameError('bad_campaign', 'No such story.');
  const p = (await client.query(
    'SELECT * FROM campaign_progress WHERE character_id=$1 AND campaign_id=$2', [ch.id, campaignId])).rows[0];
  if (!p || p.completed) throw new GameError('no_choice', 'No fork in the road right now.');
  const step = stepOf(c, Number(p.step));
  if (!step?.choice) throw new GameError('no_choice', 'This part of the story is walked, not chosen.');
  const pick = step.choice.find((b: DomainValue) => b.id === branchId);
  if (!pick) throw new GameError('bad_branch', 'That was never on the table.');
  const nextStep = Number(p.step) + 1;
  const finished = nextStep >= c.steps.length;
  await client.query(
    'UPDATE campaign_progress SET step=$3, done=0, branch=$4, completed=$5 WHERE character_id=$1 AND campaign_id=$2',
    [ch.id, campaignId, nextStep, pick.id, finished]);
  const hit = pick.honor ? await bumpHonor(client, ch, pick.honor) : null;
  return { ok: true, chose: pick.label, honor: hit ? hit.applied : 0,
    honorNow: hit ? hit.honor : Number(ch.honor || 0), honorAsked: pick.honor || 0, completed: finished,
    say: finished ? null : stepOf(c, nextStep)?.say };
}

export async function claimCampaign(ch: CharacterRecord, campaignId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const c: DomainValue = campaignOf(campaignId);
  if (!c) throw new GameError('bad_campaign', 'No such story.');
  const p = (await client.query(
    'SELECT * FROM campaign_progress WHERE character_id=$1 AND campaign_id=$2', [ch.id, campaignId])).rows[0];
  if (!p || !p.completed) throw new GameError('not_done', 'The story isn\'t over yet.');
  if (p.claimed) throw new GameError('claimed', 'You already collected on that one.');
  await client.query(
    'UPDATE campaign_progress SET claimed=true WHERE character_id=$1 AND campaign_id=$2', [ch.id, campaignId]);
  const branchCash = p.branch
    ? (c.steps.find((s: DomainValue) => s.choice?.some((b: DomainValue) => b.id === p.branch))?.choice
        .find((b: DomainValue) => b.id === p.branch)?.cash || 0) : 0;
  const cash = Number(c.reward.cash || 0) + branchCash;
  if (cash > 0) {
    ch.cash = Number(ch.cash) + cash;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'campaign:reward', counterparty: c.npc });
  }
  const respect = 25 * levelOf(Number(ch.respect || 0));
  gainRespect(h, ch, respect);
  const hit = c.reward.honor ? await bumpHonor(client, ch, c.reward.honor) : null;
  if (c.reward.standing) await bumpStanding(client, h, ch, c.npc, c.reward.standing, { business: false });
  if (c.reward.title) ch.title = c.reward.title;
  return { ok: true, campaign: c.name, cash, respect, honor: hit ? hit.applied : 0,
    honorNow: hit ? hit.honor : Number(ch.honor || 0), honorAsked: c.reward.honor || 0,
    standing: c.reward.standing || 0, title: c.reward.title || null };
}

export async function campaignBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const progress = Object.fromEntries((await client.query(
    'SELECT * FROM campaign_progress WHERE character_id=$1', [ch.id])).rows.map((p: DomainValue) => [p.campaign_id, p]));
  return {
    minStanding: CAMPAIGN_MIN_STANDING,
    campaigns: CAMPAIGNS.map((c: DomainValue) => {
      const p = progress[c.id];
      const standing = Number(h.owned.npc?.[c.npc] || 0);
      const step = p && !p.completed ? stepOf(c, Number(p.step)) : null;
      return {
        id: c.id, npc: c.npc, name: c.name, blurb: c.blurb, steps: c.steps.length,
        available: !p && standing >= CAMPAIGN_MIN_STANDING,
        locked: !p && standing < CAMPAIGN_MIN_STANDING, standing,
        active: !!p && !p.completed, step: p ? Number(p.step) : 0,
        done: p ? Number(p.done) : 0, need: step?.n || null,
        say: step?.say || null,
        choice: step?.choice ? step.choice.map((b: DomainValue) => ({ id: b.id, label: b.label, honor: b.honor || 0 })) : null,
        action: step?.action || null,
        completed: !!p?.completed, claimed: !!p?.claimed,
        reward: { cash: c.reward.cash, standing: c.reward.standing, honor: c.reward.honor, title: c.reward.title },
      };
    }),
  };
}
