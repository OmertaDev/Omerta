import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnerRef, PoolClientLike, Queryable } from './types.ts';
// THE WIRE — the intelligence terminal (design omerta-the-wire-and-revenue-design.md). Information as
import { GameError, notify, ledger, npcTier, withCharacter } from './game.ts';
import { DISTRICTS, WIRE, wireActive, wireTierOf, wireSubTier, disinfoActive, spyRankOf, spyPerksOf, intelCost, rapStageOf, cityForecast, levelOf, dayOf, hash01, RIVALS, capoPerksOf, effectiveCapoRecruits, jailed, inHole, hospitalized, safeHoused, witproActive, usd } from './rules.ts';
import { exactDecimalGte, spendOmr } from './vanity.ts';
import { recordContact } from './contacts.ts';
import { recordPlayerIntel } from './playerintel.ts';
import { assertKnownExcludingOwnBounty } from './social/contracts.ts';
import { queuePaymentReceipt } from './payment-receipts.ts';
import { consumeMaterial } from './items.ts';

const spyOps = async (client: PoolClientLike, accountId: DomainValue) =>
  Number((await client.query('SELECT intel_ops FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.intel_ops || 0);

const bumpIntelOps = (client: PoolClientLike, accountId: DomainValue) =>
  client.query('UPDATE account_persistent SET intel_ops = intel_ops + 1 WHERE account_id=$1', [accountId]);

const heatBand = (h: ActionContext) => { const n = Number(h || 0); return n >= 80 ? 'red hot' : n >= 50 ? 'hot' : n >= 25 ? 'warm' : 'cold'; };
const wealthBand = (v: DomainValue) => {
  const n = Number(v || 0);
  if (n >= 5_000_000) return 'a whale — deep pockets';
  if (n >= 1_000_000) return 'flush';
  if (n >= 200_000) return 'comfortable';
  if (n >= 25_000) return 'getting by';
  return 'broke';
};

const WEALTH_BANDS = ['broke', 'getting by', 'comfortable', 'flush', 'a whale — deep pockets'];
const HEAT_BANDS = ['cold', 'warm', 'hot', 'red hot'];
const LAW_STAGES = ['clean', 'watched', 'investigation'];
const DUEL_STYLES_FAKE = ['brawler', 'gunslinger', 'fencer'];
function scrambleTap(intel: DomainValue, t: DomainValue) {
  const s = hash01('disinfo:' + t.id + ':' + dayOf());   // stable within a day, wrong on purpose
  const altDistricts = DISTRICTS.map((d: { id: string }) => d.id).filter((id: string) => id !== t.loc);
  const fakeLoc = altDistricts.length ? altDistricts[Math.floor(s * 100) % altDistricts.length] : intel.loc;
  return {
    ...intel,
    loc: fakeLoc,
    law: { stage: LAW_STAGES[Math.floor(s * 300) % 3], indicted: false, heat: HEAT_BANDS[Math.floor(s * 400) % 4] },
    wealth: WEALTH_BANDS[Math.floor(s * 500) % 5],
    ops: { ...intel.ops, businesses: Math.floor(s * 7) % 5, rackets: Math.floor(s * 70) % 4, territory: 0 }, // family (public record) stays true
    huntingYou: false,   // the disinfo hides the hunt from a bug
    duelStyle: intel.duelStyle ? DUEL_STYLES_FAKE[Math.floor(s * 900) % DUEL_STYLES_FAKE.length] : null,
  };
}

async function tapIntel(client: Queryable, watcherId: DomainValue, t: DomainValue) {
  const biz = Number((await client.query('SELECT COUNT(*) n FROM businesses WHERE character_id=$1', [t.id])).rows[0].n);
  const rackets = Number((await client.query('SELECT COUNT(*) n FROM character_rackets WHERE character_id=$1', [t.id])).rows[0].n);
  const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [t.id])).rows[0];
  let territory = 0, family: DomainValue = null;
  if (gm) {
    territory = Number((await client.query(
      'SELECT COUNT(*) n FROM territory_rackets WHERE owner_gang=$1', [gm.gang_id])).rows[0].n);
    family = (await client.query('SELECT name FROM gangs WHERE id=$1', [gm.gang_id])).rows[0]?.name || null;
  }
  const huntingYou = !!(await client.query('SELECT 1 FROM searches WHERE hunter=$1 AND target=$2', [t.id, watcherId])).rows[0];
  return {
    target: t.id, name: t.name, level: levelOf(Number(t.respect)), loc: t.loc,
    law: { stage: rapStageOf(t.heat_exposure, t.indicted_at), indicted: !!t.indicted_at, heat: heatBand(t.heat) },
    wealth: wealthBand(Number(t.cash) + Number(t.bank)),
    ops: { businesses: biz, rackets, territory, family },
    huntingYou,
    duelStyle: t.duel_style || null,
    wanted: !!(t.wanted_until && new Date(t.wanted_until) > new Date()),
  };
}

const STREET_TAP_CASH = 20000;
const STREET_TAP_MS = 12 * 3600 * 1000;
const STREET_SWEEP_CASH = 15000;

function parseWireCurrency(raw: unknown): 'cash' | 'omr' {
  if (raw === undefined || raw === null) return 'omr';
  if (raw === 'cash' || raw === 'omr') return raw;
  throw new GameError('bad_currency', 'Choose cash or omr.');
}

function assertWireActor(ch: CharacterRecord, mode: 'offensive' | 'defensive') {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no wires, no calls.");
  if (jailed(ch)) throw new GameError('jailed', 'No running intelligence operations from lockup.');
  if (mode === 'offensive') {
    if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
    if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  }
}

export async function placeTap(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const useCash = parseWireCurrency(opts?.currency) === 'cash';
  assertWireActor(ch, 'offensive');
  if (targetId === ch.id) throw new GameError('self', "You don't need a wire to know your own business.");
  await assertKnownExcludingOwnBounty(client, ch, targetId, h.owned?.gangId);
  const t = (await client.query(
    'SELECT id, account_id, loc, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 AND alive',
    [targetId],
  )).rows[0];
  if (!t) throw new GameError('gone', 'No such mark on the street.');
  if (witproActive(t)) {
    throw new GameError('witpro', 'They are under federal protective custody — the marshals sealed their line.');
  }
  if (useCash) {
    if (safeHoused(ch)) throw new GameError('safe', 'Surface before planting a street bug in person.');
  }
  const ops = await spyOps(client, ch.account_id);            // step four: your spymaster tradecraft
  const capoRow = (await client.query(
    'SELECT capo_recruits, capo_recruits_at FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
  const capo = effectiveCapoRecruits(capoRow.capo_recruits, capoRow.capo_recruits_at);
  const cap = WIRE.TAP_MAX + spyPerksOf(ops).tapBonus + capoPerksOf(capo).tapBonus; // rank + license both widen the board
  const active = (await client.query(
    'SELECT target_character FROM wiretaps WHERE watcher_character=$1 AND expires_at > now()', [ch.id])).rows.map((r: DomainValue) => r.target_character);
  if (!active.includes(targetId) && active.length >= cap)
    throw new GameError('capped', `You're already running ${cap} wires — pull one before you set another.`);
  const rival = (await client.query(
    'SELECT 1 FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2 LIMIT 1',
    [ch.account_id, t.account_id])).rows.length > 0;
  let cost = 0, cashCost = 0;
  const tapMs = useCash ? STREET_TAP_MS : WIRE.TAP_MS;
  if (useCash) {
    const fixerMult = npcTier(h, 'fixer') >= 2 ? 0.8 : 1;
    cashCost = Math.max(1000, Math.floor(STREET_TAP_CASH * fixerMult * (rival ? RIVALS.WIRE_RIVAL_MULT : 1)));
    if (Number(ch.cash) < cashCost)
      throw new GameError('cash', `Planting a local street bug runs ${usd(cashCost)} in pocket cash.`);
    if (t.loc !== ch.loc || jailed(t) || hospitalized(t) || safeHoused(t) || witproActive(t))
      throw new GameError('local_only', 'A cash street bug has to be planted in person — share a district with an active mark, or use $OMR on the Wire.');
    ch.cash = Number(ch.cash) - cashCost;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cashCost]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cashCost, reason: 'intel:wiretap' });
  } else {
    cost = intelCost(WIRE.TAP_OMR, ops);
    if (rival) cost = Math.max(1, Math.floor(cost * RIVALS.WIRE_RIVAL_MULT));
    await spendOmr(client, h, cost, 'intel:wiretap');
  }
  const nowMs = Date.now();
  const curTap = (await client.query(
    'SELECT expires_at FROM wiretaps WHERE watcher_character=$1 AND target_character=$2',
    [ch.id, targetId],
  )).rows[0] as { expires_at?: Date | string | null } | undefined;
  const baseMs = curTap?.expires_at && new Date(curTap.expires_at).getTime() > nowMs
    ? new Date(curTap.expires_at).getTime()
    : nowMs;
  const exp = new Date(baseMs + tapMs);
  const upd = await client.query('UPDATE wiretaps SET expires_at=$3, created_at=now(), alerted_hunt=false, alerted_wanted=false, alerted_indicted=false WHERE watcher_character=$1 AND target_character=$2', [ch.id, targetId, exp]);
  if (!upd.rowCount) await client.query('INSERT INTO wiretaps (watcher_character, target_character, expires_at) VALUES ($1,$2,$3)', [ch.id, targetId, exp]);
  await bumpIntelOps(client, ch.account_id);
  const observation = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  const scrambled = Boolean(observation && disinfoActive(observation));
  await recordPlayerIntel(client, ch.account_id, observation, {
    source: 'wiretap',
    sourceName: ch.name,
    ...(scrambled ? { location: false } : {}),
  });
  await recordContact(client, ch.account_id, t.account_id, 'intel');
  await h.track(client, ch.account_id, 'wiretap', { target: targetId });
  return { ok: true, target: targetId, spent: cost, ...(useCash ? { cashSpent: cashCost } : {}),
    rivalDiscount: rival, expiresSeconds: Math.ceil((exp.getTime() - nowMs) / 1000) };
}

