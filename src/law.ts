import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE LAW / RICO / INFORMANTS — the state-run PvE antagonist (design omerta-law-rico-design.md).
import crypto from 'node:crypto';
import { GameError, ledger, rngLog, notify, track, bus, npcTier } from './game.ts';
import { bumpHonor } from './honor.ts';
import { LAW, M3, rapStageOf, bribeCostOf, retainerActive, witproActive, envelopeActive, bustProbOf,
         cityLawEventOf, dayOf, cityHourOf, HONOR, jailed, inHole, hospitalized, safeHoused, usd } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { decayedScrutiny } from './business.ts';
import { rookieShielded, sleepWindowActive } from './social/shared.ts';
import { assertKnownExcludingOwnBounty } from './social/contracts.ts';

async function familyFoundationTier(client: PoolClientLike, characterId: DomainValue, indictedAt: DomainValue = null) {
  const r = (await client.query(
    'SELECT g.foundation, gm.joined_at FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id WHERE gm.character_id=$1', [characterId])).rows[0];
  if (!r) return 0;
  if (indictedAt && r.joined_at && new Date(r.joined_at) > new Date(indictedAt)) return 0;
  return Number(r.foundation || 0);
}

function appliedFoundationTier(ch: CharacterRecord, h: ActionContext) {
  const tier = Number(h.owned?.gang?.foundation || 0);
  const joinedAt = h.owned?.gangJoinedAt;
  if (ch.indicted_at && joinedAt && new Date(joinedAt) > new Date(ch.indicted_at)) return 0;
  return tier;
}

// ── GET /v1/law — the public rap sheet + docket ──
export function lawBoard(ch: CharacterRecord, h: DomainValue) {
  const acct = h.acct || {};
  const exposure = Number(ch.heat_exposure || 0);
  const ev = cityLawEventOf(dayOf());
  const indicted = !!ch.indicted_at;
  const foundationTier = appliedFoundationTier(ch, h); // THE FOUNDATION: the family charity softens the trial (freeload-gated)
  const ricoSeals = Number(acct.rico_seals || 0);
  const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
  const rawConvictionP = indicted ? bustProbOf(ch, Date.now(), foundationTier) : 0;
  const effConvictionP = indicted ? (sealCut > 0 ? Math.min(rawConvictionP, Math.max(0.05, rawConvictionP - sealCut)) : rawConvictionP) : 0;
  const maxFrontScrutiny = (h.owned?.businesses || []).reduce(
    (mx: number, b: DomainValue) => Math.max(mx, Math.round(decayedScrutiny(b))),
    0,
  );
  return {
    stage: rapStageOf(exposure, ch.indicted_at),
    exposure: Math.round(exposure),
    ricoSeals,
    maxFrontScrutiny,
    thresholds: { watched: LAW.WATCHED_AT, investigation: LAW.INVESTIGATE_AT, indict: LAW.INDICT_AT },
    watch: LAW.WATCH,                                   // heat above this feeds the case
    bribeCost: indicted ? null : bribeCostOf(exposure, Number(ch.cash || 0) + Number(ch.bank || 0)), // the beat cop can't drop a filed case
    bribeClears: LAW.BRIBE_CLEAR,
    retainer: { cost: LAW.RETAINER_COST,
      active: retainerActive(ch),
      seconds: retainerActive(ch) ? Math.max(0, Math.ceil((new Date(ch.retainer_until).getTime() - Date.now()) / 1000)) : 0 },
    envelope: { cost: LAW.ENVELOPE_OMR, gainMult: LAW.ENVELOPE_GAIN_MULT, bleedMult: LAW.ENVELOPE_BLEED_MULT,
      active: envelopeActive(ch),
      seconds: envelopeActive(ch) ? Math.max(0, Math.ceil((new Date(ch.envelope_until).getTime() - Date.now()) / 1000)) : 0 },
    indicted,
    graceSeconds: indicted ? Math.max(0, Math.ceil((new Date(ch.indicted_at).getTime() + LAW.INDICT_GRACE_MS - Date.now()) / 1000)) : 0,
    convictionOdds: indicted ? Math.round(effConvictionP * 100) : null,
    forfeitRate: LAW.FORFEIT_RATE,
    plea: indicted ? { forfeitRate: LAW.PLEA_FORFEIT_RATE, jailSeconds: LAW.PLEA_JAIL_S } : null,
    jury: { bought: !!ch.jury_bought, cost: LAW.JURY_COST_OMR, cashCost: 75000, fixerTier: npcTier(h, 'fixer'), fixerStandingGoal: 3, cuts: LAW.JURY_BUST_MULT },
    rat: !!acct.rat,
    witpro: { active: witproActive(ch),
      seconds: witproActive(ch) ? Math.max(0, Math.ceil((new Date(ch.witpro_until).getTime() - Date.now()) / 1000)) : 0,
      available: !!acct.rat && !ch.witpro_until },
    cityEvent: { id: ev.id, name: ev.name, exposureMult: LAW.EXPOSURE_EVENT[ev.id] ?? 1 },
    patrol: cityHourOf().patrol,
  };
}

