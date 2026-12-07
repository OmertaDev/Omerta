import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE COMMISSION (design: omerta-commission-design.md). The top-SEATS families by standing vote
import { GameError, bus, ledger } from './game.ts';
import { COMMISSION, COMMISSION_ORDINANCES, ordinanceOf, decreeOf, weekOf, dayOf, statesmanRankOf, TICKER_BALLOT, usd } from './rules.ts';
import { approvedStockTokenCatalog } from './stockcatalog.ts';

const bumpStatecraft = (client: PoolClientLike, accountId: DomainValue, n: DomainValue) =>
  client.query('UPDATE account_persistent SET statecraft = statecraft + $2 WHERE account_id=$1', [accountId, n]);

async function overrideWeightOf(db: Queryable, week: DomainValue) {
  const seats = await seatedGangs(db);
  const ov = new Set((await db.query('SELECT gang_id FROM commission_overrides WHERE week=$1', [week])).rows.map((r: DomainValue) => String(r.gang_id)));
  let w = 0;
  for (let i = 1; i < seats.length; i++) if (ov.has(String(seats[i].id))) w += (COMMISSION.SEATS - i); // exclude the head seat (i=0)
  return w;
}

export const commissionStandingOf = (
  tribute: DomainValue = 0,
  wars: DomainValue = 0,
  districts: DomainValue = 0,
  strongholds: DomainValue = 0,
) => {
  const t = Math.max(0, Number(tribute) || 0);
  const w = Math.max(0, Number(wars) || 0);
  const d = Math.max(0, Number(districts) || 0);
  const s = Math.max(0, Number(strongholds) || 0);
  const taperedTribute = t <= 250000 ? t : 250000 + Math.floor(Math.sqrt(t - 250000) * 500);
  return taperedTribute + 10000 * w + 40000 * d + 20000 * s;
};

export async function seatedGangs(db: Queryable) {
  const rows = (await db.query(
    `SELECT id, name, tag, season_tribute, season_wars,
            (season_tribute + 10000 * season_wars)::text AS raw_standing
       FROM gangs
      WHERE NOT npc_flag`,
  )).rows;
  const distRows = (await db.query(
    'SELECT holder_gang, COUNT(*) AS c FROM districts WHERE holder_gang IS NOT NULL GROUP BY holder_gang',
  )).rows;
  const sovRows = (await db.query(
    'SELECT gang_id, COUNT(*) AS c FROM sov_structures GROUP BY gang_id',
  )).rows;
  const distMap: Record<string, number> = Object.fromEntries(distRows.map((r: DomainValue) => [String(r.holder_gang), Number(r.c)]));
  const sovMap: Record<string, number> = Object.fromEntries(sovRows.map((r: DomainValue) => [String(r.gang_id), Number(r.c)]));
  return rows
    .map((r: DomainValue) => {
      const districts = distMap[String(r.id)] || 0;
      const strongholds = sovMap[String(r.id)] || 0;
      const rawStanding = String(r.raw_standing ?? '0').replace(/\..*$/, '');
      const standing = commissionStandingOf(r.season_tribute, r.season_wars, districts, strongholds);
      return {
        id: r.id,
        name: r.name,
        tag: r.tag,
        standing,
        rawStanding,
        districts,
        strongholds,
      };
    })
    .filter((r: DomainValue) => r.standing > 0 || BigInt(r.rawStanding || '0') > 0n)
    .sort((a: DomainValue, b: DomainValue) => {
      if (b.standing !== a.standing) return b.standing - a.standing;
      const rawA = BigInt(a.rawStanding || '0');
      const rawB = BigInt(b.rawStanding || '0');
      if (rawB !== rawA) return rawB > rawA ? 1 : -1;
      return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
    })
    .slice(0, COMMISSION.SEATS);
}

async function rankedBallots(db: Queryable, week: DomainValue) {
  const rows = (await db.query('SELECT gang_id, decree, standing FROM commission_votes WHERE week=$1', [week])).rows;
  return rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, decree: r.decree, standing: Number(r.standing) }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing || (a.gang_id < b.gang_id ? -1 : 1))
    .slice(0, COMMISSION.SEATS)
    .map((r: DomainValue, i: DomainValue) => ({ ...r, weight: COMMISSION.SEATS - i }));
}

