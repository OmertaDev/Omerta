// ═══ DYNASTIC MARRIAGES & THE CONSIGLIERE (CK3 — omerta-marriage-soldiers-design.md, Drop A) ═══
// Account×account ties on the Bloodline (the vendetta/feud-peace pair pattern): a marriage SURVIVES
// death (the heirs stay in-laws), is monogamous, and grants STATUS + the scandal deterrent — never
// immunity (a kill between in-laws still lands; the killer eats MARRIAGE.SCANDAL honor and the
// marriage dissolves — checkScandal is called from runEstate wherever a killerCh exists). The
// wedding buries the feud (vendettas both ways clear — the acceptPeace machinery). §10.4: the
// ceremony/consigliere fees are enumerated character_id'd `dynasty:` cash SINKS (check (a)
// reconciles); everything else is status. Lock posture: every action runs single-party under
// withCharacter (the actor's char lock); marriage rows are keyed on the SORTED account pair and
// mutated by plain row-locked UPDATE/INSERT — the account rows themselves are never a second lock,
// so no AB-BA surface (the feud_peace_offers precedent).
import { GameError, bus, notify } from './game.js';
import { MARRIAGE, usd, gunObjOf, jailed, safeHoused, witproActive } from './rules.js';
import { bumpHonor, isMadDog } from './honor.js';

const pair = (a, b) => [a, b].sort();

// the accepted marriage an account is in (at most one — monogamy is enforced at propose/accept)
export async function marriageOf(client, accountId) {
  return (await client.query(
    'SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND accepted', [accountId])).rows[0] || null;
}
// LOCKED read of every marriage row touching either account (audit MED-1/MED-2): two concurrent
// accepts sharing one party contend on the shared rows and serialize (EvalPlanQual re-reads show
// the winner's accepted=true); an accept racing a withdraw serializes on the pair row. Deterministic
// ORDER BY bounds the AB-BA between two accepts (the refundPot ORDER BY precedent); a residual
// 40P01 maps to the standard retryable `contention` in the game.js wrappers.
const lockMarriageRows = async (client, a, b) => (await client.query(
  `SELECT * FROM dynasty_marriages
    WHERE account_a IN ($1,$2) OR account_b IN ($1,$2)
    ORDER BY account_a, account_b FOR UPDATE`, [a, b])).rows;
// the divorce tombstone (audit MED-2): a recent split still carries the scandal + blocks re-marriage
const recentSplit = async (client, a, b) => {
  const [x, y] = pair(a, b);
  const r = (await client.query('SELECT at FROM dynasty_divorces WHERE account_a=$1 AND account_b=$2', [x, y])).rows[0];
  return r && Date.now() - new Date(r.at).getTime() < MARRIAGE.SCANDAL_GRACE_MS ? r : null;
};
const writeTombstone = async (client, a, b) => {
  const [x, y] = pair(a, b);
  await client.query(
    `INSERT INTO dynasty_divorces (account_a, account_b, at) VALUES ($1,$2,now())
       ON CONFLICT (account_a, account_b) DO UPDATE SET at=now()`, [x, y]);
};

// resolve a LIVING street to its account (the target picker works in characters, ties live on accounts)
async function accountOfCharacter(client, characterId) {
  const r = (await client.query(
    'SELECT id, account_id, name FROM characters WHERE id=$1 AND alive', [characterId])).rows[0];
  if (!r) throw new GameError('gone', 'No such soul in the city.');
  return r;
}

