// ═══ NAMED SOLDIERS with PERMADEATH (XCOM — omerta-marriage-soldiers-design.md, Drop B) ═══
// Recruited muscle with a rolled noir NAME + ONE trait. The assigned "second" assists three loops
// (crime / The Score / world raids — the assist TOUCHPOINTS live in game.js as soldierAssist/
// soldierResult, the advanceCampaignsInline one-way-import pattern), takes a cut, levels with jobs,
// gets INJURED on failures, and can DIE — permanently (the row stays as the memorial). Soldiers die
// with the street (estate-wiped). §10.4: `soldier:hire` is the one enumerated character_id'd cash
// SINK; the 5% cut is a pre-ledger shave (the crime faucet strictly shrinks — no new reason). All
// roster actions run single-party under withCharacter — soldier rows belong to the actor, so the
// char lock serializes everything (no second lock, no AB-BA surface).
import crypto from 'node:crypto';
import { GameError } from './game.js';
import { SOLDIERS, soldierLevelOf, soldierFxOf, soldierRankOf, commanderRankOf, rollSoldierName, usd } from './rules.js';

const uid = () => crypto.randomUUID();
const fit = (s) => s.alive && (!s.injured_until || new Date(s.injured_until) <= new Date());

export async function hireSoldier(ch, client, h) {
  const living = (await client.query(
    'SELECT COUNT(*) c FROM soldiers WHERE character_id=$1 AND alive', [ch.id])).rows[0];
  if (Number(living.c) >= SOLDIERS.MAX)
    throw new GameError('full', `You run ${SOLDIERS.MAX} soldiers, tops. Somebody has to go first.`);
  if (Number(ch.cash) < SOLDIERS.HIRE_COST)
    throw new GameError('cash', `Good muscle costs ${usd(SOLDIERS.HIRE_COST)} up front.`);
  ch.cash = Number(ch.cash) - SOLDIERS.HIRE_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -SOLDIERS.HIRE_COST, reason: 'soldier:hire' });
  const traits = Object.keys(SOLDIERS.TRAITS);
  const roll = Math.random();
  const trait = traits[Math.floor(roll * traits.length)];
  const name = rollSoldierName();
  const id = uid();
  await client.query(
    'INSERT INTO soldiers (id, character_id, name, trait) VALUES ($1,$2,$3,$4)', [id, ch.id, name, trait]);
  await h.rngLog(client, ch.id, 'soldier:hire', roll, `${name} — ${SOLDIERS.TRAITS[trait].name}`);
  return { ok: true, id, name, trait, traitName: SOLDIERS.TRAITS[trait].name,
    desc: SOLDIERS.TRAITS[trait].desc, cost: SOLDIERS.HIRE_COST };
}

// assign ONE soldier as your second ('job' duty) or as personal/front escort ('guard' duty)
export async function assignSoldier(ch, soldierId, client, opts = {}) {
  const s = (await client.query(
    'SELECT * FROM soldiers WHERE id=$1 AND character_id=$2 AND alive', [soldierId, ch.id])).rows[0];
  if (!s) throw new GameError('no_soldier', 'No such soldier on your payroll.');
  if (!fit(s)) throw new GameError('injured', `${s.name} is laid up — give it time.`);
  const duty = opts?.duty === 'guard' ? 'guard' : 'job';
  if (duty === 'guard') {
    if (s.on_job) await client.query('UPDATE soldiers SET on_job=false WHERE id=$1', [soldierId]);
    await client.query(
      `INSERT INTO soldier_guard_duties (actor_id, soldier_id, assigned_at) VALUES ($1,$2,now())
       ON CONFLICT (actor_id) DO UPDATE SET soldier_id=EXCLUDED.soldier_id, assigned_at=now()`,
      [String(ch.id), String(soldierId)],
    );
    return { ok: true, soldier: s.name, duty: 'guard', traitName: SOLDIERS.TRAITS[s.trait]?.name || s.trait,
      desc: SOLDIERS.TRAITS[s.trait]?.desc || '', cutBps: 0 };
  }
  await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1 AND soldier_id=$2', [String(ch.id), String(soldierId)]);
  await client.query('UPDATE soldiers SET on_job=false WHERE character_id=$1', [ch.id]);
  await client.query('UPDATE soldiers SET on_job=true WHERE id=$1', [soldierId]);
  return { ok: true, soldier: s.name, traitName: SOLDIERS.TRAITS[s.trait]?.name || s.trait,
    desc: SOLDIERS.TRAITS[s.trait]?.desc || '', cutBps: SOLDIERS.CUT_BPS };
}

