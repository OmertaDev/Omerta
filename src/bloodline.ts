import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// ═══ FIVE PILLARS #5 — THE BLOODLINE (Fable legacy × EU4 succession) ═══
import { BLOODLINE, bloodlineEpithet, honorTierOf } from './rules.ts';
import { chooseBloodlineDoctrine, inscribeHeirloom, loadDynastyBloodlineMeta, unmaskVendetta } from './dynasty.ts';

export { chooseBloodlineDoctrine, inscribeHeirloom, unmaskVendetta };

export async function recordDeath(client: PoolClientLike, victim: CharacterRecord, { cause, level, kills, honor }: DomainValue) {
  await client.query(
    `INSERT INTO bloodline (account_id, generation, name, cause, level, kills, honor)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (account_id, generation) DO NOTHING`,
    [victim.account_id, Number(victim.generation), victim.name, cause || null,
     Number(level) || 1, Number(kills) || 0, Number(honor) || 0]);
}

const scoreOf = (gens: DomainValue) => gens.reduce((a: DomainValue, g: DomainValue) =>
  a + Number(g.level) * BLOODLINE.SCORE.LEVEL + Number(g.kills) * BLOODLINE.SCORE.KILL
    + Math.abs(Number(g.honor)) * BLOODLINE.SCORE.HONOR_ABS, 0);

const numeral = (n: DomainValue) => BLOODLINE.NUMERALS[n - 1] || String(n);

export async function bloodlineBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const gens = (await client.query(
    'SELECT * FROM bloodline WHERE account_id=$1 ORDER BY generation', [ch.account_id])).rows;
  const acct = h.acct || {};
  const meta = await loadDynastyBloodlineMeta(client, ch, acct);
  return {
    dynasty: acct.dynasty_name || null,
    steward: { name: ch.name, generation: Number(ch.generation), title: `${ch.name}, ${numeral(Number(ch.generation))} of the line`,
      honorTier: honorTierOf(ch.honor || 0).name },
    ancestors: gens.map((g: DomainValue) => ({
      generation: Number(g.generation),
      title: `${g.name}, ${numeral(Number(g.generation))} of the line`,
      epithet: bloodlineEpithet(g),
      cause: g.cause || 'the city took its due',
      level: Number(g.level), kills: Number(g.kills),
      honorTier: honorTierOf(g.honor).name,
      diedAt: g.died_at,
    })),
    score: scoreOf(gens),
    weights: BLOODLINE.SCORE,
    bloodlineDoctrine: meta.bloodlineDoctrine,
    availableDoctrines: meta.availableDoctrines,
    retiredElders: meta.retiredElders,
    heirloomProvenance: meta.heirloomProvenance,
    sealedVendettas: meta.sealedVendettas,
  };
}

export async function bloodlineLeaderboard(pool: DbPool) {
  const excluded = new Set((await pool.query('SELECT account_id FROM account_persistent WHERE agent_flag OR npc_flag')).rows.map((a: DomainValue) => a.account_id));
  const names = Object.fromEntries((await pool.query(
    'SELECT account_id, dynasty_name FROM account_persistent')).rows.map((a: DomainValue) => [a.account_id, a.dynasty_name]));
  const tally: DomainRow = {};
  for (const g of (await pool.query('SELECT account_id, generation, level, kills, honor FROM bloodline')).rows) {
    if (excluded.has(g.account_id)) continue;
    const t = tally[g.account_id] || (tally[g.account_id] = { score: 0, generations: 0 });
    t.score += Number(g.level) * BLOODLINE.SCORE.LEVEL + Number(g.kills) * BLOODLINE.SCORE.KILL
      + Math.abs(Number(g.honor)) * BLOODLINE.SCORE.HONOR_ABS;
    t.generations = Math.max(t.generations, Number(g.generation));
  }
  const top = Object.entries(tally).sort((a: DomainValue, b: DomainValue) => b[1].score - a[1].score).slice(0, 20);
  const out: DomainValue[] = [];
  for (const [accountId, t] of top) {
    const living = (await pool.query(
      'SELECT name, generation FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
    out.push({
      dynasty: names[accountId] || (living ? `the house of ${living.name}` : 'a fallen house'),
      steward: living ? `${living.name}, ${numeral(Number(living.generation))} of the line` : null,
      generations: t.generations + (living ? 1 : 0),
      score: t.score,
    });
  }
  return { houses: out };
}