export async function sweepBugs(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const useCash = parseWireCurrency(opts?.currency) === 'cash';
  assertWireActor(ch, 'defensive');
  const bugs = Number((await client.query(
    `SELECT COUNT(*) n FROM wiretaps w JOIN characters c ON c.id = w.watcher_character AND c.alive
       WHERE w.target_character=$1 AND w.expires_at > now()`, [ch.id])).rows[0].n);
  if (bugs === 0) return { ok: true, bugsFound: 0, clean: true, spent: 0, ...(useCash ? { cashSpent: 0 } : {}) }; // nothing to sweep — no charge (the peek precedent)
  if (useCash) {
    if (jailed(ch)) throw new GameError('jailed', 'No hiring a line technician from lockup.');
    const cashCost = Math.floor(STREET_SWEEP_CASH * (npcTier(h, 'fixer') >= 2 ? 0.8 : 1));
    if (Number(ch.cash) < cashCost)
      throw new GameError('cash', `Hiring a street technician to sweep your lines runs ${usd(cashCost)}.`);
    ch.cash = Number(ch.cash) - cashCost;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cashCost]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cashCost, reason: 'intel:sweep' });
    await client.query('DELETE FROM wiretaps WHERE target_character=$1', [ch.id]);
    await bumpIntelOps(client, ch.account_id);
    await h.track(client, ch.account_id, 'wire_sweep', { bugs });
    return { ok: true, spent: 0, cashSpent: cashCost, bugsFound: bugs };
  }
  await spendOmr(client, h, WIRE.SWEEP_OMR, 'intel:sweep');
  await client.query('DELETE FROM wiretaps WHERE target_character=$1', [ch.id]);
  await bumpIntelOps(client, ch.account_id);
  await h.track(client, ch.account_id, 'wire_sweep', { bugs });
  return { ok: true, spent: WIRE.SWEEP_OMR, bugsFound: bugs };
}

