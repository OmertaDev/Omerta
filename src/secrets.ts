import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ BLACKMAIL & SECRETS (founder pick #7 — omerta-secrets-collection-design.md, Drop A) ═══
import crypto from 'node:crypto';
import { GameError, bumpMastery, bus, masteryFx, notify, npcTier } from './game.ts';
import { LAW, M3, SECRETS, secretKindOf, WIRE, intelCost, spyPerksOf, disinfoActive, jailed, inHole, hospitalized, safeHoused, witproActive, usd , coolLeft, coolWait } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { assertKnownExcludingOwnBounty } from './social/contracts.ts';
import { rookieShielded, sleepWindowActive } from './social/shared.ts';

const uid = () => crypto.randomUUID();
const spyOps = async (client: PoolClientLike, accountId: DomainValue) => Number((await client.query(
  'SELECT intel_ops FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.intel_ops || 0);
const bumpIntelOps = (client: PoolClientLike, accountId: DomainValue) => client.query(
  'UPDATE account_persistent SET intel_ops = intel_ops + 1 WHERE account_id=$1', [accountId]);

async function juiciestSecret(client: PoolClientLike, target: DomainValue) {
  if (Number(target.wash_used || 0) > 0 || Number(target.rwa_used || 0) > 0) return 'launderer';
  if (Number(target.season_kills || 0) >= 1) return 'killer';
  const stash = Number((await client.query(
    'SELECT COALESCE(SUM(qty),0) q FROM stash WHERE character_id=$1', [target.id])).rows[0].q);
  if (stash > 0 || target.lab) return 'cook';   // `characters.lab` is the lab id (TEXT) — non-null = a kitchen
  if (Number(target.bank || 0) >= SECRETS.MONEYBAGS_MIN) return 'moneybags';
  return null;
}

const DIG_CASH_COST = 25000;
const DIG_CASH_NERVE = 5;
const DIG_CASH_HEAT = 4;

function parseSecretCurrency(raw: unknown): 'cash' | 'omr' {
  if (raw === undefined || raw === null) return 'omr';
  if (raw === 'cash' || raw === 'omr') return raw;
  throw new GameError('bad_currency', 'Choose cash or omr.');
}

function assertSecretActor(ch: CharacterRecord) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no running blackmail from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No running blackmail operations from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Come out of hiding before running blackmail operations.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
}

export async function digSecret(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const useCash = parseSecretCurrency(opts?.currency) === 'cash';
  assertSecretActor(ch);
  if (targetId === ch.id) throw new GameError('self', 'You know where your own bodies are buried.');
  await assertKnownExcludingOwnBounty(client, ch, targetId, h.owned?.gangId);
  const target = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [targetId])).rows[0];
  if (!target) throw new GameError('gone', 'No such mark on the street.');
  if (target.is_npc) throw new GameError('npc', 'Street secrets only come from real players.');
  if (target.account_id === ch.account_id) throw new GameError('self', 'Same house, same secrets.');
  const targetAcct = (await client.query(
    'SELECT rat, npc_flag FROM account_persistent WHERE account_id=$1',
    [target.account_id],
  )).rows[0];
  if (rookieShielded(target, targetAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  if (useCash) {
    if (Number(ch.nerve) < DIG_CASH_NERVE)
      throw new GameError('nerve', `Rifling a mark's alleys in person takes ${DIG_CASH_NERVE} nerve.`);
    if (Number(ch.cash) < DIG_CASH_COST)
      throw new GameError('cash', `Paying off the night janitor runs ${usd(DIG_CASH_COST)} in pocket cash.`);
  }
  const held = (await client.query(
    `SELECT s.target_account FROM secrets s
       JOIN characters mark ON mark.account_id=s.target_account AND mark.alive
      WHERE s.holder_character=$1 AND s.expires_at > now()`, [ch.id])).rows;
  if (held.length >= SECRETS.MAX_HELD)
    throw new GameError('full', `You're sitting on ${SECRETS.MAX_HELD} secrets — spend one first.`);
  if (held.some((s: DomainValue) => s.target_account === target.account_id))
    throw new GameError('already', 'You already hold something on that house.');
  const dug = (await client.query(
    'SELECT MAX(at) AS at FROM digs WHERE (character_id=$1 OR digger_account=$3) AND target_account=$2',
    [ch.id, target.account_id, ch.account_id],
  )).rows[0];
  const digCool = dug?.at ? coolLeft(new Date(dug.at).getTime() + SECRETS.DIG_CD_MS) : 0;
  if (digCool)
    throw new GameError('cooldown', `You just went through their trash — ${coolWait(digCool)} before the next dig.`, { cooldownSeconds: digCool });
  let cost = 0;
  if (useCash) {
    if (target.loc !== ch.loc || jailed(target) || hospitalized(target) || safeHoused(target) || witproActive(target))
      throw new GameError('local_only', 'Street trash-runs only work when you and the mark share a district and are reachable on the street — hunt locally or pay $OMR on the Wire.');
    ch.cash = Number(ch.cash) - DIG_CASH_COST;
    ch.nerve = Number(ch.nerve) - DIG_CASH_NERVE;
    ch.heat = Math.min(100, Number(ch.heat || 0) + DIG_CASH_HEAT);
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [DIG_CASH_COST]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -DIG_CASH_COST, reason: 'secret:dig' });
  } else {
    const ops = await spyOps(client, ch.account_id);
    cost = intelCost(SECRETS.DIG_OMR, ops);
    await spendOmr(client, h, cost, 'intel:dig');
  }
  await client.query(
    `INSERT INTO digs (character_id, target_account, digger_account, at) VALUES ($1,$2,$3,now())
       ON CONFLICT (character_id, target_account) DO UPDATE SET digger_account=$3, at=now()`,
    [ch.id, target.account_id, ch.account_id],
  );
  await bumpIntelOps(client, ch.account_id);
  const kind = disinfoActive(target) ? null : await juiciestSecret(client, target);
  await h.rngLog(client, ch.id, 'secret:dig', 0, kind ? `dug ${kind} on ${target.name} (deterministic)` : `nothing on ${target.name} (deterministic)`);
  if (!kind) return { ok: true, found: false, spent: cost, ...(useCash ? { cashSpent: DIG_CASH_COST } : {}) };
  const id = uid();
  await client.query(
    `INSERT INTO secrets (id, holder_character, target_account, target_name, kind, dig_currency, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ch.id, target.account_id, target.name, kind, useCash ? 'cash' : 'omr', new Date(Date.now() + SECRETS.TTL_MS)],
  );
  return { ok: true, found: true, id, kind, kindName: secretKindOf(kind).name,
    hushCap: secretKindOf(kind).hushCap, on: target.name, spent: cost,
    ...(useCash ? { cashSpent: DIG_CASH_COST } : {}),
    ttlSeconds: Math.round(SECRETS.TTL_MS / 1000) };
}

export async function extortSecret(ch: CharacterRecord, secretId: DomainValue, demand: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSecretActor(ch);
  const s = (await client.query(
    'SELECT * FROM secrets WHERE id=$1 AND holder_character=$2 AND expires_at > now() FOR UPDATE', [secretId, ch.id])).rows[0];
  if (!s) throw new GameError('no_secret', 'No such dirt in your pocket.');
  if (s.extort_deadline) throw new GameError('pending', 'The demand is already on their table.');
  const mark = (await client.query(
    'SELECT * FROM characters WHERE account_id=$1 AND alive', [s.target_account])).rows[0];
  if (!mark) throw new GameError('gone', 'No such mark on the street.');
  const markAcct = (await client.query(
    'SELECT rat, npc_flag FROM account_persistent WHERE account_id=$1', [s.target_account])).rows[0];
  if (witproActive(mark)) throw new GameError('witpro', 'They are under federal protective custody — you cannot extort them.');
  if (sleepWindowActive(mark, markAcct)) {
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface before making your demand.");
  }
  if (rookieShielded(mark, markAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  const cap = secretKindOf(s.kind).hushCap;
  const amt = Math.floor(Number(demand));
  if (!(Number.isFinite(amt) && amt >= SECRETS.DEMAND_MIN && amt <= cap))
    throw new GameError('amount', `Name a price between ${usd(SECRETS.DEMAND_MIN)} and ${usd(cap)} — that's what this dirt is worth.`);
  const deadline = new Date(Date.now() + SECRETS.EXTORT_WINDOW_MS);
  const nextExpires = new Date(Math.max(new Date(s.expires_at).getTime(), deadline.getTime()));
  await client.query('UPDATE secrets SET demand=$2, extort_deadline=$3, expires_at=$4 WHERE id=$1', [secretId, amt, deadline, nextExpires]);
  await notify(client, mark.id, 'extortion', {
    kind: secretKindOf(s.kind).name, demand: amt, hours: Math.round(SECRETS.EXTORT_WINDOW_MS / 3600e3), secretId });
  return { ok: true, demand: amt, deadlineSeconds: Math.round(SECRETS.EXTORT_WINDOW_MS / 1000) };
}

export async function payHush(ch: CharacterRecord, holder: DomainValue, secretId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to pay hush from solitary.");
  const s = (await client.query('SELECT * FROM secrets WHERE id=$1 AND expires_at > now() FOR UPDATE', [secretId])).rows[0];
  if (!s || s.holder_character !== holder.id) throw new GameError('no_secret', 'That page has already turned.');
  if (s.target_account !== ch.account_id) throw new GameError('not_you', "That's not your dirt to buy.");
  if (!s.extort_deadline) throw new GameError('no_demand', 'Nobody has named a price.');
  if (new Date(s.extort_deadline) <= new Date()) throw new GameError('expired', 'The hush deadline has passed.');
  const demand = Number(s.demand);
  if (Number(ch.cash) < demand) throw new GameError('cash', `The hush money is ${usd(demand)} — in cash.`);
  const fee = Math.ceil(demand * 0.01), tax = Math.ceil(demand * 0.01);
  const net = demand - fee - tax;
  ch.cash = Number(ch.cash) - demand;
  holder.cash = Number(holder.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -demand, reason: 'secret:hush', counterparty: holder.id });
  await h.ledger(client, { characterId: holder.id, currency: 'cash', amount: net, reason: 'secret:hush', counterparty: ch.id });
  await client.query('DELETE FROM secrets WHERE id=$1', [secretId]);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST
  await notify(client, holder.id, 'hush_paid', { by: ch.name, net });
  await h.track(client, ch.account_id, 'hush_paid', { kind: s.kind, demand });
  return { ok: true, paid: demand, kind: secretKindOf(s.kind).name };
}

export async function exposeSecret(ch: CharacterRecord, mark: DomainValue, secretId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSecretActor(ch);
  const s = (await client.query(
    'SELECT * FROM secrets WHERE id=$1 AND holder_character=$2 AND expires_at > now() FOR UPDATE', [secretId, ch.id])).rows[0];
  if (!s) throw new GameError('no_secret', 'No such dirt in your pocket.');
  if (s.target_account !== mark.account_id) throw new GameError('wrong_mark', "That dirt isn't on them.");
  if (witproActive(mark)) throw new GameError('witpro', 'They are under federal protective custody — the Bureau is not taking tips on them.');
  if (sleepWindowActive(mark, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface before going to the Bureau.");
  if (rookieShielded(mark, h.victimAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  const k = secretKindOf(s.kind);
  if (!k) throw new GameError('bad_secret', 'Unknown secret record.');
  mark.heat_exposure = Number(mark.heat_exposure || 0) + k.exposeHeat;
  mark.heat = Math.min(100, Number(mark.heat || 0) + 20);
  await client.query(
    'UPDATE businesses SET scrutiny = CASE WHEN COALESCE(scrutiny, 0) + 15 > 100 THEN 100 ELSE COALESCE(scrutiny, 0) + 15 END WHERE character_id = $1',
    [mark.id],
  );
  let indicted = false;
  if (Number(mark.heat_exposure) >= LAW.INDICT_AT && !mark.indicted_at) {
    mark.indicted_at = new Date();
    indicted = true;
    await notify(client, mark.id, 'indicted', { graceHours: Math.round(LAW.INDICT_GRACE_MS / 3600000) });
  }
  await client.query('DELETE FROM secrets WHERE id=$1', [secretId]);
  await notify(client, mark.id, 'exposed', { kind: k.name, by: 'the wire' }); // the holder stays unnamed — the feed tells the story
  bus.emit('streets', { type: 'exposed', on: mark.name, kind: k.name });
  await bumpMastery(client, h, ch, 'espionage', 'expose_secret');
  await h.track(client, ch.account_id, 'secret_exposed', { kind: s.kind });
  return { ok: true, kind: k.name, exposeHeat: k.exposeHeat, ...(indicted ? { indicted: true } : {}) };
}

export async function sellSecretToBroker(ch: CharacterRecord, secretId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSecretActor(ch);
  const id = String(typeof secretId === 'object' && secretId !== null ? (secretId.secretId ?? secretId.id ?? '') : (secretId ?? '')).trim();
  const s = (await client.query(
    'SELECT * FROM secrets WHERE id=$1 AND holder_character=$2 AND expires_at > now() FOR UPDATE',
    [id, ch.id],
  )).rows[0];
  if (!s) throw new GameError('no_secret', 'No such dirt in your pocket.');
  if (s.extort_deadline) {
    throw new GameError('pending', 'The demand is already on their table — you cannot broker active extortion.');
  }
  const k = secretKindOf(s.kind);
  if (!k) throw new GameError('bad_secret', 'Unknown secret record.');
  const fixerTier = npcTier(h, 'fixer');
  const espMult = masteryFx(h, 'espionage');
  const rawPay = Math.floor(Number(k.hushCap || 0) * (0.25 + 0.05 * fixerTier) * espMult);
  const pay = s.dig_currency === 'cash'
    ? Math.min(Math.floor(DIG_CASH_COST * 0.60), rawPay)
    : rawPay;
  await client.query('DELETE FROM secrets WHERE id=$1', [s.id]);
  ch.cash = Number(ch.cash) + pay;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: 'secret:broker' });
  await bumpMastery(client, h, ch, 'espionage', 'sell_secret');
  return {
    ok: true,
    op: 'secret_broker',
    secretId: s.id,
    kind: k.name,
    on: s.target_name,
    fixerTier,
    pay,
    ...(espMult > 1 ? { espionageMult: espMult } : {}),
  };
}

export async function secretsBoard(ch: CharacterRecord, client: Queryable) {
  const held = (await client.query(
    `SELECT s.* FROM secrets s
       JOIN characters mark ON mark.account_id=s.target_account AND mark.alive
      WHERE s.holder_character=$1 AND s.expires_at > now() ORDER BY s.created_at`, [ch.id])).rows;
  const onMe = (await client.query(
    `SELECT s.*, c.name AS holder_name FROM secrets s
       JOIN characters c ON c.id = s.holder_character AND c.alive
      WHERE s.target_account=$1 AND s.extort_deadline IS NOT NULL AND s.extort_deadline > now() AND s.expires_at > now()`, [ch.account_id])).rows;
  const secondsTo = (t: DomainValue) => Math.max(0, Math.floor((new Date(t).getTime() - Date.now()) / 1000));
  return {
    digOmr: SECRETS.DIG_OMR, digCash: DIG_CASH_COST, maxHeld: SECRETS.MAX_HELD, windowHours: SECRETS.EXTORT_WINDOW_MS / 3600e3,
    kinds: Object.fromEntries(Object.entries(SECRETS.KINDS).map(([id, k]: DomainValue) => [id, { name: k.name, hushCap: k.hushCap, exposeHeat: k.exposeHeat }])),
    held: held.map((s: DomainValue) => ({
      id: s.id, on: s.target_name, kind: s.kind, kindName: secretKindOf(s.kind)?.name || s.kind,
      exposable: true,
      hushCap: secretKindOf(s.kind)?.hushCap || 0,
      demand: s.demand != null ? Number(s.demand) : null,
      deadlineSeconds: s.extort_deadline ? secondsTo(s.extort_deadline) : null,
      ttlSeconds: secondsTo(s.expires_at),
    })),
    onMe: onMe.map((s: DomainValue) => ({
      id: s.id, holder: s.holder_name, holderId: s.holder_character,
      kind: s.kind, kindName: secretKindOf(s.kind)?.name || s.kind,
      demand: Number(s.demand), deadlineSeconds: secondsTo(s.extort_deadline),
    })),
  };
}

export async function sweepSecrets(pool: DbPool) {
  const due = (await pool.query(
    `SELECT * FROM secrets WHERE extort_deadline IS NOT NULL AND extort_deadline <= now()`)).rows;
  for (const s of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mark = (await client.query(
        'SELECT * FROM characters WHERE account_id=$1 AND alive FOR UPDATE', [s.target_account])).rows[0];
      const row = (await client.query('SELECT * FROM secrets WHERE id=$1 FOR UPDATE', [s.id])).rows[0];
      if (!row || !row.extort_deadline || new Date(row.extort_deadline) > new Date()) { await client.query('ROLLBACK'); continue; }
      const markAcct = mark
        ? (await client.query('SELECT rat, npc_flag FROM account_persistent WHERE account_id=$1', [mark.account_id])).rows[0]
        : null;
      if (mark && sleepWindowActive(mark, markAcct)) {
        const deferUntil = new Date(new Date(mark.sleep_until).getTime() + 5 * 60 * 1000);
        const nextExpires = new Date(Math.max(new Date(row.expires_at).getTime(), deferUntil.getTime() + 60 * 1000));
        await client.query(
          'UPDATE secrets SET extort_deadline=$2, expires_at=$3 WHERE id=$1',
          [row.id, deferUntil, nextExpires],
        );
        await client.query('COMMIT');
        continue;
      }
      const k = secretKindOf(row.kind);
      if (mark && k && !witproActive(mark) && !rookieShielded(mark, markAcct)) {
        const nextExposure = Number(mark.heat_exposure || 0) + k.exposeHeat;
        const nextHeat = Math.min(100, Number(mark.heat || 0) + 20);
        const newlyIndicted = nextExposure >= LAW.INDICT_AT && !mark.indicted_at;
        await client.query(
          'UPDATE characters SET heat_exposure=$2, heat=$3, indicted_at=COALESCE(indicted_at, $4) WHERE id=$1',
          [mark.id, nextExposure, nextHeat, newlyIndicted ? new Date() : null],
        );
        await client.query(
          'UPDATE businesses SET scrutiny = CASE WHEN COALESCE(scrutiny, 0) + 15 > 100 THEN 100 ELSE COALESCE(scrutiny, 0) + 15 END WHERE character_id = $1',
          [mark.id],
        );
        if (newlyIndicted) {
          await notify(client, mark.id, 'indicted', { graceHours: Math.round(LAW.INDICT_GRACE_MS / 3600000) });
        }
        await notify(client, mark.id, 'exposed', { kind: k.name, by: 'the wire' });
        bus.emit('streets', { type: 'exposed', on: mark.name, kind: k.name });
      }
      await client.query('DELETE FROM secrets WHERE id=$1', [row.id]);
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[secrets] sweep', e.message); }
    finally { client.release(); }
  }
  await pool.query('DELETE FROM secrets WHERE expires_at <= now()');
  await pool.query(`DELETE FROM digs WHERE at < now() - interval '7 days'`); // row hygiene
}