export async function proposeMarriage(ch, targetCharacterId, client, h) {
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No house weds a mad dog. Earn some honor first.');
  const target = await accountOfCharacter(client, targetCharacterId);
  if (target.account_id === ch.account_id) throw new GameError('self', 'You can\'t marry your own house.');
  // evaluate monogamy + the pending check off the LOCKED row set (audit MED-1 discipline)
  const rows = await lockMarriageRows(client, ch.account_id, target.account_id);
  const wedOf = (acct) => rows.find((m) => m.accepted && (m.account_a === acct || m.account_b === acct));
  if (wedOf(ch.account_id)) throw new GameError('married', 'Your house is already wed.');
  if (wedOf(target.account_id)) throw new GameError('taken', 'That house is already wed.');
  const [px, py] = pair(ch.account_id, target.account_id);
  const existing = rows.find((m) => m.account_a === px && m.account_b === py);
  if (existing) throw new GameError('pending', existing.proposed_by === ch.account_id
    ? 'Your proposal is already on their table.' : 'THEIR proposal is on YOUR table — accept it.');
  if (await recentSplit(client, ch.account_id, target.account_id))
    throw new GameError('cooling', 'The ink on that annulment is still wet — the houses need time.');
  if (Number(ch.cash) < MARRIAGE.PROPOSE_COST)
    throw new GameError('cash', `The envoy, the flowers, the sit-down — ${usd(MARRIAGE.PROPOSE_COST)}.`);
  ch.cash = Number(ch.cash) - MARRIAGE.PROPOSE_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -MARRIAGE.PROPOSE_COST, reason: 'dynasty:ceremony' });
  const [a, b] = pair(ch.account_id, target.account_id);
  await client.query(
    'INSERT INTO dynasty_marriages (account_a, account_b, proposed_by) VALUES ($1,$2,$3)', [a, b, ch.account_id]);
  await notify(client, target.id, 'marriage_proposed', { from: ch.name });
  return { ok: true, to: target.name, cost: MARRIAGE.PROPOSE_COST, dynasty: 'proposed' };
}