async function trimInformantsToExposure(client: PoolClientLike, targetId: DomainValue, exposure: number) {
  const cap = Math.max(0, Math.floor(exposure));
  if (cap <= 0) {
    await client.query('DELETE FROM informants WHERE target_character=$1', [targetId]);
    return;
  }
  const rows = (await client.query(
    'SELECT id, seed FROM informants WHERE target_character=$1 ORDER BY created_at DESC, id DESC FOR UPDATE',
    [targetId],
  )).rows;
  let budget = cap;
  for (const row of rows) {
    const seed = Math.max(0, Math.floor(Number(row.seed || 0)));
    if (budget <= 0) {
      await client.query('DELETE FROM informants WHERE id=$1', [row.id]);
    } else if (seed > budget) {
      await client.query('UPDATE informants SET seed=$2 WHERE id=$1', [row.id, budget]);
      budget = 0;
    } else {
      budget -= seed;
    }
  }
}

// ── Phase 1 — the bribe (knock the case down a band) ──
export async function bribe(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the beat cop from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No reaching the beat cop from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before squaring up with the precinct.");
  if (ch.indicted_at) throw new GameError('indicted', 'The case is filed — the beat cop is off it. See a lawyer.');
  if (safeHoused(ch)) throw new GameError('safe', "You won't meet a cop while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no meeting beat cops under marshal cover.");
  const exposure = Number(ch.heat_exposure || 0);
  if (exposure < LAW.WATCH) throw new GameError('clean', "Nothing to bribe away — you're not on anyone's radar.");
  const cost = bribeCostOf(exposure, Number(ch.cash || 0) + Number(ch.bank || 0));
  if (Number(ch.cash) < cost) throw new GameError('cash', `The envelope needs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.heat_exposure = Math.max(0, exposure - LAW.BRIBE_CLEAR);
  await trimInformantsToExposure(client, ch.id, ch.heat_exposure);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]); // seized cash → the buyback pool
  await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'law:bribe' });
  return { ok: true, cost, exposure: Math.round(ch.heat_exposure), stage: rapStageOf(ch.heat_exposure, ch.indicted_at) };
}

// ── Phase 1 — the lawyer (a time-boxed retainer that softens the bust) ──
export async function retainer(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calling a lawyer from solitary.");
  const cost = LAW.RETAINER_COST;
  if (Number(ch.cash) < cost) throw new GameError('cash', `The retainer is ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  const base = retainerActive(ch) ? new Date(ch.retainer_until).getTime() : Date.now();
  ch.retainer_until = new Date(base + LAW.RETAINER_MS);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]);
  await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'law:retainer' });
  return { ok: true, cost, retainerSeconds: Math.ceil((new Date(ch.retainer_until).getTime() - Date.now()) / 1000) };
}

// ── THE ENVELOPE — the standing graft: pay $OMR to keep the cops burying your file ──
export async function payEnvelope(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the precinct from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No reaching the precinct from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before paying the precinct.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before dropping an envelope at the precinct.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no precinct envelopes under marshal cover.");
  await spendOmr(client, h, LAW.ENVELOPE_OMR, 'law:envelope'); // gates on h.acct.omr, debits in-memory, ledgers the burn
  const base = envelopeActive(ch) ? new Date(ch.envelope_until).getTime() : Date.now();
  ch.envelope_until = new Date(base + LAW.ENVELOPE_MS);
  await track(client, ch.account_id, 'envelope', { omr: LAW.ENVELOPE_OMR });
  return { ok: true, spent: LAW.ENVELOPE_OMR, gainMult: LAW.ENVELOPE_GAIN_MULT,
    envelopeSeconds: Math.ceil((new Date(ch.envelope_until).getTime() - Date.now()) / 1000) };
}