export async function plantDisinfo(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'defensive');
  await spendOmr(client, h, WIRE.DISINFO_OMR, 'intel:disinfo');
  const until = new Date(Date.now() + WIRE.DISINFO_MS);
  await client.query('UPDATE characters SET disinfo_until=$2 WHERE id=$1', [ch.id, until]);
  ch.disinfo_until = until;
  await bumpIntelOps(client, ch.account_id);
  await h.track(client, ch.account_id, 'wire_disinfo', {});
  return { ok: true, spent: WIRE.DISINFO_OMR, disinfoSeconds: Math.ceil(WIRE.DISINFO_MS / 1000) };
}

export async function recruitInformant(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'offensive');
  if (targetId === ch.id) throw new GameError('self', "You don't need an informant on yourself.");
  await assertKnownExcludingOwnBounty(client, ch, targetId, h.owned?.gangId);
  const t = (await client.query('SELECT id, witpro_until FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  if (!t) throw new GameError('gone', 'No such mark on the street.');
  if (witproActive(t)) {
    throw new GameError('witpro', 'They are under federal protective custody — nobody on the street can reach them.');
  }
  const active = (await client.query(
    'SELECT target_character FROM wire_informants WHERE watcher_character=$1 AND paid_until > now()', [ch.id])).rows.map((r: DomainValue) => r.target_character);
  if (!active.includes(targetId) && active.length >= WIRE.INFORMANT_MAX)
    throw new GameError('capped', `You keep ${WIRE.INFORMANT_MAX} informants on retainer — let one lapse first.`);
  const infCost = intelCost(WIRE.INFORMANT_OMR, await spyOps(client, ch.account_id)); // step four: rank discount
  await spendOmr(client, h, infCost, 'intel:informant');
  const cur = (await client.query('SELECT paid_until FROM wire_informants WHERE watcher_character=$1 AND target_character=$2', [ch.id, targetId])).rows[0];
  const base = cur && new Date(cur.paid_until) > new Date() ? new Date(cur.paid_until).getTime() : Date.now();
  const until: DomainValue = new Date(base + WIRE.INFORMANT_MS);
  const upd = await client.query('UPDATE wire_informants SET paid_until=$3 WHERE watcher_character=$1 AND target_character=$2', [ch.id, targetId, until]);
  if (!upd.rowCount) await client.query('INSERT INTO wire_informants (watcher_character, target_character, paid_until) VALUES ($1,$2,$3)', [ch.id, targetId, until]);
  await bumpIntelOps(client, ch.account_id);
  const observation = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  await recordPlayerIntel(client, ch.account_id, observation, { source: 'informant', sourceName: ch.name });
  await h.track(client, ch.account_id, 'wire_informant', { target: targetId });
  return { ok: true, target: targetId, spent: infCost, paidSeconds: Math.ceil((until - Date.now()) / 1000) };
}

async function informantIntel(client: Queryable, watcherId: DomainValue, t: DomainValue) {
  const i = await tapIntel(client, watcherId, t);   // the unscrambled truth (the caller never applies scrambleTap to this)
  const huntingAnyone = Number((await client.query('SELECT COUNT(*) n FROM searches WHERE hunter=$1', [t.id])).rows[0].n);
  return { ...i, huntingAnyone, source: 'informant' };
}

export async function traceBugs(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'defensive');
  const watchers = (await client.query(
    `SELECT c.id, c.name, c.account_id, c.is_npc, w.expires_at FROM wiretaps w JOIN characters c ON c.id = w.watcher_character AND c.alive
       WHERE w.target_character=$1 AND w.expires_at > now() ORDER BY w.created_at`, [ch.id])).rows;
  if (!watchers.length) return { ok: true, bugsFound: 0, clean: true, spent: 0, watchers: [] }; // nothing to trace — no charge (the sweep/peek precedent)
  await spendOmr(client, h, WIRE.TRACE_OMR, 'intel:trace');
  await bumpIntelOps(client, ch.account_id);
  await h.track(client, ch.account_id, 'wire_trace', { bugs: watchers.length });
  for (const watcher of watchers)
    await recordPlayerIntel(client, ch.account_id, watcher, { source: 'trace', sourceName: ch.name, location: false });
  return { ok: true, spent: WIRE.TRACE_OMR, bugsFound: watchers.length,
    watchers: watchers.map((w: DomainValue) => ({ id: w.id, name: w.name, expiresSeconds: Math.max(0, Math.ceil((new Date(w.expires_at).getTime() - Date.now()) / 1000)) })) };
}