export async function tallyWinner(db: Queryable, week: DomainValue) {
  let ballots = await rankedBallots(db, week);
  const proposed = new Set((await db.query('SELECT decree FROM commission_proposals WHERE week=$1', [week])).rows.map((r: DomainValue) => r.decree));
  if (proposed.size) ballots = ballots.filter((b: DomainValue) => proposed.has(b.decree));
  if (!ballots.length) return null;
  const tally: DomainRow = {};
  for (const b of ballots) tally[b.decree] = (tally[b.decree] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([decree, n]: DomainValue) => ({ decree, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null; // the Commission deadlocked
  return decreeOf(sorted[0].decree);
}

export async function activeDecree(db: Queryable, week = weekOf()) {
  const winner = await tallyWinner(db, week - 1);
  if (!winner) return null;
  if ((await db.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [week])).rows[0]) {
    if ((await overrideWeightOf(db, week)) < COMMISSION.OVERRIDE_WEIGHT) return null;
  }
  return winner;
}

async function ordinanceVotesTableExists(db: Queryable) {
  const row = (await db.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='commission_ordinance_votes'")).rows[0];
  return !!row;
}

async function rankedOrdinanceBallots(db: Queryable, week: DomainValue) {
  if (!(await ordinanceVotesTableExists(db))) return [];
  const rows = (await db.query(
    'SELECT gang_id, ordinance, standing FROM commission_ordinance_votes WHERE week=$1', [week])).rows;
  return rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ordinance: r.ordinance, standing: Number(r.standing) }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing || String(a.gang_id).localeCompare(String(b.gang_id)))
    .slice(0, COMMISSION.SEATS)
    .map((r: DomainValue, i: DomainValue) => ({ ...r, weight: COMMISSION.SEATS - i }));
}

async function tallyOrdinance(db: Queryable, week: DomainValue, { minTotalWeight = 1 }: DomainValue = {}) {
  const ballots = await rankedOrdinanceBallots(db, week);
  const totalWeight = ballots.reduce((s: DomainValue, b: DomainValue) => s + b.weight, 0);
  if (!ballots.length || totalWeight < minTotalWeight) return null;
  const tally: DomainRow = {};
  for (const b of ballots) tally[b.ordinance] = (tally[b.ordinance] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([ordinance, n]: DomainValue) => ({ ordinance, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null;
  return ordinanceOf(sorted[0].ordinance);
}

export async function activeOrdinance(db: Queryable, week = weekOf()) {
  const prior = await tallyOrdinance(db, week - 1);
  if (prior) return prior;
  return tallyOrdinance(db, week, { minTotalWeight: 6 });
}

export async function castOrdinanceVote(ch: CharacterRecord, ordinanceId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  const ord = ordinanceOf(ordinanceId);
  if (!ord) throw new GameError('bad_ordinance', 'No such city ordinance before the Commission.');
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0) {
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  }
  const standing = Number(seats[seatIdx].standing);
  const week = weekOf();
  const upd = await client.query(
    'UPDATE commission_ordinance_votes SET ordinance=$3, standing=$4, updated_at=now() WHERE week=$1 AND gang_id=$2',
    [week, h.owned.gangId, ord.id, standing],
  );
  if (!upd.rowCount) {
    await client.query(
      'INSERT INTO commission_ordinance_votes (week, gang_id, ordinance, standing) VALUES ($1,$2,$3,$4)',
      [week, h.owned.gangId, ord.id, standing],
    );
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'ordinance_vote', ordinance: ord.id });
  await h.track(client, ch.account_id, 'ordinance_vote', { ordinance: ord.id, week, standing });
  return {
    ok: true,
    week,
    ordinanceId: ord.id,
    name: ord.name,
    weight: COMMISSION.SEATS - seatIdx,
    takesEffectWeek: week + 1,
  };
}

export async function ordinanceBoard(pool: DbPool) {
  const week = weekOf();
  const ballots = await rankedOrdinanceBallots(pool, week);
  const provisional = Object.fromEntries(ballots.map((b: DomainValue) => [b.gang_id, b.weight]));
  const votes = (await pool.query(
    `SELECT v.ordinance, v.standing, v.gang_id, g.name, g.tag
       FROM commission_ordinance_votes v
       JOIN gangs g ON g.id = v.gang_id
      WHERE v.week=$1`,
    [week],
  )).rows;
  const active = await activeOrdinance(pool, week);
  return {
    week,
    active,
    catalog: COMMISSION_ORDINANCES,
    votes: votes.map((v: DomainValue) => ({
      family: v.name,
      tag: v.tag,
      ordinanceId: v.ordinance,
      name: ordinanceOf(v.ordinance)?.name || v.ordinance,
      standing: Number(v.standing),
      weight: provisional[v.gang_id] || 0,
    })),
    seatsCount: COMMISSION.SEATS,
  };
}

export async function castVote(ch: CharacterRecord, decreeId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  if (!decreeOf(decreeId)) throw new GameError('bad_decree', 'No such motion before the Commission.');
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const standing = Number(seats[seatIdx].standing);
  const week = weekOf();
  const upd = await client.query('UPDATE commission_votes SET decree=$3, standing=$4 WHERE week=$1 AND gang_id=$2',
    [week, h.owned.gangId, decreeId, standing]);
  if (!upd.rowCount) {
    try {
      await client.query('INSERT INTO commission_votes (week, gang_id, decree, standing) VALUES ($1,$2,$3,$4)',
        [week, h.owned.gangId, decreeId, standing]);
      await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_VOTE);
    } catch { throw new GameError('again', 'The family just spoke — cast again to change the vote.'); }
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'commission_vote', decree: decreeId });
  await h.track(client, ch.account_id, 'commission_vote', { decree: decreeId, week, standing });
  return { ok: true, week, decree: decreeId, weight: COMMISSION.SEATS - seatIdx, takesEffectWeek: week + 1 };
}

