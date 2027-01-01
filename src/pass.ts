import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// THE LEDGER — the Season Pass reward track (design omerta-eth-store-design.md deferred item). A
import { GameError, ledger, deadlockToRetry } from './game.ts';
import { drainQueue, fundReserveInTx } from './chain.ts';
import { PASS, passClaimMs, passActive, passPrestigeOf, levelOf, assetEnergyCap, energyCapOf, ladderFx, coolLeft, coolWait, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';

const round6 = (x: DomainValue) => Math.round(x * 1e6) / 1e6;
const floor6 = (x: DomainValue) => {
  const n = Number(x || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const s = typeof x === 'string' && /^\d+(?:\.\d+)?$/.test(x.trim()) ? x.trim() : n.toFixed(12);
  const [whole, frac = ''] = s.split('.');
  return Number(`${whole}.${frac.slice(0, 6).padEnd(6, '0')}`);
};

const rewardText = (r: DomainValue) => {
  const bits: DomainValue[] = [];
  if (r.title) bits.push(`the title "${r.title}"`);
  if (r.respawnTokens) bits.push(`${r.respawnTokens} revive${r.respawnTokens > 1 ? 's' : ''}`);
  if (r.energy) bits.push('a full tank');
  if (r.omr) bits.push(`${r.omr} $OMR`);
  return bits.join(' + ');
};

export async function passBoard(pool: DbPool, accountId: DomainValue) {
  const a = (await pool.query(
    'SELECT pass_until, pass_tier, pass_at, pass_owed, pass_seasons FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  const now = Date.now();
  const active = passActive(a, now);
  const tier = Number(a.pass_tier || 0);
  const cd = a.pass_at ? Math.max(0, Math.ceil((new Date(a.pass_at).getTime() + passClaimMs() - now) / 1000)) : 0;
  const complete = tier >= PASS.TRACK.length;
  const poolBal = Number((await pool.query('SELECT balance FROM vig_prize_pool WHERE id=1')).rows[0]?.balance || 0);
  const seasons = Number(a.pass_seasons || 0);   // THE LEDGER PRESTIGE — lifetime tracks completed (Tier-4)
  const prIdx = passPrestigeOf(seasons);
  return {
    active, passSeconds: a.pass_until ? Math.max(0, Math.ceil((new Date(a.pass_until).getTime() - now) / 1000)) : 0,
    tier, of: PASS.TRACK.length, complete,
    claimable: active && !complete && cd === 0,
    cooldownSeconds: cd,
    track: PASS.TRACK.map((t: DomainValue, i: DomainValue) => ({ tier: t.tier, reward: rewardText(t.reward), claimed: i < tier, next: i === tier })),
    stipendPoolOmr: Math.round(poolBal * 100) / 100,
    stipendOwed: round6(Number(a.pass_owed || 0)), // accrued $OMR not yet paid (paid as the pool funds)
    seasons, prestigeRank: prIdx, prestigeName: PASS.PRESTIGE_RANKS[prIdx].name, // the Ledger prestige axis
    note: active ? null : 'Buy a Season Pass in the Store to unlock the Ledger track.',
  };
}

export async function claimPass(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming the Ledger from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No claiming the Ledger from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const a = h.acct;
  if (!passActive(a)) throw new GameError('no_pass', 'The Ledger is for pass holders — grab a Season Pass in the Store.');
  const tier = Number(a.pass_tier || 0);
  const entry = PASS.TRACK[tier]; // TRACK is 0-indexed: tier 0 claimed → next is TRACK[0]
  if (!entry) throw new GameError('complete', "You've claimed the whole Ledger this season.");
  const now = Date.now();
  const ledgerCool = coolLeft(new Date(a.pass_at).getTime() + passClaimMs(), now);
  if (ledgerCool)
    throw new GameError('cooldown', `Come back in ${coolWait(ledgerCool)} for the next mark on the Ledger.`, { cooldownSeconds: ledgerCool });
  const r = entry.reward, granted: DomainRow = {};
  if (r.title) { ch.title = r.title; granted.title = r.title; }                          // status (character title slot)
  if (r.respawnTokens) { a.respawn_tokens = Number(a.respawn_tokens || 0) + r.respawnTokens; granted.respawnTokens = r.respawnTokens; } // account (persistAccount commits)
  if (r.energy) {                                                                          // consumable (not §10.4)
    const maxE = energyCapOf(levelOf(Number(ch.respect)), assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(a, 'energy'));
    ch.energy = Math.max(Number(ch.energy || 0), maxE); granted.energy = ch.energy;
  }
  const owe = r.omr || 0, nt = tier + 1;
  await client.query('UPDATE account_persistent SET pass_tier=$2, pass_at=$3, pass_owed = pass_owed + $4 WHERE account_id=$1',
    [ch.account_id, nt, new Date(now), owe]);
  a.pass_tier = nt; a.pass_at = new Date(now); a.pass_owed = round6(Number(a.pass_owed || 0) + owe);
  await h.track(client, ch.account_id, 'pass_claim', { tier: nt, owe });
  return { ok: true, tier: nt, reward: rewardText(r), granted, stipendOwed: owe, owed: a.pass_owed, complete: nt >= PASS.TRACK.length };
}

export async function settlePassStipend(pool: DbPool, accountId: DomainValue) {
  const client = await pool.connect();
  let paid = 0;
  let owedAfter = 0;
  try {
    await client.query('BEGIN');
    // Canonical lock order: vig_prize_pool -> account_persistent (matching Vig.payPrizes) to prevent AB-BA deadlocks.
    const pp = (await client.query('SELECT balance FROM vig_prize_pool WHERE id=1 FOR UPDATE')).rows[0];
    const acct = (await client.query('SELECT pass_owed FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct) { await client.query('COMMIT'); return { paid: 0, owed: 0 }; }
    const owedExact = Number(acct.pass_owed || 0);
    const owed = floor6(acct.pass_owed);
    if (!(owed > 0)) { await client.query('COMMIT'); return { paid: 0, owed: round6(Math.max(0, owedExact)) }; }
    const poolAvail = floor6(pp?.balance);
    const pay = floor6(Math.min(owed, poolAvail));
    if (!(pay > 0)) { await client.query('COMMIT'); return { paid: 0, owed: round6(owedExact) }; } // nothing owed, or the pool is dry — try again when it funds
    const debitedPool = await client.query(
      'UPDATE vig_prize_pool SET balance = balance - $1, paid_total = paid_total + $1 WHERE id=1 AND balance >= $1',
      [pay],
    );
    if (!debitedPool.rowCount) { await client.query('COMMIT'); return { paid: 0, owed: round6(owedExact) }; }
    await client.query('UPDATE account_persistent SET omr = omr + $2, pass_owed = pass_owed - $2 WHERE account_id=$1', [accountId, pay]);
    await ledger(client, { accountId, currency: 'omr', amount: pay, reason: 'prize:omr' }); // backed below
    await fundReserveInTx(client, pay);
    await client.query('COMMIT');
    paid = pay;
    owedAfter = round6(Math.max(0, owedExact - pay));
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw deadlockToRetry(e); }
  finally { client.release(); }
  if (paid > 0) {
    try { await drainQueue(pool); } catch (e) { console.error('[settlePassStipend] drainQueue', e instanceof Error ? e.message : e); } // drain queued withdrawals once funded_omr commits
  }
  return { paid, owed: owedAfter };
}

export async function sweepPassStipends(pool: DbPool) {
  const rows = (await pool.query('SELECT account_id FROM account_persistent WHERE pass_owed > 0')).rows;
  let paid = 0;
  for (const r of rows) {
    try {
      paid = round6(paid + (await settlePassStipend(pool, r.account_id)).paid);
    } catch (e: DomainValue) {
      console.error('[sweepPassStipends]', r.account_id, e?.code || e?.message || e);
    }
  }
  return { paid, accounts: rows.length };
}