// ── the §10.4 heart: a conviction seizes pocket+bank into the confiscation buffer ──
async function resolveBust(client: PoolClientLike, h: DomainValue, ch: DomainValue, { forced = false }: DomainValue = {}) {
  const foundationTier = await familyFoundationTier(client, ch.id, ch.indicted_at); // the family charity softens the trial (freeload-gated; covers the offline whale)
  const ricoSeals = h?.acct && 'rico_seals' in h.acct
    ? Number(h.acct.rico_seals || 0)
    : Number((await client.query('SELECT rico_seals FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.rico_seals || 0);
  const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
  const rawP = bustProbOf(ch, Date.now(), foundationTier);
  const p = process.env.LAW_BUST_P != null ? Number(process.env.LAW_BUST_P) : (sealCut > 0 ? Math.min(rawP, Math.max(0.05, rawP - sealCut)) : rawP);
  const roll = Math.random();
  const convicted = roll < p;
  await rngLog(client, ch.id, 'rico', roll, convicted ? `convicted (P ${p.toFixed(3)})` : `acquitted (P ${p.toFixed(3)})`);
  ch.indicted_at = null;            // the case resolves either way
  ch.jury_bought = false;           // a bought jury is spent on this trial
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  if (!convicted) {
    ch.heat_exposure = Math.min(Number(ch.heat_exposure || 0), LAW.ACQUIT_TO);
    await notify(client, ch.id, 'acquitted', {});
    await track(client, ch.account_id, 'rico', { convicted: false, forced });
    return { convicted: false, forfeited: 0, roll, p, jailSeconds: 0 };
  }
  const rate = LAW.FORFEIT_RATE * (retainerActive(ch) ? LAW.RETAINER_FORFEIT_MULT : 1);
  const want = Math.floor((Number(ch.cash) + Number(ch.bank)) * rate);
  const fromPocket = Math.min(want, Math.floor(Number(ch.cash)));
  const fromBank = Math.min(want - fromPocket, Math.floor(Number(ch.bank)));
  const total = fromPocket + fromBank;
  if (total > 0) {
    ch.cash = Number(ch.cash) - fromPocket;
    ch.bank = Number(ch.bank) - fromBank;
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Number(ch.bank)); // marker can't exceed the balance
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [total]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -total, reason: 'law:forfeit' });
  }
  ch.heat_exposure = 0;             // the sheet is spent (they can be built up and busted again)
  const bustBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(bustBase + LAW.BUST_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  await notify(client, ch.id, 'busted', { forfeited: total, jailSeconds: LAW.BUST_JAIL_S });
  bus.emit('streets', { type: 'busted', who: ch.name });
  await track(client, ch.account_id, 'rico', { convicted: true, forfeited: total, forced });
  return { convicted: true, forfeited: total, roll, p, jailSeconds: LAW.BUST_JAIL_S };
}

// ── Phase 3 — plea: settle for a certain, smaller loss + a short stretch ──
export async function plea(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no courtroom deals from solitary.");
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No case to settle.');
  const want = Math.floor((Number(ch.cash) + Number(ch.bank)) * LAW.PLEA_FORFEIT_RATE);
  const fromPocket = Math.min(want, Math.floor(Number(ch.cash)));
  const fromBank = Math.min(want - fromPocket, Math.floor(Number(ch.bank))); // clamp so a fractional bank can't go negative
  const total = fromPocket + fromBank;
  if (total > 0) {
    ch.cash = Number(ch.cash) - fromPocket;
    ch.bank = Number(ch.bank) - fromBank;
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Number(ch.bank));
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [total]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -total, reason: 'law:plea' });
  }
  ch.indicted_at = null; ch.heat_exposure = 0; ch.jury_bought = false;
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  const pleaBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(pleaBase + LAW.PLEA_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  await track(client, ch.account_id, 'rico', { plea: true, forfeited: total });
  return { ok: true, forfeited: total, jailSeconds: LAW.PLEA_JAIL_S };
}

