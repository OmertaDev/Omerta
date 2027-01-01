import type { DomainValue, PoolClientLike } from './types.ts';
// ── src/tax.js — THE EARLY-EXIT SURCHARGE (anti-dump, the value-creation pivot's third toll) ──
import { TAX, earlySellTaxBps, freshWindowMs } from './rules.ts';

const flo6 = (x: DomainValue) => Math.floor(x * 1e6) / 1e6;

export async function earlySurcharge(client: PoolClientLike, accountId: DomainValue, liquid: DomainValue, amount: DomainValue, now = Date.now()) {
  const bps = earlySellTaxBps(), win = freshWindowMs();
  const amt = Number(amount), bal = Number(liquid);
  if (!(bps > 0) || !(amt > 0) || !(win > 0)) return { surcharge: 0, freshSold: 0 };
  // Exclude externally deposited on-chain OMR principal ('omr:deposit') so bridging external OMR in
  // and withdrawing unused principal within 48h is not hit by the 50% anti-dump surcharge; newly
  // earned in-game OMR stays at the top of the LIFO stack and remains fully taxed.
  const rows = (await client.query(
    "SELECT amount, at FROM transactions WHERE account_id=$1 AND currency='omr' AND COALESCE(reason, '') <> 'omr:deposit' AND at > $2 ORDER BY at ASC",
    [accountId, new Date(now - win)])).rows;
  const netWindow = rows.reduce((a: DomainValue, r: DomainValue) => a + Number(r.amount), 0);
  const lots: DomainValue[] = [];
  const opening = Math.max(0, bal - netWindow);
  if (opening > 0) lots.push({ amount: opening, at: 0 }); // aged — surcharge-free
  for (const r of rows) {
    const a = Number(r.amount);
    if (a > 0) { lots.push({ amount: a, at: new Date(r.at).getTime() }); continue; }
    let debit = -a;
    while (debit > 0 && lots.length) {                      // LIFO: spends/exits consume the NEWEST first
      const last = lots[lots.length - 1];
      const take = Math.min(last.amount, debit);
      last.amount -= take; debit -= take;
      if (last.amount <= 1e-9) lots.pop();
    }
  }
  let held = lots.reduce((a: DomainValue, l: DomainValue) => a + l.amount, 0);
  while (held > bal + 1e-9 && lots.length) {
    const over = held - bal, take = Math.min(lots[0].amount, over);
    lots[0].amount -= take; held -= take;
    if (lots[0].amount <= 1e-9) lots.shift();
  }
  let toExit = amt, surcharge = 0, freshSold = 0;
  for (let i = lots.length - 1; i >= 0 && toExit > 0; i--) {
    const l = lots[i];
    const take = Math.min(l.amount, toExit);
    if (l.at > 0) {
      const age = Math.max(0, now - l.at);
      const rate = (bps / 10000) * Math.max(0, 1 - age / win);
      if (rate > 0) { surcharge += take * rate; freshSold += take; }
    }
    toExit -= take;
  }
  return { surcharge: flo6(surcharge), freshSold: flo6(freshSold) };
}

export async function creditTollBuckets(client: PoolClientLike, devCut: DomainValue, buyCut: DomainValue) {
  if (devCut > 0) await client.query('UPDATE dev_fund SET omr = omr + $1, lifetime = lifetime + $1 WHERE id=1', [devCut]);
  if (buyCut > 0) await client.query('UPDATE family_yield_pool SET balance = balance + $1, lifetime_funded = lifetime_funded + $1 WHERE id=1', [buyCut]);
}

export const splitToll = (toll: DomainValue) => {
  const devCut = flo6(Number(toll) * TAX.DEV_BPS / 10000);
  return { devCut, buyCut: Math.round((Number(toll) - devCut) * 1e6) / 1e6 };
};