export async function acceptMarriage(ch, fromAccountId, client, h) {
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No house weds a mad dog — accepting doesn\'t dodge that.');
  // evaluate EVERYTHING off the LOCKED row set (audit MED-1/MED-2): two accepts sharing one party
  // serialize on the shared rows; an accept racing a withdraw serializes on the pair row itself.
  const rows = await lockMarriageRows(client, ch.account_id, fromAccountId);
  const [a, b] = pair(ch.account_id, fromAccountId);
  const offer = rows.find((m) => m.account_a === a && m.account_b === b);
  if (!offer || offer.accepted) throw new GameError('no_offer', 'No proposal on the table.');
  if (offer.proposed_by === ch.account_id) throw new GameError('own', 'That\'s YOUR proposal — they accept it.');
  const wedOf = (acct) => rows.find((m) => m.accepted && (m.account_a === acct || m.account_b === acct));
  if (wedOf(ch.account_id)) throw new GameError('married', 'Your house is already wed.');
  if (wedOf(fromAccountId)) throw new GameError('taken', 'That house wed another while you waited.');
  if (await recentSplit(client, ch.account_id, fromAccountId))
    throw new GameError('cooling', 'The ink on that annulment is still wet — the houses need time.');
  if (Number(ch.cash) < MARRIAGE.ACCEPT_COST)
    throw new GameError('cash', `Your half of the ceremony is ${usd(MARRIAGE.ACCEPT_COST)}.`);
  ch.cash = Number(ch.cash) - MARRIAGE.ACCEPT_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -MARRIAGE.ACCEPT_COST, reason: 'dynasty:ceremony' });
  const upd = await client.query(
    'UPDATE dynasty_marriages SET accepted=true WHERE account_a=$1 AND account_b=$2 AND NOT accepted', [a, b]);
  // a withdraw that slipped between the lock and here can't happen (we hold the pair-row lock), but
  // assert anyway — a 0-row update rolls the debit + ledger + vendetta-clears back cleanly (same txn)
  if (!upd.rowCount) throw new GameError('no_offer', 'The proposal was pulled while you reached for the pen.');
  // THE WEDDING BURIES THE FEUD — vendettas both ways + any pending peace offers clear (status only)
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
    } else {
      await h.ledger(client, { currency: 'cash', amount: -amt, reason: 'feud:forfeit' });
    }
  }
  await client.query(
    'DELETE FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
    [ch.account_id, fromAccountId],
  );
  await client.query(
    'DELETE FROM feud_peace_offers WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
    [ch.account_id, fromAccountId]);
  const spouse = (await client.query(
    'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [fromAccountId])).rows[0];
  if (spouse) await notify(client, spouse.id, 'marriage_sealed', { with: ch.name });
  bus.emit('streets', { type: 'wedding', a: ch.name, b: spouse?.name || 'a quiet house' });
  return { ok: true, with: spouse?.name || null, cost: MARRIAGE.ACCEPT_COST, dynasty: 'wed' };
}

// withdraw a PENDING offer (either side, free) or DIVORCE an accepted marriage (the initiator
// eats the honor hit — walking out on vows is a smaller oathbreak)
export async function divorceMarriage(ch, client, h) {
  // LOCK the actor's marriage rows first (audit MED-2): a divorce racing an accept serializes on the
  // pair row, so a sealed marriage can never be silently unwound as a free "withdrawal".
  const rows = (await client.query(
    `SELECT * FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1
      ORDER BY accepted DESC, account_a, account_b FOR UPDATE`, [ch.account_id])).rows;
  const m = rows[0];
  if (!m) throw new GameError('single', 'Your house has no ties to cut.');
  await client.query('DELETE FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [m.account_a, m.account_b]);
  const other = m.account_a === ch.account_id ? m.account_b : m.account_a;
  if (m.accepted) {
    const hit = await bumpHonor(client, ch, MARRIAGE.DIVORCE);
    // the tombstone (audit MED-2): the scandal still fires for SCANDAL_GRACE_MS, and the pair
    // can't re-marry inside the window — divorce is no longer a free one-action scandal dodge
    await writeTombstone(client, ch.account_id, other);
    const ex = (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive', [other])).rows[0];
    if (ex) await notify(client, ex.id, 'marriage_ended', { by: ch.name });
    bus.emit('streets', { type: 'divorce', by: ch.name });
    // what LANDED, not what was nominally charged — honor clamps at HONOR.MIN, so calling it off at
    // -98 costs 2, and reporting the flat -10 tells a man a thing the game did not do to him.
    return { ok: true, divorced: true, honor: hit.applied, honorNow: hit.honor };
  }
  // withdrawing/declining a pending offer — tell the other side their envoy came back empty (LOW-2)
  const counterpart = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [other])).rows[0];
  if (counterpart) await notify(client, counterpart.id, 'marriage_withdrawn', { by: ch.name });
  return { ok: true, withdrawn: true, dynasty: 'withdrawn' };
}

// THE SCANDAL — called from runEstate when a killerCh exists (fire / shank / npc-hit payer): killing
// your in-law dissolves the marriage and brands the killer. Runs under the killer's held char lock
// (bumpHonor is lock-safe there); reads/deletes only the pair row.
export async function checkScandal(client, killerCh, victim) {
  if (!killerCh || killerCh.account_id === victim.account_id) return null;
  const [a, b] = pair(killerCh.account_id, victim.account_id);
  const m = (await client.query(
    'SELECT accepted FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [a, b])).rows[0];
  // audit MED-2: a kill within SCANDAL_GRACE_MS of divorcing that same house is STILL the scandal —
  // divorcing one action before the trigger no longer converts −30 into −10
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
export async function nameConsigliere(ch, targetCharacterId, client, h) {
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
  // `consigliere: true` because a bare {ok, to, cost} is the MARRIAGE proposal's shape exactly, and
  // the toast read "a marriage ties the BLOODLINES" over an adviser's appointment. Two offers that
  // differ only in what they mean need a marker that names which — the shape cannot say it.
  return { ok: true, consigliere: true, to: target.name, cost: MARRIAGE.CONSIGLIERE_COST };
}

export async function acceptConsigliere(ch, dynastyAccountId, client, h) {
  const r = await client.query(
    'UPDATE consiglieri SET accepted=true WHERE dynasty_account=$1 AND adviser_account=$2 AND NOT accepted',
    [dynastyAccountId, ch.account_id]);
  if (!r.rowCount) throw new GameError('no_offer', 'No house asked for your counsel.');
  const head = (await client.query(
    'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [dynastyAccountId])).rows[0];
  if (head) await notify(client, head.id, 'consigliere_sworn', { adviser: ch.name });
  return { ok: true, advising: head?.name || null, dynasty: 'consigliere_sworn' };
}

// end the arrangement — SCOPED by chair (audit LOW-1: the old OR-delete nuked the actor's own
// adviser AND every post they held advising other houses in one shot). Default: dismiss your own
// house's adviser if you have one, else resign your advising posts; `role` picks explicitly.
export async function endConsigliere(ch, client, role = null) {
  if (role !== 'adviser') {
    const own = await client.query('DELETE FROM consiglieri WHERE dynasty_account=$1', [ch.account_id]);
    // `consigliere`, not a bare `dismissed`: the world raid's hired-gun dismissal already owns that
    // word and reads `crew`/`crewMax` alongside it, so ending an arrangement printed "sent a gun home
    // — crew undefined/undefined" at the player. The FOURTH instance of this collision in one wave,
    // and the same answer each time — the marker names the SYSTEM, not the state.
    if (own.rowCount) return { ok: true, consigliere: 'dismissed' };
    if (role === 'house') throw new GameError('nothing', 'Your house keeps no adviser.');
  }
  const posts = await client.query('DELETE FROM consiglieri WHERE adviser_account=$1', [ch.account_id]);
  if (!posts.rowCount) throw new GameError('nothing', 'No arrangement to end.');
  return { ok: true, consigliere: 'resigned', resigned: posts.rowCount };
}

// the public board — your marriage, pending proposals both ways, your consigliere + houses you counsel
export async function dynastyBoard(ch, client, { limit } = {}) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) throw new TypeError('Invalid dynasty board limit');
  const bounded = limit !== undefined;
  let houses = null;
  const stewardOf = async (accountId) => (await client.query(
    'SELECT name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0]?.name || null;
  const dynastyOf = async (accountId) => (await client.query(
    'SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.dynasty_name || null;
  const houseView = async (accountId) => houses ? houses.get(accountId) : ({
    accountId, dynasty: await dynastyOf(accountId), steward: await stewardOf(accountId) });
  const rows = bounded ? [
    ...(await client.query(`SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND accepted
      ORDER BY created_at,account_a,account_b LIMIT 1`, [ch.account_id])).rows,
    ...(await client.query(`SELECT * FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND NOT accepted
      ORDER BY created_at DESC,account_a,account_b LIMIT $2`, [ch.account_id, limit + 1])).rows,
  ] : (await client.query(
    'SELECT * FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1', [ch.account_id])).rows;
  const marriage = rows.find((m) => m.accepted) || null;
  let pending = rows.filter((m) => !m.accepted);
  const cons = (await client.query('SELECT * FROM consiglieri WHERE dynasty_account=$1', [ch.account_id])).rows[0] || null;
  let advising = (await client.query(
    'SELECT * FROM consiglieri WHERE adviser_account=$1 AND accepted'
      + (bounded ? ' ORDER BY created_at DESC,dynasty_account LIMIT $2' : ''), bounded ? [ch.account_id, limit + 1] : [ch.account_id])).rows;
  let consOffers = (await client.query(
    'SELECT * FROM consiglieri WHERE adviser_account=$1 AND NOT accepted'
      + (bounded ? ' ORDER BY created_at DESC,dynasty_account LIMIT $2' : ''), bounded ? [ch.account_id, limit + 1] : [ch.account_id])).rows;
  const otherOf = (m) => (m.account_a === ch.account_id ? m.account_b : m.account_a);
  const truncated = bounded ? { proposals: pending.length > limit, advising: advising.length > limit, consigliereOffers: consOffers.length > limit } : null;
  if (bounded) {
    pending = pending.slice(0, limit); advising = advising.slice(0, limit); consOffers = consOffers.slice(0, limit);
    const ids = [...new Set([...(marriage ? [otherOf(marriage)] : []), ...pending.map(otherOf),
      ...(cons ? [cons.adviser_account] : []), ...advising.map((row) => row.dynasty_account), ...consOffers.map((row) => row.dynasty_account)])];
    houses = new Map(ids.map((id) => [id, { accountId: id, dynasty: null, steward: null }]));
    if (ids.length) {
      const parameters = ids.map((_, index) => `$${index + 1}`).join(',');
      for (const row of (await client.query(`SELECT account_id,dynasty_name FROM account_persistent
        WHERE account_id IN (${parameters})`, ids)).rows) houses.get(row.account_id).dynasty = row.dynasty_name || null;
      for (const row of (await client.query(`SELECT account_id,name FROM characters WHERE alive AND account_id IN (${parameters})
        ORDER BY created_at DESC,id LIMIT $${ids.length + 1}`, [...ids, ids.length])).rows) {
        const house = houses.get(row.account_id); if (house.steward === null) house.steward = row.name;
      }
    }
  }
  // SEQUENTIAL: every houseView runs two queries on the ONE shared client, and node-pg cannot run
  // concurrent queries on a single connection (queued behind a deprecation warning today, a THROW
  // from pg@9). Promise.all over them bought no speed — the connection serialized them regardless.
  const each = async (rows, fn) => { const out = []; for (const r of rows) out.push(await fn(r)); return out; };
  return {
    marriage: marriage ? { ...(await houseView(otherOf(marriage))), since: marriage.created_at } : null,
    proposals: await each(pending, async (m) => ({
      ...(await houseView(otherOf(m))), mine: m.proposed_by === ch.account_id })),
    consigliere: cons ? { ...(await houseView(cons.adviser_account)), accepted: cons.accepted } : null,
    advising: await each(advising, (c) => houseView(c.dynasty_account)),
    consigliereOffers: await each(consOffers, (c) => houseView(c.dynasty_account)),
    costs: { propose: MARRIAGE.PROPOSE_COST, accept: MARRIAGE.ACCEPT_COST, consigliere: MARRIAGE.CONSIGLIERE_COST },
    ...(bounded ? { truncated } : {}),
  };
}

export const VAULT_ANNEX_CASH_COST = 5_000_000;

export async function marriedPartnerAccount(client, accountId) {
  const m = await marriageOf(client, accountId);
  if (!m) return null;
  return m.account_a === accountId ? m.account_b : m.account_a;
}

export async function activeDynastyConsigliereOf(client, accountId) {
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

export async function heirloomVaultStatus(client, accountId) {
  const hl = (await client.query('SELECT * FROM dynasty_heirlooms WHERE account_id=$1', [accountId])).rows[0] || null;
  const est = (await client.query('SELECT features FROM estates WHERE account_id=$1', [accountId])).rows[0];
  const ef = String(est?.features || '')
    .split(',')
    .map((s) => s.trim())
    .filter((f) => f === 'vault' || f === 'trophy_room');
  const unlocked = Boolean(hl?.cash_vault_annex || ef.length > 0);
  return {
    unlocked,
    cashVaultAnnex: Boolean(hl?.cash_vault_annex),
    estateFeatures: ef,
    annexCost: VAULT_ANNEX_CASH_COST,
    heirloomGun: hl?.heirloom_gun || null,
    heirloomCarId: hl?.heirloom_car_id || null,
  };
}

export async function buyVaultAnnex(ch, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot commission a family vault from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'Cannot commission a family vault from a safehouse.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot commission a family vault under marshal protection.');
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

export async function setHeirlooms(ch, body, client, h) {
  const status = await heirloomVaultStatus(client, ch.account_id);
  if (!status.unlocked) {
    throw new GameError('locked', `Unlock the Estate Vault, Trophy Room, or the ${usd(VAULT_ANNEX_CASH_COST)} Family Vault Annex first.`);
  }
  let nextGun = status.heirloomGun;
  let nextCar = status.heirloomCarId;
  if (body && Object.hasOwn(body, 'gunId')) {
    if (!body.gunId) {
      nextGun = null;
    } else {
      const gid = String(body.gunId).trim();
      if (!gunObjOf(gid) || !(h.owned.guns || []).includes(gid)) {
        throw new GameError('no_gun', 'You can only lock an owned gun into the heirloom vault.');
      }
      nextGun = gid;
    }
  }
  if (body && Object.hasOwn(body, 'carId')) {
    if (!body.carId) {
      nextCar = null;
    } else {
      const cid = String(body.carId).trim();
      const car = (await client.query(
        'SELECT id, listed, pledged, minted_onchain, race_limit, pink_slip FROM cars WHERE id=$1 AND character_id=$2',
        [cid, ch.id],
      )).rows[0];
      if (!car || car.minted_onchain) throw new GameError('no_car', 'Pick an in-play garage car you own.');
      if (car.listed || car.pledged || car.race_limit != null || car.pink_slip) {
        throw new GameError('encumbered', 'Clear market, loan, and strip commitments before vaulting a car.');
      }
      nextCar = String(car.id);
    }
  }
  await client.query(
    `INSERT INTO dynasty_heirlooms (account_id, cash_vault_annex, heirloom_gun, heirloom_car_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET heirloom_gun = EXCLUDED.heirloom_gun, heirloom_car_id = EXCLUDED.heirloom_car_id`,
    [ch.account_id, status.cashVaultAnnex, nextGun, nextCar],
  );
  return { ok: true, op: 'heirlooms_set', heirloomGun: nextGun, heirloomCarId: nextCar };
}