// ── Phase 3 — buy the jury (a $OMR sink, or $75,000 cash at Fixer T3, that cuts conviction odds once) ──
const JURY_CASH_COST = 75000;
export async function buyJury(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the jury from solitary.");
  const useCash = opts?.currency === 'cash';
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No trial to fix.');
  if (ch.jury_bought) throw new GameError('done', 'The jury is already seen to.');
  const juryOddsOf = () => {
    const ricoSeals = Number(h.acct?.rico_seals || 0);
    const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
    const raw = bustProbOf(ch, Date.now(), appliedFoundationTier(ch, h));
    return Math.round((sealCut > 0 ? Math.min(raw, Math.max(0.05, raw - sealCut)) : raw) * 100);
  };
  if (useCash) {
    if (npcTier(h, 'fixer') < 3)
      throw new GameError('standing', 'Cash juror tampering takes Fixer tier 3 underworld standing — earn her trust or reach the box with $OMR.');
    if (Number(ch.cash) < JURY_CASH_COST)
      throw new GameError('cash', `Reaching a juror through the Fixer runs ${usd(JURY_CASH_COST)} in pocket cash.`);
    ch.cash = Number(ch.cash) - JURY_CASH_COST;
    ch.jury_bought = true;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [JURY_CASH_COST]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -JURY_CASH_COST, reason: 'law:jury' });
    return { ok: true, spent: 0, cashSpent: JURY_CASH_COST, convictionOdds: juryOddsOf() };
  }
  const acct = h.acct;
  if (Number(acct.omr) < LAW.JURY_COST_OMR) throw new GameError('omr', `Reaching the jury costs ${LAW.JURY_COST_OMR} $OMR.`);
  acct.omr = Number(acct.omr) - LAW.JURY_COST_OMR;
  ch.jury_bought = true;
  await ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -LAW.JURY_COST_OMR, reason: 'law:jury' });
  return { ok: true, spent: LAW.JURY_COST_OMR, convictionOdds: juryOddsOf() };
}

// ── Phase 3 — demand trial now (resolve the indictment immediately, player agency) ──
export async function demandTrial(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no courtroom appearances from solitary.");
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No case against you.');
  const res = await resolveBust(client, h, ch, { forced: false });
  return { ok: true, ...res };
}

