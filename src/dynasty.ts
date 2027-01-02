import type { AccountPersistentRecord, ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ═══ DYNASTIC MARRIAGES & THE CONSIGLIERE (CK3 — omerta-marriage-soldiers-design.md, Drop A) ═══
import crypto from 'node:crypto';
import { GameError, bus, cleanText, notify } from './game.ts';
import { BLOODLINE, MARRIAGE, DYNASTY_CROWN, dynastyCrownCost, dynastyCrownPerksOf, levelOf, bloodlineDoctrineOf, bloodlineDoctrinesList, usd, gunObjOf, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { bumpHonor, isMadDog } from './honor.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { isCarInOpenGrandPrix, isCarOnActiveConvoy } from './races.ts';
import { recordPlayerIntel } from './playerintel.ts';

function assertDynastyActor(ch: CharacterRecord, label: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${label} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${label}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${label}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${label} under witness protection.`);
}

const pair = (a: DomainValue, b: DomainValue) => [a, b].sort();
const UNMASK_VENDETTA_CASH = 15_000;
const UNMASK_VENDETTA_ENERGY = 10;

export function sealedVendettaIdOf(avengerAccount: DomainValue, targetAccount: DomainValue): string {
  return 'sv_' + crypto.createHash('sha256').update(`${String(avengerAccount)}:${String(targetAccount)}`).digest('hex').slice(0, 16);
}

function catalogDoctrines(): DomainValue[] {
  const raw = (BLOODLINE as DomainValue)?.DOCTRINES;
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return Object.values(raw);
  if (Array.isArray(bloodlineDoctrinesList) && bloodlineDoctrinesList.length) return [...bloodlineDoctrinesList];
  const probeIds = ['butcher', 'kingpin', 'shark', 'driver', 'consigliere', 'shadow', 'iron'];
  const out: DomainValue[] = [];
  for (const id of probeIds) {
    const d: DomainValue = bloodlineDoctrineOf(id);
    if (d && !out.some((x: DomainValue) => x.id === d.id)) out.push(d);
  }
  return out;
}

export function isDoctrineEarned(doc: DomainValue, acct: DomainValue, ancestors: DomainValue[], ch: DomainValue): boolean {
  if (!doc) return false;
  if (Number(acct?.retired_elders || 0) > 0) return true;
  const reqKills = Number(doc.reqKills || 0);
  const reqLevel = Number(doc.reqLevel || 0);
  const reqPrestige = Number(doc.reqPrestige || 0);
  if (reqKills > 0 && ancestors.some((g: DomainValue) => Number(g.kills || 0) >= reqKills)) return true;
  if (reqLevel > 0 && ancestors.some((g: DomainValue) => Number(g.level || 0) >= reqLevel)) return true;
  if (reqLevel > 0 && levelOf(Number(ch?.respect || 0)) >= reqLevel) return true;
  const acctKills = Math.max(Number(acct?.kills || 0), Number(ch?.season_kills || 0));
  if (reqKills > 0 && acctKills >= reqKills) return true;
  if (reqPrestige > 0 && Number(acct?.prestige || 0) >= reqPrestige) return true;
  return false;
}

function mapDoctrineView(d: DomainValue, acct: DomainValue, ancestors: DomainValue[], ch: DomainValue) {
  return {
    id: d.id,
    name: d.name || d.id,
    desc: d.desc || d.blurb || d.summary || null,
    earned: isDoctrineEarned(d, acct, ancestors, ch),
    active: acct?.bloodline_doctrine === d.id,
  };
}

function mapSealedVendettaView(v: DomainValue) {
  return {
    id: sealedVendettaIdOf(v.avenger_account, v.target_account),
    sworn: v.sworn || null,
    kills: Number(v.kills || 1),
    concealed: true,
    unmaskCost: UNMASK_VENDETTA_CASH,
    unmaskEnergy: UNMASK_VENDETTA_ENERGY,
    expiresSeconds: Math.max(0, Math.ceil((new Date(v.expires_at).getTime() - Date.now()) / 1000)),
  };
}

export async function loadDynastyBloodlineMeta(client: PoolClientLike, ch: CharacterRecord, fallbackAcct: DomainValue = null) {
  const dbAcct = (await client.query(
    'SELECT bloodline_doctrine, retired_elders, prestige, kills FROM account_persistent WHERE account_id=$1',
    [ch.account_id],
  )).rows[0] || {};
  const mergedAcct = { ...(fallbackAcct || {}), ...dbAcct };
  const gens = (await client.query(
    'SELECT generation, level, kills, honor FROM bloodline WHERE account_id=$1 ORDER BY generation',
    [ch.account_id],
  )).rows;
  const hlRow = (await client.query(
    'SELECT heirloom_gun, heirloom_car_id, inscription, generations_held, kills_logged, wins_logged FROM dynasty_heirlooms WHERE account_id=$1',
    [ch.account_id],
  )).rows[0] || null;
  const sealedRows = (await client.query(
    `SELECT avenger_account, target_account, sworn, kills, expires_at
       FROM vendettas
      WHERE avenger_account=$1 AND COALESCE(concealed, false) = true AND expires_at > now()
      ORDER BY expires_at ASC`,
    [ch.account_id],
  )).rows;
  return {
    bloodlineDoctrine: mergedAcct.bloodline_doctrine || null,
    availableDoctrines: catalogDoctrines().map((d: DomainValue) => mapDoctrineView(d, mergedAcct, gens, ch)),
    retiredElders: Number(mergedAcct.retired_elders || 0),
    heirloomProvenance: {
      heirloomGun: hlRow?.heirloom_gun || null,
      heirloomCarId: hlRow?.heirloom_car_id || null,
      inscription: hlRow?.inscription || null,
      generationsHeld: Number(hlRow?.generations_held || 0),
      killsLogged: Number(hlRow?.kills_logged || 0),
      winsLogged: Number(hlRow?.wins_logged || 0),
    },
    sealedVendettas: sealedRows.map(mapSealedVendettaView),
  };
}

export async function marriageOf(client: PoolClientLike, accountId: DomainValue) {
  return (await client.query(
    'SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND accepted', [accountId])).rows[0] || null;
}
const lockMarriageRows = async (client: PoolClientLike, a: DomainValue, b: DomainValue) => (await client.query(
  `SELECT * FROM dynasty_marriages
    WHERE account_a IN ($1,$2) OR account_b IN ($1,$2)
    ORDER BY account_a, account_b FOR UPDATE`, [a, b])).rows;
const recentSplit = async (client: PoolClientLike, a: DomainValue, b: DomainValue) => {
  const [x, y] = pair(a, b);
  const r = (await client.query('SELECT at FROM dynasty_divorces WHERE account_a=$1 AND account_b=$2', [x, y])).rows[0];
  return r && Date.now() - new Date(r.at).getTime() < MARRIAGE.SCANDAL_GRACE_MS ? r : null;
};
const writeTombstone = async (client: PoolClientLike, a: DomainValue, b: DomainValue) => {
  const [x, y] = pair(a, b);
  await client.query(
    `INSERT INTO dynasty_divorces (account_a, account_b, at) VALUES ($1,$2,now())
       ON CONFLICT (account_a, account_b) DO UPDATE SET at=now()`, [x, y]);
};

async function accountOfCharacter(client: PoolClientLike, characterId: DomainValue) {
  const r = (await client.query(
    'SELECT id, account_id, name, is_npc FROM characters WHERE id=$1 AND alive', [characterId])).rows[0];
  if (!r) throw new GameError('gone', 'No such soul in the city.');
  if (r.is_npc) throw new GameError('npc', 'NPC residents do not enter dynastic arrangements.');
  return r;
}

export async function proposeMarriage(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertDynastyActor(ch, 'propose marriage');
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No house weds a mad dog. Earn some honor first.');
  const target = await accountOfCharacter(client, targetCharacterId);
  if (target.account_id === ch.account_id) throw new GameError('self', 'You can\'t marry your own house.');
  const targetBleeding = (await client.query(
    "SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1",
    [target.id],
  )).rows[0];
  if (targetBleeding) {
    throw new GameError('bleeding', 'That steward is bleeding out — no proposal can be delivered mid-bleed.');
  }
  const rows = await lockMarriageRows(client, ch.account_id, target.account_id);
  const wedOf = (acct: DomainValue) => rows.find((m: DomainValue) => m.accepted && (m.account_a === acct || m.account_b === acct));
  if (wedOf(ch.account_id)) throw new GameError('married', 'Your house is already wed.');
  if (wedOf(target.account_id)) throw new GameError('taken', 'That house is already wed.');
  const [px, py] = pair(ch.account_id, target.account_id);
  const existing = rows.find((m: DomainValue) => m.account_a === px && m.account_b === py);
  if (existing) throw new GameError('pending', existing.proposed_by === ch.account_id
    ? 'Your proposal is already on their table.' : 'THEIR proposal is on YOUR table — accept it.');
  if (await recentSplit(client, ch.account_id, target.account_id))
    throw new GameError('cooling', 'The ink on that annulment is still wet — the houses need time.');
  if (Number(ch.cash) < MARRIAGE.PROPOSE_COST)
    throw new GameError('cash', `The envoy, the flowers, the sit-down — ${usd(MARRIAGE.PROPOSE_COST)}.`);
  const [a, b] = pair(ch.account_id, target.account_id);
  const ins = await client.query(
    'INSERT INTO dynasty_marriages (account_a, account_b, proposed_by) VALUES ($1,$2,$3) ON CONFLICT (account_a, account_b) DO NOTHING RETURNING account_a',
    [a, b, ch.account_id],
  );
  if (!ins.rowCount) throw new GameError('pending', 'A proposal between these houses is already on the table.');
  ch.cash = Number(ch.cash) - MARRIAGE.PROPOSE_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -MARRIAGE.PROPOSE_COST, reason: 'dynasty:ceremony' });
  await notify(client, target.id, 'marriage_proposed', { from: ch.name });
  return { ok: true, to: target.name, cost: MARRIAGE.PROPOSE_COST, dynasty: 'proposed' };
}

export async function acceptMarriage(
  ch: CharacterRecord,
  fromAccountId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  proposerCh: CharacterRecord | null = null,
) {
  assertDynastyActor(ch, 'accept a marriage proposal');
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No house weds a mad dog — accepting doesn\'t dodge that.');
  const rows = await lockMarriageRows(client, ch.account_id, fromAccountId);
  const [a, b] = pair(ch.account_id, fromAccountId);
  const offer = rows.find((m: DomainValue) => m.account_a === a && m.account_b === b);
  if (!offer || offer.accepted) throw new GameError('no_offer', 'No proposal on the table.');
  if (offer.proposed_by === ch.account_id) throw new GameError('own', 'That\'s YOUR proposal — they accept it.');
  const wedOf = (acct: DomainValue) => rows.find((m: DomainValue) => m.accepted && (m.account_a === acct || m.account_b === acct));
  if (wedOf(ch.account_id)) throw new GameError('married', 'Your house is already wed.');
  if (wedOf(fromAccountId)) throw new GameError('taken', 'That house wed another while you waited.');
  if (await recentSplit(client, ch.account_id, fromAccountId))
    throw new GameError('cooling', 'The ink on that annulment is still wet — the houses need time.');
  const spouse = (proposerCh && proposerCh.account_id === fromAccountId)
    ? proposerCh
    : ((await client.query(
      'SELECT id, account_id, name, honor, alive FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [fromAccountId],
    )).rows[0] || null);
  if (!spouse || !spouse.alive) {
    throw new GameError('gone', 'That house has no living steward to seal the marriage.');
  }
  const proposerBleeding = (await client.query(
    "SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1",
    [spouse.id],
  )).rows[0];
  if (proposerBleeding) {
    throw new GameError('bleeding', 'That steward is bleeding out — no wedding can be sealed mid-bleed.');
  }
  const actorBleeding = (await client.query(
    "SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1",
    [ch.id],
  )).rows[0];
  if (actorBleeding) {
    throw new GameError('bleeding', "You're bleeding out — wait for a rescue or the end.");
  }
  if (isMadDog(spouse as CharacterRecord)) {
    throw new GameError('mad_dog', 'That house has fallen into mad-dog infamy — no wedding can proceed.');
  }
  if (Number(ch.cash) < MARRIAGE.ACCEPT_COST)
    throw new GameError('cash', `Your half of the ceremony is ${usd(MARRIAGE.ACCEPT_COST)}.`);
  ch.cash = Number(ch.cash) - MARRIAGE.ACCEPT_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -MARRIAGE.ACCEPT_COST, reason: 'dynasty:ceremony' });
  const upd = await client.query(
    'UPDATE dynasty_marriages SET accepted=true WHERE account_a=$1 AND account_b=$2 AND NOT accepted', [a, b]);
  if (!upd.rowCount) throw new GameError('no_offer', 'The proposal was pulled while you reached for the pen.');
  await client.query(
    `DELETE FROM dynasty_marriages
      WHERE NOT accepted
        AND (account_a IN ($1,$2) OR account_b IN ($1,$2))`,
    [ch.account_id, fromAccountId],
  );
  await client.query(
    'DELETE FROM vendettas WHERE (avenger_account=$1 AND target_account=$2) OR (avenger_account=$2 AND target_account=$1)',
    [ch.account_id, fromAccountId]);
  const escRows = (await client.query(
    `SELECT from_account, tribute_cash FROM feud_tribute_escrow
      WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)
      ORDER BY from_account, target_account FOR UPDATE`,
    [ch.account_id, fromAccountId],
  )).rows;
  for (const row of escRows) {
    const amt = Number(row.tribute_cash || 0);
    if (amt <= 0) continue;
    if (row.from_account === ch.account_id) {
      ch.cash = Number(ch.cash) + amt;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: amt, reason: 'feud:refund' });
    } else if (proposerCh && proposerCh.id === spouse.id) {
      proposerCh.cash = Number(proposerCh.cash) + amt;
      await h.ledger(client, { characterId: proposerCh.id, currency: 'cash', amount: amt, reason: 'feud:refund' });
    } else {
      const refunded = await client.query(
        'UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id',
        [spouse.id, amt],
      );
      if (refunded.rowCount) {
        await h.ledger(client, { characterId: spouse.id, currency: 'cash', amount: amt, reason: 'feud:refund' });
      } else {
        await h.ledger(client, { currency: 'cash', amount: -amt, reason: 'feud:forfeit' });
      }
    }
  }
  await client.query(
    'DELETE FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
    [ch.account_id, fromAccountId],
  );
  await client.query(
    'DELETE FROM feud_peace_offers WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
    [ch.account_id, fromAccountId]);
  await client.query(
    'DELETE FROM searches WHERE (hunter=$1 AND target=$2) OR (hunter=$2 AND target=$1)',
    [ch.id, spouse.id],
  );
  await notify(client, spouse.id, 'marriage_sealed', { with: ch.name });
  bus.emit('streets', { type: 'wedding', a: ch.name, b: spouse.name });
  return { ok: true, with: spouse.name, cost: MARRIAGE.ACCEPT_COST, dynasty: 'wed' };
}

export async function divorceMarriage(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  targetAccountId: string | null = null,
) {
  assertDynastyActor(ch, 'end a dynastic tie');
  const rows = (await client.query(
    `SELECT * FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1
      ORDER BY account_a, account_b FOR UPDATE`, [ch.account_id])).rows;
  const accepted = rows.find((r: DomainValue) => r.accepted);
  let m = accepted;
  if (!m) {
    if (!rows.length) throw new GameError('single', 'Your house has no ties to cut.');
    const target = typeof targetAccountId === 'string' && targetAccountId.trim() ? targetAccountId.trim() : null;
    if (target) {
      m = rows.find((r: DomainValue) => r.account_a === target || r.account_b === target);
      if (!m) throw new GameError('no_offer', 'No pending proposal with that house.');
    } else if (rows.length > 1) {
      throw new GameError('ambiguous', 'Multiple pending proposals exist — specify targetAccountId to withdraw one.');
    } else {
      m = rows[0];
    }
  }
  await client.query('DELETE FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [m.account_a, m.account_b]);
  const other = m.account_a === ch.account_id ? m.account_b : m.account_a;
  if (m.accepted) {
    const hit = await bumpHonor(client, ch, MARRIAGE.DIVORCE);
    await writeTombstone(client, ch.account_id, other);
    const ex = (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive', [other])).rows[0];
    if (ex) await notify(client, ex.id, 'marriage_ended', { by: ch.name });
    bus.emit('streets', { type: 'divorce', by: ch.name });
    return { ok: true, divorced: true, honor: hit.applied, honorNow: hit.honor };
  }
  const counterpart = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [other])).rows[0];
  if (counterpart) await notify(client, counterpart.id, 'marriage_withdrawn', { by: ch.name });
  return { ok: true, withdrawn: true, targetAccountId: other, dynasty: 'withdrawn' };
}

export async function checkScandal(client: PoolClientLike, killerCh: DomainValue, victim: CharacterRecord) {
  if (!killerCh || killerCh.account_id === victim.account_id) return null;
  const [a, b] = pair(killerCh.account_id, victim.account_id);
  const m = (await client.query(
    'SELECT accepted FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [a, b])).rows[0];
  const graced = !m?.accepted && await recentSplit(client, killerCh.account_id, victim.account_id);
  if (!m?.accepted && !graced) return null;
  if (m?.accepted) {
    await client.query('DELETE FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [a, b]);
    await writeTombstone(client, killerCh.account_id, victim.account_id); // recently-tied houses stay marked
  }
  await bumpHonor(client, killerCh, MARRIAGE.SCANDAL);
  bus.emit('streets', { type: 'scandal', killer: killerCh.name, victim: victim.name });
  return { scandal: true, honor: MARRIAGE.SCANDAL, graced: !!graced };
}

// ── THE CONSIGLIERE — each dynasty names ONE adviser (pure status both ways) ──
export async function nameConsigliere(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertDynastyActor(ch, 'name a consigliere');
  const target = await accountOfCharacter(client, targetCharacterId);
  if (target.account_id === ch.account_id) throw new GameError('self', 'You can\'t counsel yourself.');
  const existing = (await client.query(
    'SELECT * FROM consiglieri WHERE dynasty_account=$1', [ch.account_id])).rows[0];
  if (existing) throw new GameError(existing.accepted ? 'has_consigliere' : 'pending',
    existing.accepted ? 'Your house already keeps an adviser — dismiss them first.' : 'Your offer is already out.');
  if (Number(ch.cash) < MARRIAGE.CONSIGLIERE_COST)
    throw new GameError('cash', `The envoy costs ${usd(MARRIAGE.CONSIGLIERE_COST)}.`);
  ch.cash = Number(ch.cash) - MARRIAGE.CONSIGLIERE_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -MARRIAGE.CONSIGLIERE_COST, reason: 'dynasty:consigliere' });
  await client.query('INSERT INTO consiglieri (dynasty_account, adviser_account) VALUES ($1,$2)',
    [ch.account_id, target.account_id]);
  await notify(client, target.id, 'consigliere_offer', { from: ch.name });
  return { ok: true, consigliere: true, to: target.name, cost: MARRIAGE.CONSIGLIERE_COST };
}

export async function acceptConsigliere(ch: CharacterRecord, dynastyAccountId: DomainValue, client: PoolClientLike, _h: ActionContext) {
  assertDynastyActor(ch, 'accept a consigliere chair');
  const offer = (await client.query(
    'SELECT 1 FROM consiglieri WHERE dynasty_account=$1 AND adviser_account=$2 AND NOT accepted FOR UPDATE',
    [dynastyAccountId, ch.account_id],
  )).rows[0];
  if (!offer) throw new GameError('no_offer', 'No house asked for your counsel.');
  const head = (await client.query(
    'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [dynastyAccountId])).rows[0];
  if (!head) throw new GameError('gone', 'That house has no living steward left to advise.');
  await client.query(
    'UPDATE consiglieri SET accepted=true WHERE dynasty_account=$1 AND adviser_account=$2 AND NOT accepted',
    [dynastyAccountId, ch.account_id]);
  await notify(client, head.id, 'consigliere_sworn', { adviser: ch.name });
  return { ok: true, advising: head.name, dynasty: 'consigliere_sworn' };
}

export async function endConsigliere(ch: CharacterRecord, client: PoolClientLike, role: DomainValue = null) {
  assertDynastyActor(ch, 'change consigliere arrangements');
  const normRole = role == null || role === '' ? null : String(role).trim().toLowerCase();
  if (normRole !== null && normRole !== 'house' && normRole !== 'adviser') {
    throw new GameError('bad_role', "Role must be 'house' or 'adviser' (or omitted).");
  }
  if (normRole !== 'adviser') {
    const own = await client.query('DELETE FROM consiglieri WHERE dynasty_account=$1', [ch.account_id]);
    if (own.rowCount) return { ok: true, consigliere: 'dismissed' };
    if (normRole === 'house') throw new GameError('nothing', 'Your house keeps no adviser.');
  }
  const posts = await client.query('DELETE FROM consiglieri WHERE adviser_account=$1', [ch.account_id]);
  if (!posts.rowCount) throw new GameError('nothing', 'No arrangement to end.');
  return { ok: true, consigliere: 'resigned', resigned: posts.rowCount };
}

export async function dynastyBoard(ch: CharacterRecord, client: PoolClientLike, { limit }: DomainValue = {}) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) throw new TypeError('Invalid dynasty board limit');
  const bounded = limit !== undefined;
  let houses: DomainValue = null;
  const stewardOf = async (accountId: DomainValue) => (await client.query(
    'SELECT name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0]?.name || null;
  const dynastyOf = async (accountId: DomainValue) => (await client.query(
    'SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.dynasty_name || null;
  const houseView = async (accountId: DomainValue) => houses ? houses.get(accountId) : ({
    accountId, dynasty: await dynastyOf(accountId), steward: await stewardOf(accountId) });
  const rows = bounded ? [
    ...(await client.query(`SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND accepted
      ORDER BY created_at,account_a,account_b LIMIT 1`, [ch.account_id])).rows,
    ...(await client.query(`SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND NOT accepted
      ORDER BY created_at DESC,account_a,account_b LIMIT $2`, [ch.account_id, limit + 1])).rows,
  ] : (await client.query(
    'SELECT * FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1', [ch.account_id])).rows;
  const marriage = rows.find((m: DomainValue) => m.accepted) || null;
  let pending = rows.filter((m: DomainValue) => !m.accepted);
  const cons = (await client.query('SELECT * FROM consiglieri WHERE dynasty_account=$1', [ch.account_id])).rows[0] || null;
  let advising = (await client.query(
    'SELECT * FROM consiglieri WHERE adviser_account=$1 AND accepted'
      + (bounded ? ' ORDER BY created_at DESC,dynasty_account LIMIT $2' : ''), bounded ? [ch.account_id, limit + 1] : [ch.account_id])).rows;
  let consOffers = (await client.query(
    'SELECT * FROM consiglieri WHERE adviser_account=$1 AND NOT accepted'
      + (bounded ? ' ORDER BY created_at DESC,dynasty_account LIMIT $2' : ''), bounded ? [ch.account_id, limit + 1] : [ch.account_id])).rows;
  const otherOf = (m: DomainValue) => (m.account_a === ch.account_id ? m.account_b : m.account_a);
  const truncated = bounded ? { proposals: pending.length > limit, advising: advising.length > limit, consigliereOffers: consOffers.length > limit } : null;
  if (bounded) {
    pending = pending.slice(0, limit); advising = advising.slice(0, limit); consOffers = consOffers.slice(0, limit);
    const ids = [...new Set([...(marriage ? [otherOf(marriage)] : []), ...pending.map(otherOf),
      ...(cons ? [cons.adviser_account] : []), ...advising.map((row: DomainValue) => row.dynasty_account), ...consOffers.map((row: DomainValue) => row.dynasty_account)])];
    houses = new Map(ids.map((id: DomainValue) => [id, { accountId: id, dynasty: null, steward: null }]));
    if (ids.length) {
      const parameters = ids.map((_: DomainValue, index: DomainValue) => `$${index + 1}`).join(',');
      for (const row of (await client.query(`SELECT account_id,dynasty_name FROM account_persistent
        WHERE account_id IN (${parameters})`, ids)).rows) houses.get(row.account_id).dynasty = row.dynasty_name || null;
      for (const row of (await client.query(`SELECT account_id,name FROM characters WHERE alive AND account_id IN (${parameters})
        ORDER BY created_at DESC,id LIMIT $${ids.length + 1}`, [...ids, ids.length])).rows) {
        const house = houses.get(row.account_id); if (house.steward === null) house.steward = row.name;
      }
    }
  }
  const each = async (rows: DomainValue, fn: DomainValue) => { const out: DomainValue[] = []; for (const r of rows) out.push(await fn(r)); return out; };
  const meta = bounded ? null : await loadDynastyBloodlineMeta(client, ch);
  return {
    marriage: marriage ? { ...(await houseView(otherOf(marriage))), since: marriage.created_at } : null,
    proposals: await each(pending, async (m: DomainValue) => ({
      ...(await houseView(otherOf(m))), mine: m.proposed_by === ch.account_id })),
    consigliere: cons ? { ...(await houseView(cons.adviser_account)), accepted: cons.accepted } : null,
    advising: await each(advising, (c: DomainValue) => houseView(c.dynasty_account)),
    consigliereOffers: await each(consOffers, (c: DomainValue) => houseView(c.dynasty_account)),
    costs: { propose: MARRIAGE.PROPOSE_COST, accept: MARRIAGE.ACCEPT_COST, consigliere: MARRIAGE.CONSIGLIERE_COST, unmaskVendetta: UNMASK_VENDETTA_CASH },
    ...(meta ? {
      bloodlineDoctrine: meta.bloodlineDoctrine,
      availableDoctrines: meta.availableDoctrines,
      retiredElders: meta.retiredElders,
      heirloomProvenance: meta.heirloomProvenance,
      sealedVendettas: meta.sealedVendettas,
    } : {}),
    ...(bounded ? { truncated } : {}),
  };
}

export const VAULT_ANNEX_CASH_COST = 5_000_000;

export async function marriedPartnerAccount(client: PoolClientLike, accountId: DomainValue) {
  const m = await marriageOf(client, accountId);
  if (!m) return null;
  return m.account_a === accountId ? m.account_b : m.account_a;
}

export async function activeDynastyConsigliereOf(client: PoolClientLike, accountId: DomainValue) {
  const c = (await client.query(
    'SELECT adviser_account FROM consiglieri WHERE dynasty_account=$1 AND accepted',
    [accountId],
  )).rows[0];
  if (!c) return null;
  const adv = (await client.query(
    `SELECT id, name, account_id FROM characters WHERE account_id=$1 AND alive
       AND (jail_until IS NULL OR jail_until <= now())
       AND (witpro_until IS NULL OR witpro_until <= now())`,
    [c.adviser_account],
  )).rows[0];
  return adv || null;
}

export async function heirloomVaultStatus(client: PoolClientLike, accountId: DomainValue) {
  const hl = (await client.query('SELECT * FROM dynasty_heirlooms WHERE account_id=$1', [accountId])).rows[0] || null;
  const est = (await client.query('SELECT features FROM estates WHERE account_id=$1', [accountId])).rows[0];
  const ef = String(est?.features || '')
    .split(',')
    .map((s: string) => s.trim())
    .filter((f: string) => f === 'vault' || f === 'trophy_room');
  const unlocked = Boolean(hl?.cash_vault_annex || ef.length > 0);
  return {
    unlocked,
    cashVaultAnnex: Boolean(hl?.cash_vault_annex),
    estateFeatures: ef,
    annexCost: VAULT_ANNEX_CASH_COST,
    heirloomGun: hl?.heirloom_gun || null,
    heirloomCarId: hl?.heirloom_car_id || null,
    inscription: hl?.inscription || null,
    generationsHeld: Number(hl?.generations_held || 0),
    killsLogged: Number(hl?.kills_logged || 0),
    winsLogged: Number(hl?.wins_logged || 0),
  };
}

export async function buyVaultAnnex(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertDynastyActor(ch, 'commission a family vault');
  const cur = (await client.query('SELECT cash_vault_annex FROM dynasty_heirlooms WHERE account_id=$1 FOR UPDATE', [ch.account_id])).rows[0];
  if (cur?.cash_vault_annex) throw new GameError('done', 'Your house already built the Family Vault Annex.');
  if (Number(ch.cash) < VAULT_ANNEX_CASH_COST) {
    throw new GameError('cash', `The Family Vault Annex costs ${usd(VAULT_ANNEX_CASH_COST)} in game cash.`);
  }
  ch.cash = Number(ch.cash) - VAULT_ANNEX_CASH_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -VAULT_ANNEX_CASH_COST, reason: 'vault:annex' });
  await client.query(
    `INSERT INTO dynasty_heirlooms (account_id, cash_vault_annex) VALUES ($1, true)
     ON CONFLICT (account_id) DO UPDATE SET cash_vault_annex = true`,
    [ch.account_id],
  );
  return { ok: true, vaultAnnex: true, cost: VAULT_ANNEX_CASH_COST };
}

export async function setHeirlooms(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertDynastyActor(ch, 'manage family heirlooms');
  await client.query('SELECT 1 FROM dynasty_heirlooms WHERE account_id=$1 FOR UPDATE', [ch.account_id]);
  const status = await heirloomVaultStatus(client, ch.account_id);
  if (!status.unlocked) {
    throw new GameError('locked', `Unlock the Estate Vault, Trophy Room, or the ${usd(VAULT_ANNEX_CASH_COST)} Family Vault Annex first.`);
  }
  let nextGun = status.heirloomGun;
  let nextCar = status.heirloomCarId;
  const rawGun = body?.gunId !== undefined ? body.gunId : body?.gun;
  if (rawGun !== undefined) {
    if (!rawGun) {
      nextGun = null;
    } else {
      const gid = String(rawGun).trim();
      if (!gunObjOf(gid) || !(h.owned.guns || []).includes(gid)) {
        throw new GameError('no_gun', 'You can only lock an owned gun into the heirloom vault.');
      }
      nextGun = gid;
    }
  }
  if (body?.carId !== undefined) {
    if (!body.carId) {
      nextCar = null;
    } else {
      const cid = String(body.carId).trim();
      const car = (await client.query(
        'SELECT id, listed, pledged, minted_onchain, race_limit, pink_slip FROM cars WHERE id=$1 AND character_id=$2 FOR UPDATE',
        [cid, ch.id],
      )).rows[0];
      if (!car || car.minted_onchain) throw new GameError('no_car', 'Pick an in-play garage car you own.');
      if (car.listed || car.pledged || car.race_limit != null || car.pink_slip) {
        throw new GameError('encumbered', 'Clear market, loan, and strip commitments before vaulting a car.');
      }
      if (await isCarInOpenGrandPrix(client, car.id)) {
        throw new GameError('encumbered', 'That car is entered in the open Grand Prix — wait until the race settles.');
      }
      if (await isCarOnActiveConvoy(client, car.id)) {
        throw new GameError('encumbered', 'That car is running lead escort on an active convoy — collect or cancel it first.');
      }
      nextCar = String(car.id);
    }
  }
  const gunChanged = (nextGun ?? null) !== (status.heirloomGun ?? null);
  const carChanged = (nextCar ?? null) !== (status.heirloomCarId ?? null);
  const nextGenerations = (gunChanged || carChanged) ? 0 : status.generationsHeld;
  const nextKills = gunChanged ? 0 : status.killsLogged;
  const nextWins = carChanged ? 0 : status.winsLogged;
  const nextInscription = (gunChanged || carChanged) ? null : status.inscription;
  await client.query(
    `INSERT INTO dynasty_heirlooms (account_id, cash_vault_annex, heirloom_gun, heirloom_car_id, generations_held, kills_logged, wins_logged, inscription)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (account_id) DO UPDATE SET
       heirloom_gun = EXCLUDED.heirloom_gun,
       heirloom_car_id = EXCLUDED.heirloom_car_id,
       generations_held = EXCLUDED.generations_held,
       kills_logged = EXCLUDED.kills_logged,
       wins_logged = EXCLUDED.wins_logged,
       inscription = EXCLUDED.inscription`,
    [ch.account_id, status.cashVaultAnnex, nextGun, nextCar, nextGenerations, nextKills, nextWins, nextInscription],
  );
  return {
    ok: true,
    op: 'heirlooms_set',
    heirloomGun: nextGun,
    heirloomCarId: nextCar,
    generationsHeld: nextGenerations,
    killsLogged: nextKills,
    winsLogged: nextWins,
    inscription: nextInscription,
  };
}

export async function chooseBloodlineDoctrine(
  ch: CharacterRecord,
  doctrineId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertDynastyActor(ch, 'adopt a bloodline doctrine');
  const rawId = String(
    typeof doctrineId === 'object' && doctrineId !== null
      ? (doctrineId.doctrineId ?? doctrineId.doctrine ?? doctrineId.id ?? '')
      : (doctrineId ?? ''),
  ).trim();
  const doc: DomainValue = bloodlineDoctrineOf(rawId);
  if (!rawId || !doc) {
    throw new GameError('bad_doctrine', 'No such bloodline doctrine.');
  }
  const dbAcct = (await client.query(
    'SELECT bloodline_doctrine, retired_elders, prestige, kills FROM account_persistent WHERE account_id=$1 FOR UPDATE',
    [ch.account_id],
  )).rows[0] || {};
  const mergedAcct = { ...(h.acct || {}), ...dbAcct };
  if (mergedAcct.bloodline_doctrine === doc.id) {
    throw new GameError('already', 'Your bloodline already follows that doctrine.');
  }
  const ancestors = (await client.query(
    'SELECT generation, level, kills, honor FROM bloodline WHERE account_id=$1',
    [ch.account_id],
  )).rows;
  if (!isDoctrineEarned(doc, mergedAcct, ancestors, ch)) {
    throw new GameError('not_earned', 'Your bloodline has not yet earned that doctrine.');
  }
  const gen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const lockedGen = await takeAccountDailyClaim(client, String(ch.account_id), gen, 'bloodline_doctrine_lock', 'chosen');
  if (!lockedGen) {
    throw new GameError('doctrine_locked', 'Your bloodline doctrine is sworn for this generation — only a successor can chart a new line.');
  }
  await client.query(
    'UPDATE account_persistent SET bloodline_doctrine=$2 WHERE account_id=$1',
    [ch.account_id, doc.id],
  );
  if (h.acct) h.acct.bloodline_doctrine = doc.id;
  return {
    ok: true,
    op: 'bloodline_doctrine',
    bloodlineDoctrine: doc.id,
    name: doc.name || doc.id,
    generationLocked: gen,
  };
}

export async function inscribeHeirloom(
  ch: CharacterRecord,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertDynastyActor(ch, 'engrave family heirlooms');
  const rawText = typeof body === 'string' ? body : (body?.inscription ?? body?.text ?? '');
  const inscription = cleanText(String(rawText)).trim();
  if (inscription.length < 2 || inscription.length > 48) {
    throw new GameError('inscription', 'Heirloom inscription must be 2–48 characters.');
  }
  const status = await heirloomVaultStatus(client, ch.account_id);
  if (!status.unlocked) {
    throw new GameError('locked', `Unlock the Estate Vault, Trophy Room, or the ${usd(VAULT_ANNEX_CASH_COST)} Family Vault Annex first.`);
  }
  if (!status.heirloomGun && !status.heirloomCarId) {
    throw new GameError('no_heirloom', 'Vault an heirloom firearm or vehicle before engraving its provenance.');
  }
  await client.query(
    'UPDATE dynasty_heirlooms SET inscription=$2 WHERE account_id=$1',
    [ch.account_id, inscription],
  );
  await h.track(client, ch.account_id, 'heirloom_inscribe', { length: inscription.length });
  return {
    ok: true,
    op: 'heirloom_inscribe',
    inscription,
    heirloomGun: status.heirloomGun,
    heirloomCarId: status.heirloomCarId,
  };
}

export async function unmaskVendetta(
  ch: CharacterRecord,
  vendettaId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertDynastyActor(ch, 'probe a sealed vendetta');
  if (Number(ch.energy || 0) < UNMASK_VENDETTA_ENERGY) {
    throw new GameError('energy', `Unmasking a sealed vendetta takes ${UNMASK_VENDETTA_ENERGY} energy.`);
  }
  if (Number(ch.cash || 0) < UNMASK_VENDETTA_CASH) {
    throw new GameError('cash', `Unmasking a sealed vendetta takes ${usd(UNMASK_VENDETTA_CASH)} in informant bribes.`);
  }
  const want = String(
    typeof vendettaId === 'object' && vendettaId !== null
      ? (vendettaId.vendettaId ?? vendettaId.id ?? vendettaId.targetAccount ?? '')
      : (vendettaId ?? ''),
  ).trim();
  const sealedRows = (await client.query(
    `SELECT * FROM vendettas
      WHERE avenger_account=$1 AND COALESCE(concealed, false) = true AND expires_at > now()
      ORDER BY expires_at ASC FOR UPDATE`,
    [ch.account_id],
  )).rows;
  if (!sealedRows.length) {
    throw new GameError('no_vendetta', 'Your bloodline carries no sealed vendetta to unmask.');
  }
  const match = !want
    ? sealedRows[0]
    : sealedRows.find((r: DomainValue) =>
        sealedVendettaIdOf(r.avenger_account, r.target_account) === want
        || String(r.target_account) === want
        || `${r.avenger_account}:${r.target_account}` === want
        || String(r.sworn || '').toLowerCase() === want.toLowerCase());
  if (!match) {
    throw new GameError('no_vendetta', 'No matching sealed vendetta found.');
  }
  ch.cash = Number(ch.cash) - UNMASK_VENDETTA_CASH;
  ch.energy = Number(ch.energy) - UNMASK_VENDETTA_ENERGY;
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [UNMASK_VENDETTA_CASH]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -UNMASK_VENDETTA_CASH, reason: 'intel:unmask' });
  await client.query(
    'UPDATE vendettas SET concealed=false WHERE avenger_account=$1 AND target_account=$2',
    [ch.account_id, match.target_account],
  );
  const patron = (await client.query(
    'SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1',
    [match.target_account],
  )).rows[0] || null;
  const exposed = Boolean(patron) && !safeHoused(patron) && !witproActive(patron);
  if (patron) {
    await recordPlayerIntel(client, ch.account_id, patron, {
      source: 'vendetta',
      sourceName: match.sworn || ch.name,
      location: exposed,
    });
  }
  await h.track(client, ch.account_id, 'vendetta_unmask', { targetAccount: match.target_account });
  return {
    ok: true,
    op: 'vendetta_unmask',
    vendettaId: sealedVendettaIdOf(ch.account_id, match.target_account),
    sworn: match.sworn || null,
    kills: Number(match.kills || 1),
    patronAccount: match.target_account,
    patronCharacterId: patron?.id || null,
    patronName: patron?.name || null,
    patronDistrict: exposed ? patron.loc : null,
    cost: UNMASK_VENDETTA_CASH,
    energy: UNMASK_VENDETTA_ENERGY,
  };
}

// ── VOLUNTARY ENDGAME PRESTIGE CASH SINK (burns scaling cash for permanent bloodline prestige & title) ──
export async function crownDynasty(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertDynastyActor(ch, 'crown a dynasty');
  const lvl = levelOf(Number(ch.respect || 0));
  if (lvl < DYNASTY_CROWN.MIN_LVL) {
    throw new GameError('level', `Crowning a dynasty requires level ${DYNASTY_CROWN.MIN_LVL}.`);
  }
  const curTier = Math.max(0, Number(h.acct?.dynasty_crown || 0));
  if (curTier >= DYNASTY_CROWN.MAX_TIER) {
    throw new GameError('max_tier', 'Your bloodline already holds the highest crown in the city.');
  }
  const cost = dynastyCrownCost(curTier);
  if (Number(ch.cash || 0) < cost) {
    throw new GameError('cash', `Crowning tier ${curTier + 1} costs ${usd(cost)} in pocket cash.`);
  }
  const nextTier = curTier + 1;
  const title = DYNASTY_CROWN.TITLES[nextTier - 1] || `Dynasty Tier ${nextTier}`;
  ch.cash = Number(ch.cash) - cost;
  ch.title = title;
  h.acct.dynasty_crown = nextTier;
  h.acct.prestige = Number(h.acct.prestige || 0) + DYNASTY_CROWN.PRESTIGE_GAIN;
  await client.query(
    'UPDATE account_persistent SET dynasty_crown=$2, prestige=COALESCE(prestige,0)+$3 WHERE account_id=$1',
    [ch.account_id, nextTier, DYNASTY_CROWN.PRESTIGE_GAIN],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'dynasty:crown' });
  await h.track(client, ch.account_id, 'dynasty_crown', { tier: nextTier, cost, title });
  bus.emit('streets', { type: 'dynasty_crown', who: ch.name, tier: nextTier, title });
  return {
    ok: true,
    op: 'dynasty_crown',
    tier: nextTier,
    title,
    cost,
    prestigeGained: DYNASTY_CROWN.PRESTIGE_GAIN,
    perks: dynastyCrownPerksOf(nextTier),
    nextCost: nextTier < DYNASTY_CROWN.MAX_TIER ? dynastyCrownCost(nextTier) : null,
  };
}