export async function proposeDecree(ch: CharacterRecord, decreeId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss moves a motion for the family.');
  if (!decreeOf(decreeId)) throw new GameError('bad_decree', 'No such motion before the Commission.');
  const seats = await seatedGangs(client);
  if (!seats.some((s: DomainValue) => s.id === h.owned.gangId))
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const week = weekOf();
  const deposit = COMMISSION.PROPOSAL_DEPOSIT;
  await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_PROPOSE);
  const g = (await client.query('SELECT id, treasury FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (Number(g.treasury) < deposit)
    throw new GameError('treasury', `A motion takes a ${usd(deposit)} deposit from the treasury.`);
  try {
    await client.query('INSERT INTO commission_proposals (week, gang_id, decree, deposit, proposer_account) VALUES ($1,$2,$3,$4,$5)',
      [week, h.owned.gangId, decreeId, deposit, ch.account_id]);
  } catch { throw new GameError('proposed', 'The family already has a motion on the table this week.'); }
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, deposit]);
  await h.ledger(client, { currency: 'cash', amount: -deposit, reason: 'commission:proposal', counterparty: h.owned.gangId });
  bus.emit('streets', { type: 'commission_proposal', family: seats.find((s: DomainValue) => s.id === h.owned.gangId)?.name, decree: decreeId, name: decreeOf(decreeId)?.name });
  await h.track(client, ch.account_id, 'commission_proposal', { decree: decreeId, week, deposit });
  return { ok: true, week, decree: decreeId, deposit, takesEffectWeek: week + 1 };
}