export async function pullDossier(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'offensive');
  if (targetId === ch.id) throw new GameError('self', "You don't compile a dossier on yourself.");
  await assertKnownExcludingOwnBounty(client, ch, targetId, h.owned?.gangId);
  const t = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  if (!t) throw new GameError('gone', 'No such mark on the street.');
  if (witproActive(t)) throw new GameError('witpro', 'They are under federal protective custody — the marshals sealed their file.');
  const dosCost = intelCost(WIRE.DOSSIER_OMR, await spyOps(client, ch.account_id)); // step four: rank discount
  await spendOmr(client, h, dosCost, 'intel:dossier');
  await bumpIntelOps(client, ch.account_id);
  await recordContact(client, ch.account_id, t.account_id, 'intel'); // the dossier carries their number too
  const kills = Number((await client.query('SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1', [t.account_id])).rows[0].n);
  const deaths = Number((await client.query('SELECT COUNT(*) n FROM kill_log WHERE victim_account=$1', [t.account_id])).rows[0].n);
  const rat = !!(await client.query('SELECT rat FROM account_persistent WHERE account_id=$1', [t.account_id])).rows[0]?.rat;
  const gm = (await client.query(
    'SELECT g.name, m.role FROM gang_members m JOIN gangs g ON g.id = m.gang_id WHERE m.character_id=$1', [t.id])).rows[0];
  const watching = (await client.query(
    `SELECT c.name FROM wiretaps w JOIN characters c ON c.id = w.target_character AND c.alive
       WHERE w.watcher_character=$1 AND w.expires_at > now()`, [t.id])).rows.map((r: DomainValue) => r.name);
  await h.track(client, ch.account_id, 'wire_dossier', { target: targetId });
  const scrambled = disinfoActive(t);
  await recordPlayerIntel(client, ch.account_id, t, { source: 'dossier', sourceName: ch.name, ...(scrambled ? { location: false } : {}) });
  let dossierLoc = t.loc;
  let dossierLaw = { stage: rapStageOf(t.heat_exposure, t.indicted_at), indicted: !!t.indicted_at, heat: heatBand(t.heat) };
  let dossierWealth = wealthBand(Number(t.cash) + Number(t.bank));
  let dossierStyle = t.duel_style || null;
  let dossierIndicted = !!t.indicted_at;
  if (scrambled) {
    const s = hash01('disinfo:' + t.id + ':' + dayOf());
    const altDistricts = DISTRICTS.map((d: { id: string }) => d.id).filter((id: string) => id !== t.loc);
    if (altDistricts.length) dossierLoc = altDistricts[Math.floor(s * 100) % altDistricts.length];
    const altStyles = DUEL_STYLES_FAKE.filter((st) => st !== t.duel_style);
    if (t.duel_style && altStyles.length) dossierStyle = altStyles[Math.floor(s * 900) % altStyles.length];
    dossierLaw = { stage: LAW_STAGES[Math.floor(s * 300) % 3], indicted: false, heat: HEAT_BANDS[Math.floor(s * 400) % 4] };
    dossierWealth = WEALTH_BANDS[Math.floor(s * 500) % 5];
    dossierIndicted = false;
  }
  return { ok: true, spent: dosCost,
    dossier: {
      name: t.name, level: levelOf(Number(t.respect)), loc: dossierLoc,
      law: dossierLaw,
      wealth: dossierWealth, // banded, never exact (the audit rule)
      record: { kills, deaths },
      flags: { wanted: !!(t.wanted_until && new Date(t.wanted_until) > new Date()), welsher: !!t.welsher, rat, indicted: dossierIndicted },
      family: gm ? { name: gm.name, role: gm.role } : null,
      duelStyle: dossierStyle,
      watching, // who this mark has wires on — counter-intel
    } };
}