// ── Phase 4 — the flip: turn state's evidence (two-party — names a rival) ──
export async function flip(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no cutting deals from solitary.");
  if (safeHoused(ch)) throw new GameError('safe', "Surface from your safehouse before meeting the prosecutors.");
  if (hospitalized(ch)) throw new GameError('hosp', "Recover from the hospital before cutting a deal.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already under marshal protection.");
  if (!ch.indicted_at) throw new GameError('not_indicted', "You've nothing to trade — no case against you.");
  if (h.acct.rat) throw new GameError('already_rat', "You've already turned. There's no lower to go.");
  if (victim.is_npc) throw new GameError('npc', 'The prosecutors want a real player, not a nobody.');
  if (witproActive(victim)) throw new GameError('witpro', 'They are already in protective custody — the marshals will not touch them.');
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — prosecutors can't move on them while they're sleeping.");
  if (rookieShielded(victim, h.victimAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  ch.indicted_at = null; ch.heat_exposure = 0; ch.jury_bought = false;
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  const flipBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(flipBase + LAW.FLIP_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  h.acct.rat = true; // the permanent badge — follows the bloodline (persistAccount)
  await bumpHonor(client, ch, HONOR.RAT); // #1: the deepest stain there is
  victim.heat_exposure = Number(victim.heat_exposure || 0) + LAW.FLIP_SEED;
  let namedIndicted = false;
  if (victim.heat_exposure >= LAW.INDICT_AT && !victim.indicted_at) {
    victim.indicted_at = new Date(); namedIndicted = true;
    await notify(client, victim.id, 'indicted', { graceHours: Math.round(LAW.INDICT_GRACE_MS / 3600000) });
    bus.emit('agent:indicted', {
      accountId: victim.account_id,
      characterId: victim.id,
      exposure: Math.round(Number(victim.heat_exposure || 0)),
      indictedAt: victim.indicted_at.toISOString(),
      source: 'informant',
    });
  }
  await client.query(
    'INSERT INTO informants (id, witness_character, witness_account, target_character, target_account, seed) VALUES ($1,$2,$3,$4,$5,$6)',
    [crypto.randomUUID(), ch.id, ch.account_id, victim.id, victim.account_id, LAW.FLIP_SEED]);
  await notify(client, victim.id, 'named', { by: ch.name, seed: LAW.FLIP_SEED });
  await notify(client, ch.id, 'flipped', { named: victim.name });
  bus.emit('streets', { type: 'rat', who: ch.name }); // the town learns there's a rat (never the mark's name)
  await track(client, ch.account_id, 'flip', { named: victim.id });
  return { ok: true, named: victim.name, namedIndicted };
}

// ── Phase 4 — witness protection (a one-time untargetable relocation window) ──
export async function enterWitpro(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.acct.rat) throw new GameError('not_rat', 'Witness protection is for those who talked.');
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — the marshals collect you when you walk.");
  if (jailed(ch)) throw new GameError('jailed', 'The marshals collect you when you walk, not before.');
  if (hospitalized(ch)) throw new GameError('hosp', "Recover from the hospital before relocating with the marshals.");
  if (safeHoused(ch)) throw new GameError('safe', "Surface from your safehouse before entering witness protection.");
  if (ch.witpro_until) throw new GameError('done', "You've already used your relocation.");
  ch.witpro_until = new Date(Date.now() + LAW.WITPRO_MS);
  await notify(client, ch.id, 'witpro', { hours: Math.round(LAW.WITPRO_MS / 3600000) });
  return { ok: true, witproSeconds: Math.ceil(LAW.WITPRO_MS / 1000) };
}

export async function breakWitpro(ch: CharacterRecord, _client?: PoolClientLike) {
  if (!ch.witpro_until || new Date(ch.witpro_until) <= new Date()) {
    throw new GameError('not_witpro', 'You are not currently under marshal protection.');
  }
  ch.witpro_until = new Date(Date.now() - 1000);
  ch.heat = Math.min(100, Number(ch.heat || 0) + 25);
  return { ok: true, brokeWitpro: true, heatNow: Number(ch.heat) };
}

// ── the worker sweep — force the bust on an indicted player past the grace window ──
export async function sweepLaw(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const cutoff = new Date(now.getTime() - LAW.INDICT_GRACE_MS);
  const rows = (await pool.query(
    'SELECT id FROM characters WHERE alive AND indicted_at IS NOT NULL AND indicted_at <= $1 ORDER BY id', [cutoff])).rows;
  let convicted = 0, acquitted = 0, seized = 0;
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
      if (!ch || !ch.indicted_at || new Date(ch.indicted_at) > cutoff) { await client.query('ROLLBACK'); continue; }
      const h = { ledger, rngLog, notify, track };
      const res = await resolveBust(client, h, ch, { forced: true });
      await client.query(
        `UPDATE characters SET cash=$2, bank=$3, bank_intransit=$4, jail_until=$5,
           heat_exposure=$6, indicted_at=$7, jury_bought=$8, safe_until=$9, sleep_until=$10 WHERE id=$1`,
        [id, ch.cash, ch.bank, ch.bank_intransit ?? 0, ch.jail_until, ch.heat_exposure, ch.indicted_at, ch.jury_bought, ch.safe_until ?? null, ch.sleep_until ?? null]);
      await client.query('COMMIT');
      if (res.convicted) { convicted++; seized += res.forfeited; } else acquitted++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLaw', id, e?.message || e); }
    finally { client.release(); }
  }
  const staleTargets = (await pool.query(
    `SELECT i.target_character AS id
       FROM informants i
       LEFT JOIN characters c ON c.id = i.target_character
      GROUP BY i.target_character, c.alive, c.heat_exposure
     HAVING c.alive IS NOT TRUE OR COALESCE(SUM(i.seed), 0) > COALESCE(c.heat_exposure, 0)`,
  )).rows;
  for (const { id } of staleTargets) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT id, alive, heat_exposure FROM characters WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!ch || !ch.alive) {
        await client.query('DELETE FROM informants WHERE target_character=$1', [id]);
      } else {
        await trimInformantsToExposure(client, id, Number(ch.heat_exposure || 0));
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLaw informants', id, e?.message || e); }
    finally { client.release(); }
  }
  return { convicted, acquitted, seized, cases: rows.length };
}