export async function settleProposals(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.week ?? weekOf();
  const dueWeeks = [...new Set((await pool.query(
    "SELECT week FROM commission_proposals WHERE status='open' AND week < $1", [now])).rows.map((r: DomainValue) => Number(r.week)))].sort();
  let refunded = 0, forfeited = 0;
  const enacted: DomainValue[] = []; // proposer accounts of motions that ENACTED — bonused POST-COMMIT (own-txn) below
  for (const week of dueWeeks) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const winner = await activeDecree(client, week + 1);
      const rows = (await client.query(
        "SELECT p.week, p.gang_id, p.decree, p.deposit, p.proposer_account FROM commission_proposals p WHERE p.status='open' AND p.week=$1", [week])).rows;
      const liveGang = new Set<DomainValue>();
      for (const gid of rows.map((r: DomainValue) => r.gang_id).sort())
        if ((await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0]) liveGang.add(gid);
      await client.query('SELECT 1 FROM street_tax WHERE id=1 FOR UPDATE');
      for (const p of rows) {
        const dep = Number(p.deposit);
        const won = liveGang.has(p.gang_id) && winner && p.decree === winner.id;
        if (won) {
          await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [p.gang_id, dep]);
          await ledger(client, { currency: 'cash', amount: dep, reason: 'commission:refund', counterparty: p.gang_id });
          if (p.proposer_account) enacted.push(p.proposer_account); // political capital, paid post-commit
          refunded++;
        } else {
          await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [dep]);
          await ledger(client, { currency: 'cash', amount: -dep, reason: 'commission:forfeit', counterparty: p.gang_id });
          forfeited++;
        }
        await client.query("UPDATE commission_proposals SET status=$3 WHERE week=$1 AND gang_id=$2",
          [p.week, p.gang_id, won ? 'refunded' : 'forfeited']);
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK'); console.error('[settleProposals]', week, e?.code || e?.message || e); }
    finally { client.release(); }
  }
  for (const acct of enacted) {
    try { await pool.query('UPDATE account_persistent SET statecraft = statecraft + $2 WHERE account_id=$1', [acct, COMMISSION.STATECRAFT_ENACTED]); }
    catch (e: DomainValue) { console.error('[settleProposals enacted]', acct, e?.message || e); }
  }
  return { refunded, forfeited };
}

export async function vetoDecree(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss') throw new GameError('rank', 'The veto is the boss chair speaking — nobody speaks for it.');
  const seats = await seatedGangs(client);
  if (!seats.length || seats[0].id !== h.owned.gangId)
    throw new GameError('head', 'Only the head of the table kills a decree.');
  const week = weekOf();
  if ((await client.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [week])).rows[0])
    throw new GameError('vetoed', 'The table already heard a veto this week.');
  const decree = await activeDecree(client, week);
  if (!decree) throw new GameError('no_decree', 'There is nothing in force to kill.');
  try {
    await client.query('INSERT INTO commission_vetoes (week, gang_id, decree) VALUES ($1,$2,$3)', [week, h.owned.gangId, decree.id]);
  } catch { throw new GameError('vetoed', 'The table already heard a veto this week.'); } // race loses cleanly on the week PK
  await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_VETO); // wielding the veto is political capital
  bus.emit('streets', { type: 'commission_veto', family: seats[0].name, decree: decree.id });
  await h.track(client, ch.account_id, 'commission_veto', { decree: decree.id, week });
  return { ok: true, vetoed: decree.id, name: decree.name, week };
}

export async function overrideVeto(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss moves the family to override.');
  const week = weekOf();
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  if (seatIdx === 0) throw new GameError('head', 'The head chair cast the veto — it cannot vote to override itself.');
  if (!(await client.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [week])).rows[0])
    throw new GameError('no_veto', 'There is no veto on the record to override.');
  try {
    await client.query('INSERT INTO commission_overrides (week, gang_id) VALUES ($1,$2)', [week, h.owned.gangId]);
  } catch { throw new GameError('again', 'The family has already moved to override this week.'); } // race loses cleanly on the PK
  await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_OVERRIDE);
  const weight = await overrideWeightOf(client, week);
  const restored = weight >= COMMISSION.OVERRIDE_WEIGHT;
  bus.emit('streets', { type: 'commission_override', family: seats[seatIdx].name, restored });
  await h.track(client, ch.account_id, 'commission_override', { week, weight, restored });
  return { ok: true, week, weight, need: COMMISSION.OVERRIDE_WEIGHT, restored };
}