export async function unassignSoldier(ch, client, opts = {}) {
  if (opts?.duty === 'guard') {
    const g = (await client.query('SELECT soldier_id FROM soldier_guard_duties WHERE actor_id=$1', [String(ch.id)])).rows[0];
    await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1', [String(ch.id)]);
    const s = g ? (await client.query('SELECT name FROM soldiers WHERE id=$1', [g.soldier_id])).rows[0] : null;
    return { ok: true, standDown: s?.name || null, duty: 'guard' };
  }
  const r = await client.query(
    'UPDATE soldiers SET on_job=false WHERE character_id=$1 AND on_job RETURNING name', [ch.id]);
  if (!r.rowCount) {
    const g = (await client.query('SELECT soldier_id FROM soldier_guard_duties WHERE actor_id=$1', [String(ch.id)])).rows[0];
    if (g) {
      await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1', [String(ch.id)]);
      const s = (await client.query('SELECT name FROM soldiers WHERE id=$1', [g.soldier_id])).rows[0];
      return { ok: true, standDown: s?.name || null };
    }
  }
  return { ok: true, standDown: r.rows[0]?.name || null };
}

// dismiss a LIVING soldier (free — they walk; the memorial keeps only the dead)
export async function dismissSoldier(ch, soldierId, client) {
  await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1 AND soldier_id=$2', [String(ch.id), String(soldierId)]);
  const r = await client.query(
    'DELETE FROM soldiers WHERE id=$1 AND character_id=$2 AND alive RETURNING name', [soldierId, ch.id]);
  if (!r.rowCount) throw new GameError('no_soldier', 'No such soldier on your payroll.');
  return { ok: true, soldierGone: r.rows[0].name };
}

export async function activeGuardSoldier(client, characterId) {
  const g = (await client.query('SELECT soldier_id FROM soldier_guard_duties WHERE actor_id=$1', [String(characterId)])).rows[0];
  if (!g) return null;
  const s = (await client.query('SELECT * FROM soldiers WHERE id=$1 AND character_id=$2 AND alive', [g.soldier_id, characterId])).rows[0];
  if (!s || !fit(s)) return null;
  return { id: s.id, name: s.name, trait: s.trait, xp: Number(s.xp || 0), level: soldierLevelOf(s.xp) };
}

export async function soldierBoard(ch, client, acct) {
  const rows = (await client.query(
    'SELECT * FROM soldiers WHERE character_id=$1 ORDER BY hired_at', [ch.id])).rows;
  const gRow = (await client.query('SELECT soldier_id FROM soldier_guard_duties WHERE actor_id=$1', [String(ch.id)])).rows[0];
  const guardId = gRow?.soldier_id || null;
  const now = Date.now();
  const led = Number(acct?.soldiers_led || 0);
  return {
    max: SOLDIERS.MAX, hireCost: SOLDIERS.HIRE_COST, cutBps: SOLDIERS.CUT_BPS,
    commander: { led, rank: commanderRankOf(led).name },
    roster: rows.filter((s) => s.alive).map((s) => ({
      id: s.id, name: s.name, trait: s.trait,
      traitName: SOLDIERS.TRAITS[s.trait]?.name || s.trait,
      desc: SOLDIERS.TRAITS[s.trait]?.desc || '',
      level: soldierLevelOf(s.xp), xp: Number(s.xp), rank: soldierRankOf(s.xp).name,
      onJob: s.on_job,
      onGuard: String(s.id) === String(guardId),
      duty: s.on_job ? 'job' : String(s.id) === String(guardId) ? 'guard' : 'none',
      injuredSeconds: s.injured_until && new Date(s.injured_until) > now
        ? Math.floor((new Date(s.injured_until) - now) / 1000) : 0,
    })),
    memorial: rows.filter((s) => !s.alive).map((s) => ({
      name: s.name, trait: SOLDIERS.TRAITS[s.trait]?.name || s.trait,
      level: soldierLevelOf(s.xp), rank: soldierRankOf(s.xp).name, cause: s.cause || 'a job gone wrong', diedAt: s.died_at,
    })),
  };
}

// THE COMMANDERS' BOARD (Tier-4) — the most decorated commanders by lifetime jobs led (agents excluded).
export async function commanderLeaderboard(pool) {
  const rows = (await pool.query(
    `SELECT c.name, ap.soldiers_led FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.soldiers_led > 0
      ORDER BY ap.soldiers_led DESC, c.name LIMIT 20`)).rows;
  return { commanders: rows.map((r, i) => ({ pos: i + 1, name: r.name, led: Number(r.soldiers_led),
    rank: commanderRankOf(r.soldiers_led).name })) };
}

export { soldierLevelOf, soldierFxOf };