export async function subscribeWire(ch: CharacterRecord, tier: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'defensive');
  let t: DomainValue;
  if (tier == null) {
    t = wireSubTier(1);
  } else {
    const tierNum = (typeof tier === 'number' || (typeof tier === 'string' && tier.trim() !== '')) ? Number(tier) : NaN;
    t = Number.isSafeInteger(tierNum)
      ? WIRE.SUB_TIERS.find((spec: DomainValue) => spec.tier === tierNum)
      : null;
    if (!t) throw new GameError('bad_tier', 'No such Wire subscription tier.');
  }
  const nowMs = Date.now();
  const active = wireActive(ch);
  const curTier = active ? wireTierOf(ch) : 0;
  if (active && curTier > t.tier) {
    throw new GameError('downgrade', 'You already hold a higher-tier Street Wire subscription — let it expire before stepping down.');
  }
  await spendOmr(client, h, t.omr, 'intel:wire');
  if (active && curTier > 0 && curTier < t.tier) {
    const curSpec = wireSubTier(curTier);
    const remMs = Math.max(0, new Date(ch.wire_until).getTime() - nowMs);
    const convertedMs = Math.floor(remMs * (Number(curSpec.omr || 0) / Math.max(1, Number(t.omr || 1))));
    ch.wire_until = new Date(nowMs + convertedMs + t.ms);
  } else {
    const base = active ? new Date(ch.wire_until).getTime() : nowMs;
    ch.wire_until = new Date(base + t.ms);
  }
  await client.query('UPDATE characters SET wire_tier=$2 WHERE id=$1', [ch.id, t.tier]);
  ch.wire_tier = t.tier;
  await bumpIntelOps(client, ch.account_id);
  await h.track(client, ch.account_id, 'wire_sub', { tier: t.tier });
  await queuePaymentReceipt(client, ch.account_id, { kind: 'wire', amount: t.omr, durationSeconds: t.ms / 1000 });
  return { ok: true, spent: t.omr, tier: t.tier, tierName: t.name, watchSlots: t.watchSlots,
    wireSeconds: Math.ceil((new Date(ch.wire_until).getTime() - Date.now()) / 1000) };
}