export async function statesmenLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.statecraft, c.name FROM account_persistent a JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.statecraft > 0 AND NOT a.agent_flag AND NOT c.is_npc ORDER BY a.statecraft DESC LIMIT 25`)).rows;
  return { statesmen: rows.map((r: DomainValue) => ({ name: r.name, statecraft: Number(r.statecraft), rank: statesmanRankOf(r.statecraft).name })) };
}

async function chamberRecord(pool: DbPool) {
  const cur = weekOf();
  const out: DomainValue[] = [];
  for (let w = cur; w > cur - COMMISSION.RECORD_WEEKS && w > 0; w--) {
    const decree = await activeDecree(pool, w);
    const vetoed = !!(await pool.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [w])).rows[0];
    out.push({ week: w, decree: decree ? decree.id : null, name: decree ? decree.name : (vetoed ? 'Vetoed' : 'Deadlock'), vetoed });
  }
  return out;
}

export async function commissionBoard(pool: DbPool) {
  const week = weekOf();
  const seats = await seatedGangs(pool);
  const ballots = await rankedBallots(pool, week); // provisional — more casts may still land this week
  const votes = (await pool.query(
    `SELECT v.decree, v.standing, v.gang_id, g.name, g.tag FROM commission_votes v JOIN gangs g ON g.id = v.gang_id WHERE v.week=$1`, [week])).rows;
  const provisional = Object.fromEntries(ballots.map((b: DomainValue) => [b.gang_id, b.weight]));
  const decree = await activeDecree(pool, week);
  const ordinance = await activeOrdinance(pool, week);
  const vetoRow = (await pool.query(
    'SELECT x.decree, g.name FROM commission_vetoes x LEFT JOIN gangs g ON g.id = x.gang_id WHERE x.week=$1', [week])).rows[0] || null;
  const proposals = (await pool.query(
    `SELECT p.decree, p.deposit, g.name, g.tag FROM commission_proposals p LEFT JOIN gangs g ON g.id = p.gang_id
      WHERE p.week=$1 ORDER BY p.at`, [week])).rows
    .map((p: DomainValue) => ({ family: p.name || '(a family now dissolved)', tag: p.tag || null, decree: p.decree, deposit: Number(p.deposit) }));
  const ovWeight = vetoRow ? await overrideWeightOf(pool, week) : 0;
  const record = await chamberRecord(pool);
  const statesmenTop = (await statesmenLeaderboard(pool)).statesmen.slice(0, 5);
  const lapsesMs = (week + 1) * 7 * 86400000 - dayOf() * 86400000 - (Date.now() % 86400000);
  return {
    seats: seats.map((s: DomainValue, i: DomainValue) => ({ name: s.name, tag: s.tag, standing: Number(s.standing), weight: COMMISSION.SEATS - i })),
    votes: votes.map((v: DomainValue) => ({ family: v.name, tag: v.tag, decree: v.decree, standing: Number(v.standing),
      weight: provisional[v.gang_id] || 0 })), // public — politics is the content
    decree: decree ? { ...decree, lapsesSeconds: Math.max(0, Math.ceil(lapsesMs / 1000)) } : null,
    ordinance: ordinance ? { ...ordinance, lapsesSeconds: Math.max(0, Math.ceil(lapsesMs / 1000)) } : null,
    veto: vetoRow ? { family: vetoRow.name || '(a family now dissolved)', decree: vetoRow.decree } : null,
    override: vetoRow ? { weight: ovWeight, need: COMMISSION.OVERRIDE_WEIGHT, restored: ovWeight >= COMMISSION.OVERRIDE_WEIGHT } : null,
    proposals, proposalDeposit: COMMISSION.PROPOSAL_DEPOSIT,
    record, statesmenTop, statesmanRanks: COMMISSION.STATESMAN_RANKS,
    book: COMMISSION.DECREES, seatsCount: COMMISSION.SEATS, week,
  };
}

export async function castTickerVote(ch: CharacterRecord, ticker: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  const t = String(ticker || '').toUpperCase();
  const catalog = await approvedStockTokenCatalog(client);
  if (!catalog.tickers.length)
    throw new GameError('no_tickers', 'The approved Stock Token catalog is temporarily empty. No family pick can be recorded.');
  if (!catalog.tickers.includes(t))
    throw new GameError('bad_ticker', `The chamber buys from its approved list: ${catalog.tickers.join(', ')}.`);
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const standing = Number(seats[seatIdx].standing);
  const day = dayOf();
  const upd = await client.query('UPDATE commission_ticker_votes SET ticker=$3, standing=$4 WHERE day=$1 AND gang_id=$2',
    [day, h.owned.gangId, t, standing]);
  if (!upd.rowCount) {
    try {
      await client.query('INSERT INTO commission_ticker_votes (day, gang_id, ticker, standing) VALUES ($1,$2,$3,$4)',
        [day, h.owned.gangId, t, standing]);
    } catch { throw new GameError('again', 'The family just spoke — cast again to change the pick.'); }
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'ticker_vote', ticker: t });
  await h.track(client, ch.account_id, 'ticker_vote', { ticker: t, day, standing });
  return { ok: true, day, ticker: t, buysOnDay: day + 1 };
}

export async function tallyTickerDay(db: Queryable, day: DomainValue) {
  const rows = (await db.query('SELECT gang_id, ticker, standing FROM commission_ticker_votes WHERE day=$1', [day])).rows;
  const ranked = rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ticker: r.ticker, standing: Number(r.standing) }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing || (a.gang_id < b.gang_id ? -1 : 1))
    .slice(0, COMMISSION.SEATS)
    .map((r: DomainValue, i: DomainValue) => ({ ...r, weight: COMMISSION.SEATS - i }));
  if (!ranked.length) return null;
  const tally: DomainRow = {};
  for (const b of ranked) tally[b.ticker] = (tally[b.ticker] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([ticker, n]: DomainValue) => ({ ticker, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null; // the chamber deadlocked
  return { ticker: sorted[0].ticker, votes: ranked.length, weighted: sorted[0].n };
}

export async function sweepTickerBallot(pool: DbPool) {
  const day = dayOf() - 1;
  if (day < 0) return { resolved: false };
  if ((await pool.query('SELECT 1 FROM ticker_ballot_results WHERE day=$1', [day])).rows[0]) return { resolved: false };
  const everVoted = (await pool.query('SELECT 1 FROM commission_ticker_votes LIMIT 1')).rows[0];
  if (!everVoted) return { resolved: false };
  const won = await tallyTickerDay(pool, day);
  const catalog = await approvedStockTokenCatalog(pool);
  if (!catalog.defaultTicker) return { resolved: false, reason: 'no_tickers' };
  const chamberWon = !!won && catalog.tickers.includes(won.ticker);
  const ticker = chamberWon ? won.ticker : catalog.defaultTicker;
  try {
    await pool.query('INSERT INTO ticker_ballot_results (day, ticker, votes, weighted, decided_by) VALUES ($1,$2,$3,$4,$5)',
      [day, ticker, chamberWon ? won.votes : 0, chamberWon ? won.weighted : 0, chamberWon ? 'chamber' : 'default']);
  } catch { return { resolved: false }; } // a concurrent worker won the PK race — theirs is the record
  bus.emit('streets', { type: 'ticker_ballot', ticker, decidedBy: chamberWon ? 'chamber' : 'default', votes: chamberWon ? won.votes : 0 });
  return { resolved: true, day, ticker, decidedBy: chamberWon ? 'chamber' : 'default' };
}

export async function tickerBallotBoard(db: Queryable) {
  const day = dayOf();
  const catalog = await approvedStockTokenCatalog(db);
  const votes = (await db.query(
    `SELECT v.ticker, v.standing, g.name, g.tag FROM commission_ticker_votes v
       LEFT JOIN gangs g ON g.id = v.gang_id WHERE v.day=$1`, [day])).rows
    .map((r: DomainValue) => ({ ticker: r.ticker, family: r.name || '(a family now dissolved)', tag: r.tag || null, standing: Number(r.standing) }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing);
  const live = await tallyTickerDay(db, day);
  const last = (await db.query('SELECT day, ticker, decided_by FROM ticker_ballot_results ORDER BY day DESC LIMIT 1')).rows[0];
  return {
    day, tickers: catalog.tickers, defaultTicker: catalog.defaultTicker,
    candidates: catalog.assets,
    catalog: { source: catalog.source, chainId: catalog.chainId, registryAddress: catalog.registryAddress,
      syncedAt: catalog.syncedAt },
    votes, leading: live ? live.ticker : null,
    lastResult: last ? { day: Number(last.day), ticker: last.ticker, decidedBy: last.decided_by } : null,
    buying: false,
  };
}
