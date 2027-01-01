import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE CAREER — the post-First-Week progression ladder (task #308; the CAREER block in rules.tail).
import { CAREER, hospitalized, inHole, jailed, levelOf, masteryLvlOf, safeHoused, witproActive } from './rules.ts';
import { GameError } from './game.ts';

// ── the task checks — keyed by id, reading the loadOwned cache + h.acct (two targeted queries).
const n = (x: DomainValue) => Number(x || 0);
export const CHECKS: DomainValue = {
  ca_path:    (ch: CharacterRecord) => !!ch.path,
  ca_strap:   (ch: CharacterRecord, h: ActionContext) => (h.owned.guns || []).length >= 1,
  ca_wheels:  (ch: CharacterRecord, h: ActionContext) => (h.owned.cars || []).length >= 1,
  ca_bank:    (ch: CharacterRecord) => n(ch.bank) >= 25000,
  ca_regimen: (ch: CharacterRecord, h: ActionContext) => Object.values(h.owned.disciplines || {}).some((xp: DomainValue) => n(xp) > 0),
  ca_hustle:  (ch: CharacterRecord, h: ActionContext, x: DomainValue) => x.hustleDone,
  so_jump:    (ch: CharacterRecord, h: ActionContext) => n(h.owned.mastery?.muscle) > 0,          // muscle XP fires on jump/shakedown WINS only
  so_earner:  (ch: CharacterRecord, h: ActionContext) => (h.owned.rackets || []).length >= 1 || (h.owned.assets || []).length >= 1,
  so_crew:    (ch: CharacterRecord, h: ActionContext) => n(h.acct?.heists_pulled) >= 1,
  so_product: (ch: CharacterRecord, h: ActionContext) => n(h.owned.mastery?.chemistry) > 0,       // cook/deal both school chemistry
  so_fight:   (ch: CharacterRecord, h: ActionContext) => n(h.owned.mastery?.fists) > 0 || n(h.acct?.duel_wins) >= 1, // duel/bout wins school fists or wetwork
  so_trade:   (ch: CharacterRecord, h: ActionContext) => n(h.owned.mastery?.commerce) > 0,        // a goods sale at a margin is commerce
  md_front:   (ch: CharacterRecord, h: ActionContext) => (h.owned.businesses || []).length >= 1,
  md_family:  (ch: CharacterRecord, h: ActionContext) => !!h.owned.gang,
  md_freight: (ch: CharacterRecord, h: ActionContext) => n(h.acct?.smuggled) > 0 || n(h.acct?.freight_delivered) > 0,
  md_stable:  (ch: CharacterRecord, h: ActionContext, x: DomainValue) => (h.owned.fighters || []).length >= 1 || x.hasRacer,
  md_legit:   (ch: CharacterRecord, h: ActionContext) => n(h.acct?.staked) > 0,                   // D11: the paper book retired — staking IS going legit
  md_shield:  (ch: CharacterRecord, h: ActionContext, x: DomainValue) => x.boughtShield,
  cp_vice:    (ch: CharacterRecord, h: ActionContext) => n(h.owned.mastery?.gambling) > 0 || n(h.acct?.race_wins) >= 1 || n(h.acct?.boxing_wins) >= 1 || n(h.acct?.racer_wins) >= 1,
  cp_kingpin: (ch: CharacterRecord, h: ActionContext) => n(h.acct?.product_moved) >= 50000,
  cp_spy:     (ch: CharacterRecord, h: ActionContext) => n(h.acct?.intel_ops) >= 1,
  cp_blood:   (ch: CharacterRecord, h: ActionContext) => n(h.acct?.kills) >= 1 || n(h.owned.mastery?.wetwork) > 0,
  cp_empire:  (ch: CharacterRecord, h: ActionContext) => (h.owned.businesses || []).length + (h.owned.rackets || []).length + (h.owned.assets || []).length >= 3,
  cp_estate:  (ch: CharacterRecord, h: ActionContext) => !!h.owned.estate,
  dn_legend:  (ch: CharacterRecord, h: ActionContext) => n(h.acct?.smuggled) >= 250000 || n(h.acct?.product_moved) >= 250000 || n(h.acct?.tycoon_earned) >= 250000,
  dn_master:  (ch: CharacterRecord, h: ActionContext) => Object.values(h.owned.mastery || {}).some((xp: DomainValue) => masteryLvlOf(n(xp)) >= 25),
  dn_dynasty: (ch: CharacterRecord, h: ActionContext) => !!h.acct?.minted,                        // D11: dynasty naming retired — a minted identity is the bloodline made permanent
  dn_monument:(ch: CharacterRecord, h: ActionContext, x: DomainValue) => x.builtMonument,
  dn_champ:   (ch: CharacterRecord, h: ActionContext) => n(h.acct?.boxing_wins) >= 10 || n(h.acct?.race_wins) >= 10 || n(h.acct?.racer_wins) >= 10 || (n(h.acct?.race_wins) + n(h.acct?.racer_wins)) >= 10 || n(h.acct?.duel_wins) >= 5,
  dn_name:    (ch: CharacterRecord) => levelOf(n(ch.respect)) >= 40,
  cb_chair:     (ch: CharacterRecord, h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss',
  cb_cartel:    (ch: CharacterRecord, h: ActionContext) => n(h.acct?.smuggled) + n(h.acct?.product_moved) + n(h.acct?.tycoon_earned) >= 500000,
  cb_syndicate: (ch: CharacterRecord, h: ActionContext) => Object.values(h.owned.mastery || {}).filter((xp: DomainValue) => n(xp) > 0).length >= 5
    && Object.values(h.owned.mastery || {}).some((xp: DomainValue) => masteryLvlOf(n(xp)) >= 35),
  cb_warchest:  (ch: CharacterRecord, h: ActionContext) => n(ch.cash) + n(ch.bank) >= 250000 || n(h.owned.gang?.treasury) >= 250000,
  cb_compound:  (ch: CharacterRecord, h: ActionContext) => !!h.owned.estate && !!h.acct?.minted && n(h.acct?.staked) >= 5,
  cb_overlord:  (ch: CharacterRecord, h: ActionContext) => levelOf(n(ch.respect)) >= 40 && n(h.acct?.kills) >= 1 && n(h.acct?.heists_pulled) >= 1 && n(h.acct?.intel_ops) >= 1,
  sk_level:     (ch: CharacterRecord) => levelOf(n(ch.respect)) >= 65,
  sk_mod:       (ch: CharacterRecord, h: ActionContext) => n(h.owned.items?.mod_tungsten) >= 1 || n(h.owned.items?.mod_kevlar) >= 1 || n(h.owned.items?.mod_hairtrigger) >= 1,
  sk_heists:    (ch: CharacterRecord, h: ActionContext) => n(h.acct?.heists_pulled) >= 10,
  sk_ledger:    (ch: CharacterRecord, h: ActionContext) => n(h.acct?.smuggled) + n(h.acct?.product_moved) + n(h.acct?.tycoon_earned) >= 1_500_000,
  sk_trades:    (ch: CharacterRecord, h: ActionContext) => Object.values(h.owned.mastery || {}).some((xp: DomainValue) => masteryLvlOf(n(xp)) >= 45),
  sk_estate:    (ch: CharacterRecord, h: ActionContext) => n(h.owned.estate?.tier) >= 3,
  id_level:     (ch: CharacterRecord) => levelOf(n(ch.respect)) >= 90,
  id_blood:     (ch: CharacterRecord, h: ActionContext) => n(h.acct?.kills) >= 5 || n(h.acct?.cartel_damage) >= 2_500_000,
  id_heists:    (ch: CharacterRecord, h: ActionContext) => n(h.acct?.heists_pulled) >= 25,
  id_warchest:  (ch: CharacterRecord, h: ActionContext) => n(ch.cash) + n(ch.bank) >= 1_000_000 || n(h.owned.gang?.treasury) >= 1_000_000,
  id_prestige:  (ch: CharacterRecord, h: ActionContext) => n(h.acct?.prestige) >= 25 || n(h.acct?.retired_elders) >= 1,
  id_empire:    (ch: CharacterRecord, h: ActionContext) => Object.values(h.owned.mastery || {}).filter((xp: DomainValue) => n(xp) > 0).length >= 6
    && Object.values(h.owned.mastery || {}).some((xp: DomainValue) => masteryLvlOf(n(xp)) >= 50),
};

export async function extraSignals(client: Queryable, ch: CharacterRecord) {
  const row = (await client.query(
    `SELECT
       EXISTS(SELECT 1 FROM hustles WHERE character_id=$1 AND step>=3) AS hustle_done,
       EXISTS(SELECT 1 FROM racers WHERE character_id=$1) AS has_racer,
       EXISTS(SELECT 1 FROM transactions WHERE character_id=$1 AND reason IN ('safehouse','bodyguard:hire') AND amount < 0) AS bought_shield,
       EXISTS(SELECT 1 FROM megaproject_contributions WHERE account_id=$2) AS built_monument`,
    [ch.id, ch.account_id],
  )).rows[0];
  return {
    hustleDone: Boolean(row?.hustle_done),
    hasRacer: Boolean(row?.has_racer),
    boughtShield: Boolean(row?.bought_shield),
    builtMonument: Boolean(row?.built_monument),
  };
}

const claimedSet = async (client: Queryable, accountId: DomainValue) => new Set((await client.query(
  'SELECT task_id FROM career_claims WHERE account_id=$1', [accountId])).rows.map((r: DomainValue) => r.task_id));

function tierStates(claimed: DomainValue) {
  return CAREER.TIERS.map((t: DomainValue, i: DomainValue) => {
    const done = t.tasks.filter((k: DomainValue) => claimed.has(k.id)).length;
    return { tier: t, done, open: i === 0 ? true : null }; // open resolved in a second pass below
  }).map((s: DomainValue, i: DomainValue, arr: DomainValue) => {
    if (i > 0) s.open = arr[i - 1].done >= CAREER.NEED;
    return s;
  });
}

// ── GET /v1/career — the ladder, server-computed ready/claimed per task ──
export async function careerBoard(ch: CharacterRecord, client: Queryable, h: DomainValue) {
  const claimed = await claimedSet(client, ch.account_id);
  const x = h?.extraSignals || await extraSignals(client, ch);
  const states = tierStates(claimed);
  return {
    need: CAREER.NEED,
    tiers: states.map(({ tier: t, done, open }: DomainValue) => ({
      id: t.id, name: t.name, capstone: t.capstone, open, done, of: t.tasks.length,
      complete: done >= t.tasks.length,
      tasks: t.tasks.map((k: DomainValue) => ({ id: k.id, name: k.name, cash: k.cash, how: k.how, tab: k.tab,
        claimed: claimed.has(k.id),
        ready: open && !claimed.has(k.id) && !!CHECKS[k.id]?.(ch, h, x) })),
    })),
  };
}

// ── POST /v1/career/:taskId — claim a done task (cash faucet, once ever per account) ──
export async function claimCareer(ch: CharacterRecord, taskId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no collecting career payouts from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No collecting career payouts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before collecting career payouts.');
  if (witproActive(ch)) throw new GameError('witpro', 'No collecting career payouts under witness protection.');
  const tierIdx = CAREER.TIERS.findIndex((t: DomainValue) => t.tasks.some((k: DomainValue) => k.id === taskId));
  if (tierIdx < 0) throw new GameError('bad_task', 'No such rung on the ladder.');
  const tier = CAREER.TIERS[tierIdx];
  const task: DomainValue = tier.tasks.find((k: DomainValue) => k.id === taskId);
  const claimed = await claimedSet(client, ch.account_id);
  const states = tierStates(claimed);
  if (!states[tierIdx].open) throw new GameError('tier_locked', `Climb first — ${CAREER.NEED} claims in the tier below open ${tier.name}.`);
  if (claimed.has(taskId)) throw new GameError('claimed', 'Already collected.');
  const x = await extraSignals(client, ch);
  if (!Object.hasOwn(CHECKS, taskId) || !CHECKS[taskId](ch, h, x)) throw new GameError('not_done', `Not yet — ${task.how}`);
  const ins = await client.query(
    'INSERT INTO career_claims (account_id, task_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [ch.account_id, taskId]);
  if (!ins.rowCount) throw new GameError('claimed', 'Already collected.');
  const doneNow = states[tierIdx].done + 1;
  const capstone = doneNow >= tier.tasks.length ? tier.capstone : 0;
  const pay = task.cash + capstone;
  ch.cash = n(ch.cash) + pay;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: `career:${taskId}` });
  await h.notify(client, ch.id, 'career_claim', { task: task.name, tier: tier.name, pay, capstone: capstone || undefined });
  return { ok: true, task: task.name, tier: tier.name, pay, capstone: capstone || undefined,
    tierDone: doneNow, tierOf: tier.tasks.length };
}