export async function enrollWatch(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'offensive');
  if (targetId === ch.id) throw new GameError('self', "You don't stand a watch on your own line.");
  await assertKnownExcludingOwnBounty(client, ch, targetId, h.owned?.gangId);
  const tierN = wireTierOf(ch);
  if (!tierN) throw new GameError('no_sub', 'A standing watch needs an active Street Wire subscription.');
  const slots = wireSubTier(tierN).watchSlots;
  if (slots <= 0) throw new GameError('tier', 'Upgrade the Wire (tier 2+) to run standing watches.');
  const t = (await client.query('SELECT id, witpro_until FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  if (!t) throw new GameError('gone', 'No such mark on the street.');
  if (witproActive(t)) {
    throw new GameError('witpro', 'They are under federal protective custody — no standing watch can hold their line.');
  }
  const already = !!(await client.query('SELECT 1 FROM wire_watches WHERE watcher_character=$1 AND target_character=$2', [ch.id, targetId])).rows[0];
  if (!already) {
    const n = Number((await client.query('SELECT COUNT(*) n FROM wire_watches WHERE watcher_character=$1', [ch.id])).rows[0].n);
    if (n >= slots) throw new GameError('watch_full', `Your Wire runs ${slots} standing watch${slots === 1 ? '' : 'es'} — drop one first.`);
  }
  const tap = await placeTap(ch, targetId, client, h);   // place/refresh the tap now (the normal intel:wiretap sink)
  if (!already) await client.query('INSERT INTO wire_watches (watcher_character, target_character) VALUES ($1,$2)', [ch.id, targetId]);
  await h.track(client, ch.account_id, 'wire_watch', { target: targetId });
  await queuePaymentReceipt(client, ch.account_id, { kind: 'watch', amount: tap.spent, durationSeconds: WIRE.TAP_MS / 1000 });
  return { ok: true, target: targetId, standing: true, watchSlots: slots,
    spent: tap.spent, expiresSeconds: tap.expiresSeconds, renews: true };
}

export async function cancelWatch(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertWireActor(ch, 'defensive');
  const r = await client.query('DELETE FROM wire_watches WHERE watcher_character=$1 AND target_character=$2', [ch.id, targetId]);
  if (!r.rowCount) throw new GameError('no_watch', "You've no standing watch on that mark.");
  await h.track(client, ch.account_id, 'wire_watch_cancel', { target: targetId });
  return { ok: true, target: targetId, standing: false };
}

export async function wireBoard(ch: CharacterRecord, client: Queryable, h: DomainValue) {
  const sub = wireActive(ch);
  const taps = (await client.query(
    `SELECT t.*, w.expires_at AS tap_expires FROM wiretaps w
       JOIN characters t ON t.id = w.target_character AND t.alive
      WHERE w.watcher_character=$1 AND w.expires_at > now()
        AND (t.witpro_until IS NULL OR t.witpro_until <= now())
      ORDER BY w.created_at DESC`, [ch.id])).rows;
  const intel: DomainValue[] = [];
  for (const t of taps) {
    let i: DomainValue = await tapIntel(client, ch.id, t);
    if (disinfoActive(t)) i = scrambleTap(i, t);   // step three: a mark running disinfo feeds the bug lies
    i.expiresSeconds = Math.max(0, Math.ceil((new Date(t.tap_expires).getTime() - Date.now()) / 1000));
    intel.push(i);
  }
  const infoRows = (await client.query(
    `SELECT t.*, wi.paid_until FROM wire_informants wi
       JOIN characters t ON t.id = wi.target_character AND t.alive
      WHERE wi.watcher_character=$1 AND wi.paid_until > now()
        AND (t.witpro_until IS NULL OR t.witpro_until <= now())
      ORDER BY wi.created_at DESC`, [ch.id])).rows;
  const informants: DomainValue[] = [];
  for (const t of infoRows) {
    const i: DomainValue = await informantIntel(client, ch.id, t);
    i.paidSeconds = Math.max(0, Math.ceil((new Date(t.paid_until).getTime() - Date.now()) / 1000));
    informants.push(i);
  }
  const bugsOnYou = Number((await client.query(
    `SELECT COUNT(*) n FROM wiretaps w JOIN characters c ON c.id = w.watcher_character AND c.alive
       WHERE w.target_character=$1 AND w.expires_at > now()`, [ch.id])).rows[0].n);
  const apRow = (await client.query(
    'SELECT intel_ops, capo_recruits, capo_recruits_at FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
  const ops = Number(apRow.intel_ops || 0);
  const capoPerk = capoPerksOf(effectiveCapoRecruits(apRow.capo_recruits, apRow.capo_recruits_at));
  const perks = spyPerksOf(ops);
  const disinfo = disinfoActive(ch);
  const tierN = wireTierOf(ch);
  const tierCfg = tierN ? wireSubTier(tierN) : null;
  const liveTapSet = new Set(intel.map((i: DomainValue) => i.target));
  const watchRows = (await client.query(
    `SELECT c.id, c.name FROM wire_watches wa JOIN characters c ON c.id = wa.target_character AND c.alive
       WHERE wa.watcher_character=$1 ORDER BY wa.created_at`, [ch.id])).rows;
  const watches = watchRows.map((w: DomainValue) => ({ target: w.id, name: w.name, live: liveTapSet.has(w.id) }));
  const board: DomainValue = {
    subscribed: sub, subSeconds: sub ? Math.max(0, Math.ceil((new Date(ch.wire_until).getTime() - Date.now()) / 1000)) : 0,
    subTier: tierN, subTierName: tierCfg ? tierCfg.name : null,
    subTiers: WIRE.SUB_TIERS.map((t: DomainValue) => ({ tier: t.tier, name: t.name, omr: t.omr, days: t.ms / 86400000, watchSlots: t.watchSlots, warRoom: t.warRoom })),
    tapHours: WIRE.TAP_MS / 3600000,
    watchSlots: tierCfg ? tierCfg.watchSlots : 0, watches,
    costs: { tap: intelCost(WIRE.TAP_OMR, ops), sweep: WIRE.SWEEP_OMR, sub: WIRE.SUB_OMR, trace: WIRE.TRACE_OMR, dossier: intelCost(WIRE.DOSSIER_OMR, ops), disinfo: WIRE.DISINFO_OMR, informant: intelCost(WIRE.INFORMANT_OMR, ops) },
    cashCosts: {
      tap: Math.floor(STREET_TAP_CASH * (npcTier(h, 'fixer') >= 2 ? 0.8 : 1)),
      sweep: Math.floor(STREET_SWEEP_CASH * (npcTier(h, 'fixer') >= 2 ? 0.8 : 1)),
      tapHours: STREET_TAP_MS / 3600000,
    },
    tapMax: WIRE.TAP_MAX + perks.tapBonus + capoPerk.tapBonus, informantMax: WIRE.INFORMANT_MAX,
    spymaster: { ops, rank: spyRankOf(ops).name, tapBonus: perks.tapBonus, discountBps: perks.discountBps },
    watchdog: sub && intel.length > 0,
    taps: intel, informants, bugsOnYou,
    disinfo: { active: disinfo, seconds: disinfo ? Math.max(0, Math.ceil((new Date(ch.disinfo_until).getTime() - Date.now()) / 1000)) : 0 },
  };
  if (sub) {
    const huntersCount = Number((await client.query(
      'SELECT COUNT(*) n FROM searches s JOIN characters c ON c.id = s.hunter AND c.alive WHERE s.target=$1', [ch.id])).rows[0].n);
    const contracts = (await client.query(
      'SELECT kind, amount FROM bounties WHERE target_character=$1 AND (expires_at IS NULL OR expires_at > now())', [ch.id])).rows
      .map((b: DomainValue) => ({ kind: b.kind, pot: Math.floor(Number(b.amount)) }));
    board.premium = {
      forecast: cityForecast(),
      threats: { huntersCount, contracts },
      warRoom: (tierCfg && tierCfg.warRoom && h.owned.gang)
        ? { name: h.owned.gang.name, held: h.owned.held || [],
            war: h.owned.gang.war_with ? { with: h.owned.gang.war_with, us: h.owned.gang.war_score_us, them: h.owned.gang.war_score_them } : null }
        : null,
    };
  }
  return board;
}

export async function wireLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.intel_ops, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.intel_ops > 0 AND NOT c.is_npc AND NOT COALESCE(a.agent_flag,false) AND NOT COALESCE(a.npc_flag,false) ORDER BY a.intel_ops DESC LIMIT 15`)).rows;
  return { spies: rows.map((r: DomainValue) => ({ name: r.name, ops: Number(r.intel_ops), rank: spyRankOf(r.intel_ops).name })) };
}

export async function sweepWire(pool: DbPool) {
  const r = await pool.query('DELETE FROM wiretaps WHERE expires_at <= now()');
  const i = await pool.query('DELETE FROM wire_informants WHERE paid_until <= now()');
  return { swept: (r.rowCount || 0) + (i.rowCount || 0) };
}

export async function sweepStandingWatches(pool: DbPool, renewWithinMs = 30 * 60 * 1000) {
  const watchers = (await pool.query(
    `SELECT DISTINCT wc.id, wc.account_id, wc.wire_tier
       FROM wire_watches wa
       JOIN characters wc ON wc.id = wa.watcher_character AND wc.alive AND wc.wire_until > now()`)).rows;
  let renewed = 0, paused = 0;
  for (const w of watchers) {
    const cfg = wireSubTier(w.wire_tier || 1);
    if (cfg.watchSlots <= 0) continue;                     // tier 1 (or a bad tier) runs no standing watches
    const rows = (await pool.query(
      `SELECT wa.target_character AS target, t.name
         FROM wire_watches wa JOIN characters t ON t.id = wa.target_character AND t.alive
        WHERE wa.watcher_character=$1 ORDER BY wa.created_at LIMIT $2`, [w.id, cfg.watchSlots])).rows;
    if (!rows.length) continue;
    for (const r of rows) {
      const pre = (await pool.query('SELECT expires_at FROM wiretaps WHERE watcher_character=$1 AND target_character=$2', [w.id, r.target])).rows[0];
      if (pre && new Date(pre.expires_at).getTime() - Date.now() > renewWithinMs) continue;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const acct = (await client.query('SELECT omr, intel_ops, capo_recruits, capo_recruits_at FROM account_persistent WHERE account_id=$1 FOR UPDATE', [w.account_id])).rows[0];
        const watch = (await client.query(
          `SELECT wa.watcher_character, wc.jail_until, wc.hole_until, wc.witpro_until,
                  t.witpro_until AS target_witpro_until
             FROM wire_watches wa
             JOIN characters wc ON wc.id = wa.watcher_character AND wc.alive AND wc.wire_until > now()
             JOIN characters t  ON t.id  = wa.target_character  AND t.alive
            WHERE wa.watcher_character=$1 AND wa.target_character=$2
            FOR UPDATE OF wa`,
          [w.id, r.target],
        )).rows[0];
        if (!watch) { await client.query('ROLLBACK'); continue; }
        if (inHole(watch) || witproActive(watch) || witproActive({ witpro_until: watch.target_witpro_until })) {
          await client.query('ROLLBACK');
          paused++;
          continue;
        }
        const ops = Number(acct?.intel_ops || 0);
        const capo = effectiveCapoRecruits(acct?.capo_recruits, acct?.capo_recruits_at);
        const cap = WIRE.TAP_MAX + spyPerksOf(ops).tapBonus + capoPerksOf(capo).tapBonus;
        const activeTargets = (await client.query(
          'SELECT target_character FROM wiretaps WHERE watcher_character=$1 AND expires_at > now()', [w.id],
        )).rows.map((row: DomainValue) => row.target_character);
        if (!activeTargets.includes(r.target) && activeTargets.length >= cap) { await client.query('ROLLBACK'); paused++; continue; }
        const cost = intelCost(WIRE.TAP_OMR, ops);
        const tap = (await client.query('SELECT expires_at FROM wiretaps WHERE watcher_character=$1 AND target_character=$2', [w.id, r.target])).rows[0];
        if (tap && new Date(tap.expires_at).getTime() - Date.now() > renewWithinMs) { await client.query('ROLLBACK'); continue; }
        if (!acct || !exactDecimalGte(acct.omr, cost)) { await client.query('ROLLBACK'); paused++; continue; } // broke → the watch pauses
        await client.query('UPDATE account_persistent SET omr = omr - $2 WHERE account_id=$1', [w.account_id, cost]);
        await ledger(client, { accountId: w.account_id, currency: 'omr', amount: -cost, reason: 'intel:watch' });
        const exp = new Date(Date.now() + WIRE.TAP_MS);
        const upd = await client.query('UPDATE wiretaps SET expires_at=$3, created_at=now(), alerted_hunt=false, alerted_wanted=false, alerted_indicted=false WHERE watcher_character=$1 AND target_character=$2', [w.id, r.target, exp]);
        if (!upd.rowCount) await client.query('INSERT INTO wiretaps (watcher_character, target_character, expires_at) VALUES ($1,$2,$3)', [w.id, r.target, exp]);
        await client.query('UPDATE account_persistent SET intel_ops = intel_ops + 1 WHERE account_id=$1', [w.account_id]);
        await client.query('COMMIT');
        renewed++;
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepStandingWatches', w.id, r.target, e?.message || e); }
      finally { client.release(); }
    }
  }
  return { renewed, paused };
}

export async function sweepWireAlerts(pool: DbPool) {
  const taps = (await pool.query(
    `SELECT w.watcher_character, w.target_character, t.name, t.wanted_until, t.indicted_at, t.disinfo_until
       FROM wiretaps w
       JOIN characters t  ON t.id  = w.target_character  AND t.alive
       JOIN characters wc ON wc.id = w.watcher_character AND wc.alive
      WHERE w.expires_at > now() AND wc.wire_until > now()
        AND (t.witpro_until IS NULL OR t.witpro_until <= now())`)).rows;
  let fired = 0;
  const claim = async (w: DomainValue, col: DomainValue) =>
    (await pool.query(`UPDATE wiretaps SET ${col}=true WHERE watcher_character=$1 AND target_character=$2 AND ${col}=false`,
      [w.watcher_character, w.target_character])).rowCount > 0;
  for (const w of taps) {
    const disinfo = disinfoActive(w);
    const wanted = !!(w.wanted_until && new Date(w.wanted_until) > new Date());
    const indicted = !disinfo && !!w.indicted_at;
    const hunting = !disinfo && !!(await pool.query('SELECT 1 FROM searches WHERE hunter=$1 AND target=$2', [w.target_character, w.watcher_character])).rows[0];
    if (hunting && await claim(w, 'alerted_hunt')) { await notify(pool, w.watcher_character, 'wire_alert', { target: w.target_character, name: w.name, event: 'hunting_you' }).catch(() => {}); fired++; }
    if (wanted && await claim(w, 'alerted_wanted')) { await notify(pool, w.watcher_character, 'wire_alert', { target: w.target_character, name: w.name, event: 'wanted' }).catch(() => {}); fired++; }
    if (indicted && await claim(w, 'alerted_indicted')) { await notify(pool, w.watcher_character, 'wire_alert', { target: w.target_character, name: w.name, event: 'indicted' }).catch(() => {}); fired++; }
  }
  return { fired };
}

// Wave 7 — Active Utility for `mat:wire`: consume 2x `mat:wire` to rig a 6-hour Wire Bypass Rig
// (−15% street crime heat & +1 high-tier signal-lock alarm mistake buffer).
export async function craftWireBypassRig(pool: DbPool, accountId: DomainValue, _idempotencyKey?: DomainValue) {
  const acct = String(accountId || '').trim();
  if (!acct) throw new GameError('bad_request', 'Authenticated account required.');
  const owner: OwnerRef = { scope: 'account', id: acct };
  return withCharacter(pool, acct, async (ch: CharacterRecord, client: PoolClientLike) => {
    if (inHole(ch)) throw new GameError('hole', "You're in the hole — no rigging hardware from solitary.");
    if (jailed(ch)) throw new GameError('jailed', 'Cannot rig a signal bypass from lockup.');
    if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before rigging a bypass.");
    if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before rigging a street bypass.');
    if (witproActive(ch)) throw new GameError('witpro', 'Cannot rig a street bypass under marshal protection.');
    await consumeMaterial(client, owner, 'mat:wire', 2);
    const rigUntil = new Date(Date.now() + 6 * 3600 * 1000);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, wire_rig_until, ancestor_peak_stats)
       VALUES ($1, $2, 0)
       ON CONFLICT (actor_id) DO UPDATE SET wire_rig_until = $2`,
      [String(ch.id), rigUntil],
    );
    return {
      ok: true,
      op: 'wire_rig',
      wireConsumed: 2,
      rigSeconds: 6 * 3600,
      heatDiscountPct: 15,
      lockAlarmBuffer: 1,
      expiresAt: rigUntil.toISOString(),
    };
  });
}
