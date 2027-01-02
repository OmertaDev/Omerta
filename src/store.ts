import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// Store packages grant account entitlements. On-chain payments also book the ETH distributed
// in their receipts. Comps grant the entitlement without funding any revenue ledger.
import crypto from 'node:crypto';
import { formatEther, getAddress, keccak256, toBytes } from 'viem';
import { GameError, notify } from './game.ts';
import { STORE, PASS, PATRON, MAX_REVIVES_PER_SEASON, packageOf, RETIRED_PACKAGES, passActive, patronTierOf, patronTierName, passPrestigeOf, wireActive, wireTierOf, wireSubTier, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { spendOmr } from './vanity.ts'; // the audited $OMR till — gates the balance, debits in-memory, ledgers the burn
import { readPrimaryOracle } from './oracle.ts';

const uid = () => crypto.randomUUID();
const norm = (addr: DomainValue) => { try { return getAddress(addr); } catch { return null; } };
const positiveWei = (s: DomainValue) => { try { return BigInt(s ?? '0') > 0n; } catch { return false; } };
function canonicalWei(amountWei: DomainValue): string {
  if (amountWei === undefined || amountWei === null) return '0';
  if (typeof amountWei === 'bigint') {
    if (amountWei < 0n) throw new GameError('bad_amount', 'Payment amount must be a non-negative integer wei value.');
    return amountWei.toString();
  }
  if (typeof amountWei === 'number') {
    if (!Number.isSafeInteger(amountWei) || amountWei < 0)
      throw new GameError('bad_amount', 'Payment amount must be a non-negative integer wei value.');
    return String(amountWei);
  }
  if (typeof amountWei === 'string') {
    const trimmed = amountWei.trim();
    if (!/^\d+$/.test(trimmed))
      throw new GameError('bad_amount', 'Payment amount must be a non-negative integer wei string.');
    return BigInt(trimmed).toString();
  }
  throw new GameError('bad_amount', 'Payment amount must be a non-negative integer wei string.');
}
const round6 = (x: DomainValue) => Math.round(x * 1e6) / 1e6;
const laterMs = (a: DomainValue, b: DomainValue) => Math.max(a, b ? new Date(b).getTime() : 0);

// The route is identified by OmertaFees in the payment receipt. Only the QA ingest simulates a
// four-way payment. Compute in wei like FeeRevenueRouter and persist exact NUMERIC ETH mirrors.
function storeRevenueSplit(amountWei: DomainValue, routing: DomainValue) {
  const gross = BigInt(amountWei);
  if (!routing || gross <= 0n) throw new Error('Missing routing evidence or invalid Store payment amount');
  const { buyback, rwa, community } = STORE.SPLIT_BPS;
  const direct = routing.route === 'direct';
  const vig = direct ? BigInt(routing.toVig) : gross * BigInt(buyback) / 10000n;
  const treasury = direct ? 0n : gross * BigInt(rwa) / 10000n;
  const family = direct ? 0n : gross * BigInt(community) / 10000n;
  const dev = gross - vig - treasury - family;
  if (routing.route !== 'simulation' && (
    (!direct && !norm(routing.route)) || dev < 0n || vig < 0n ||
    BigInt(routing.toDev) !== dev || BigInt(routing.toVig) !== vig ||
    (!direct && (BigInt(routing.toTreasury) !== treasury || BigInt(routing.toCommunity) !== family))
  )) throw new Error('Store routing amounts differ from the payment policy');
  return { route: routing.route, dev: formatEther(dev), vig: formatEther(vig),
    treasury: formatEther(treasury), community: formatEther(family) };
}

async function bookStoreRevenue(client: PoolClientLike, nonce: DomainValue, amountWei: DomainValue, split: DomainValue) {
  const ref = String(nonce);
  const gross = formatEther(BigInt(amountWei));
  await client.query(
    "INSERT INTO vig_revenue (source, ref, kind, gross_eth, vig_eth) VALUES ('store',$1,'store',$2,$3)",
    [ref, gross, split.vig]);
  await client.query("INSERT INTO rwa_revenue (source, ref, rwa_eth) VALUES ('store',$1,$2)", [ref, split.treasury]);
  if (split.community !== '0')
    await client.query("INSERT INTO community_revenue (source, ref, currency, gross, amount) VALUES ('store',$1,'eth',$2,$3)",
      [ref, gross, split.community]);
}

// ── apply a SKU's grant to the account (headless — direct SQL, the fees.js no-clobber discipline) ──
async function grantPackage(client: PoolClientLike, accountId: DomainValue, sku: DomainValue, ref: DomainValue = null, real = false) {
  // A RETIRED sku still GRANTS here, and that asymmetry with the ingest is deliberate. This function
  // applies a payment that already exists — recorded before the retirement, or parked pre-link and
  // reconciled after it — so the money has moved and the buyer is owed what they bought. Refusing
  // would cancel a paid purchase AND crash sweepUncreditedStore for every other parked payment behind
  // it. What stops is buying it ANEW: recordStorePurchase and payPackagePlex both refuse.
  const pkg = packageOf(sku) || (typeof sku === 'string' && Object.hasOwn(RETIRED_PACKAGES, sku) ? RETIRED_PACKAGES[sku] : null);
  if (!pkg) throw new GameError('bad_sku', `Unknown package: ${sku}`);
  const g = pkg.grant || {};
  const now = Date.now();
  // Wave 27 #35: enforce global canonical lock order (characters -> account_persistent) BEFORE any account update,
  // and lock account_persistent FOR UPDATE so concurrent pass_until/pass_tier grants serialize cleanly.
  let wireChar: DomainValue = null;
  if (g.wireDays) {
    wireChar = (await client.query('SELECT id, wire_until, wire_tier FROM characters WHERE account_id=$1 AND alive FOR UPDATE', [accountId])).rows[0] || null;
  }
  const acctCur = (await client.query('SELECT pass_until, pass_tier FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0] || null;
  // THE PATRON PROGRAM (Tier-4): a REAL contribution (a txHash'd ETH purchase — never a comp) bumps the
  // lifetime patron_spent status meter by the SKU's ETH price. Direct SQL, OFF persistAccount's list.
  if (real && pkg.priceEth > 0) await client.query('UPDATE account_persistent SET patron_spent = patron_spent + $2 WHERE account_id=$1', [accountId, pkg.priceEth]);
  if (g.mintCredits) await client.query('UPDATE account_persistent SET mint_credits = mint_credits + $2 WHERE account_id=$1', [accountId, g.mintCredits]);
  if (g.respawnTokens) await client.query('UPDATE account_persistent SET respawn_tokens = respawn_tokens + $2 WHERE account_id=$1', [accountId, g.respawnTokens]);
  if (g.patron) await client.query('UPDATE account_persistent SET patron=true WHERE account_id=$1', [accountId]);
  if (g.cosmetic) {
    // account-level cosmetic UNLOCK (survives death). SELECT-then-INSERT (pg-mem ON CONFLICT unreliable);
    // a re-grant of an already-owned style is a no-op (the entitlement is boolean-owned, not stacked).
    if (!(await client.query('SELECT 1 FROM store_cosmetics WHERE account_id=$1 AND style=$2', [accountId, g.cosmetic])).rows[0])
      await client.query('INSERT INTO store_cosmetics (account_id, style) VALUES ($1,$2)', [accountId, g.cosmetic]);
  }
  if (g.cloudShiftDays) {
    const curShift = (await client.query('SELECT expires_at FROM agent_cloud_shifts WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    const until = new Date(laterMs(now, curShift?.expires_at) + g.cloudShiftDays * 86400000);
    if (curShift) {
      await client.query('UPDATE agent_cloud_shifts SET enabled=true, expires_at=$2, updated_at=now() WHERE account_id=$1', [accountId, until]);
    } else {
      await client.query('INSERT INTO agent_cloud_shifts (account_id, enabled, expires_at, updated_at) VALUES ($1, true, $2, now())', [accountId, until]);
    }
  }
  if (g.passDays) {
    const cur = acctCur;
    const wasActive = cur?.pass_until && new Date(cur.pass_until).getTime() > now;
    const completed = Number(cur?.pass_tier || 0) >= PASS.TRACK.length;
    const until = new Date(laterMs(now, cur?.pass_until) + g.passDays * 86400000);
    if (wasActive && !completed) {
      await client.query('UPDATE account_persistent SET pass_until=$2 WHERE account_id=$1', [accountId, until]);
    } else {
      await client.query('UPDATE account_persistent SET pass_until=$2, pass_tier=0, pass_at=NULL, pass_seasons=pass_seasons+$3 WHERE account_id=$1', [accountId, until, completed ? 1 : 0]);
    }
  }
  if (g.wireDays) {
    const targetTier = Number(g.wireTier || 1);
    if (wireChar) {
      const active = wireActive(wireChar, now);
      const curTier = active ? wireTierOf(wireChar, now) : 0;
      const addedMs = g.wireDays * 86400000;
      let until: Date;
      let nextTier: number;
      if (!active) {
        until = new Date(now + addedMs);
        nextTier = targetTier;
      } else if (curTier > targetTier) {
        const curSpec = wireSubTier(curTier);
        const targetSpec = wireSubTier(targetTier);
        const convertedAddMs = Math.floor(addedMs * (Number(targetSpec.omr || 0) / Math.max(1, Number(curSpec.omr || 1))));
        until = new Date(laterMs(now, wireChar.wire_until) + convertedAddMs);
        nextTier = curTier;
      } else if (curTier > 0 && curTier < targetTier) {
        const curSpec = wireSubTier(curTier);
        const targetSpec = wireSubTier(targetTier);
        const remMs = Math.max(0, new Date(wireChar.wire_until).getTime() - now);
        const convertedRemMs = Math.floor(remMs * (Number(curSpec.omr || 0) / Math.max(1, Number(targetSpec.omr || 1))));
        until = new Date(now + convertedRemMs + addedMs);
        nextTier = targetTier;
      } else {
        until = new Date(laterMs(now, wireChar.wire_until) + addedMs);
        nextTier = targetTier;
      }
      await client.query('UPDATE characters SET wire_until=$2, wire_tier=$3 WHERE id=$1', [wireChar.id, until, nextTier]);
    } else {
      await client.query('UPDATE account_persistent SET wire_pending_days = wire_pending_days + $2 WHERE account_id=$1', [accountId, g.wireDays]);
    }
  }
  await client.query('INSERT INTO store_grants (id, account_id, sku, ref) VALUES ($1,$2,$3,$4)', [uid(), accountId, sku, ref]);
  // tell the player their real-ETH purchase landed (offline-durable + live push); skip if no living street yet
  const liveCh = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (liveCh) await notify(client, liveCh.id, 'store_grant', { sku, name: pkg.name });
}

// Apply any parked Store Street-Wire window to a freshly-born character (audit — a wire bought while
// the account had no living character isn't dropped). Called at character creation; zeroes the parked
// days. Computed in JS (no pg-mem interval math). No §10.4 surface (an access window, not currency).
export async function claimPendingWire(client: PoolClientLike, accountId: DomainValue, characterId: DomainValue) {
  const ch: DomainValue = (await client.query('SELECT wire_until, wire_tier FROM characters WHERE id=$1 FOR UPDATE', [characterId])).rows[0];
  const a = (await client.query('SELECT wire_pending_days FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
  const days = Number(a?.wire_pending_days || 0);
  if (days <= 0) return 0;
  // Recover the highest wireTier from the parked store_grants covering these pending days (no schema change).
  const grantRows = (await client.query(
    'SELECT sku FROM store_grants WHERE account_id=$1 ORDER BY created_at DESC LIMIT 25',
    [accountId],
  )).rows;
  let pendingTier = 0;
  let coveredDays = 0;
  for (const gr of grantRows) {
    const pkg = packageOf(gr.sku) || (typeof gr.sku === 'string' && Object.hasOwn(RETIRED_PACKAGES, gr.sku) ? RETIRED_PACKAGES[gr.sku] : null);
    if (pkg?.grant?.wireDays) {
      pendingTier = Math.max(pendingTier, Number(pkg.grant.wireTier || 1));
      coveredDays += Number(pkg.grant.wireDays);
      if (coveredDays >= days) break;
    }
  }
  const now = Date.now();
  const active = ch ? wireActive(ch, now) : false;
  const curTier = active ? wireTierOf(ch, now) : 0;
  const nextTier = Math.max(curTier, pendingTier || 1);
  const until = new Date(laterMs(now, ch?.wire_until) + days * 86400000);
  await client.query('UPDATE characters SET wire_until=$2, wire_tier=$3 WHERE id=$1', [characterId, until, nextTier]);
  await client.query('UPDATE account_persistent SET wire_pending_days=0 WHERE account_id=$1', [accountId]);
  return days;
}

// ── the on-chain sku id convention (the StreetDeed tokenId precedent) ──
// OmertaFees.payForPackage takes a uint256 sku; the backend's skus are STRINGS. The numeric id is
// uint256(keccak256(bytes(skuString))) — deterministic, so there is NO registry to keep in lockstep:
// the Safe prices `skuChainId('revive_3')` and the watcher reverses it through this map. The map
// covers LIVE + RETIRED skus (a retired sku must resolve so the ingest can refuse it BY NAME with
// the cursor held — "unknown package" would be a lie about a package somebody paid for). An id that
// resolves to nothing is genuinely unknown → the ingest's bad_sku throw, same cursor-held posture.
export const skuChainId = (sku: DomainValue) => BigInt(keccak256(toBytes(String(sku)))).toString();
let SKU_BY_CHAIN_ID: DomainValue = null; // lazy: STORE.PACKAGES is a const, so the map never goes stale
export function skuFromChainId(id: DomainValue) {
  if (!SKU_BY_CHAIN_ID) {
    SKU_BY_CHAIN_ID = new Map();
    for (const s of [...STORE.PACKAGES.map((p: DomainValue) => p.sku), ...Object.keys(RETIRED_PACKAGES)])
      SKU_BY_CHAIN_ID.set(skuChainId(s), s);
  }
  return SKU_BY_CHAIN_ID.get(String(id)) || null;
}

// ── ingestion: record one on-chain Store purchase (the recordFeePayment twin) ──
// Idempotent on nonce: a re-delivered event (reorg / watcher restart) is a no-op. If the payer's
// wallet is already linked AND the payment carried value, the entitlement is granted now; else the
// row waits (account_id NULL, granted false) until reconcileStore runs at link.
export async function recordStorePurchase(pool: DbPool, { nonce, sku, payer, amountWei, txHash, routing }: DomainValue) {
  // A RETIRED sku throwing here is the RIGHT failure, not an oversight. This is the ingest, so a
  // throw rolls the transaction back and the watcher cursor does NOT advance — which is what we want
  // if real money ever arrives for a package we no longer sell: a human looks, rather than the game
  // silently keeping the ETH or silently granting a bound-bypassing credit.
  const retired = typeof sku === 'string' && Object.hasOwn(RETIRED_PACKAGES, sku) ? RETIRED_PACKAGES[sku] : null;
  if (!packageOf(sku)) throw new GameError(retired ? 'retired' : 'bad_sku',
    retired?.why || `Unknown package: ${sku}`);
  const addr = norm(payer);
  if (!addr) throw new GameError('bad_payer', 'Payer is not a valid EVM address.');
  const validNonceType = typeof nonce === 'number'
    || typeof nonce === 'bigint'
    || (typeof nonce === 'string' && nonce.trim() !== '');
  const n = validNonceType ? Number(nonce) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new GameError('bad_nonce', 'Bad payment nonce.');
  const weiStr = canonicalWei(amountWei);
  const split = txHash && positiveWei(weiStr) ? storeRevenueSplit(weiStr, routing) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // idempotency: the nonce PK rejects a re-delivered event. Rethrow anything but 23505 so the outer
    // handler rolls back and the watcher cursor does NOT advance past an unrecorded real-money payment
    // (the fees.js F1 discipline — never swallow a non-duplicate insert error as "duplicate").
    try {
      await client.query(
        'INSERT INTO store_payments (nonce, sku, payer_address, amount_wei, tx_hash, revenue_split) VALUES ($1,$2,$3,$4,$5,$6)',
        [n, sku, addr, weiStr, txHash || null, split && JSON.stringify(split)]);
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      if (e?.code === '23505') return { recorded: false, duplicate: true };
      throw e;
    }
    if (split) await bookStoreRevenue(client, n, weiStr, split);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('wallet_link:' || LOWER($1::text)))", [addr]);
    const acct = (await client.query('SELECT account_id FROM account_persistent WHERE lower(wallet_address)=lower($1)', [addr])).rows[0];
    let granted = false;
    if (acct) {
      const doGrant = positiveWei(weiStr);
      if (doGrant) await grantPackage(client, acct.account_id, sku, n, !!txHash); // real=!!txHash → patron_spent bumps only on real ETH
      await client.query('UPDATE store_payments SET account_id=$2, granted=$3 WHERE nonce=$1', [n, acct.account_id, doGrant]);
      granted = doGrant;
    }
    await client.query('COMMIT');
    return { recorded: true, granted, attributed: !!acct };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ── reconcile-at-link (the reconcileFees twin): grant any purchases this wallet made BEFORE it linked.
// CLAIM-then-grant atomically (UPDATE … WHERE NOT granted RETURNING) so exactly one txn wins each row —
// two concurrent links (or a link racing the watcher) can't both grant the same purchase. Case-
// insensitive address match (parity with the sweep's discovery join). ──
export async function reconcileStore(pool: DbPool, accountId: DomainValue, address: DomainValue) {
  const addr = norm(address);
  if (!addr) return { granted: 0 };
  const client = await pool.connect();
  let granted = 0;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('wallet_link:' || LOWER($1::text)))", [addr]);
    // Canonical lock order (characters -> account_persistent) BEFORE re-verifying wallet ownership
    // and claiming parked store_payments so concurrent wallet rotation cannot miscredit purchases.
    await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive FOR UPDATE', [accountId]);
    const acct = (await client.query('SELECT wallet_address FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct?.wallet_address || String(acct.wallet_address).toLowerCase() !== addr.toLowerCase()) {
      await client.query('ROLLBACK');
      return { granted: 0 };
    }
    const claimed = (await client.query(
      "UPDATE store_payments SET granted=true, account_id=$2 WHERE lower(payer_address)=lower($1) AND NOT granted AND amount_wei <> '0' RETURNING nonce, sku, amount_wei, tx_hash",
      [addr, accountId])).rows;
    for (const r of claimed) {
      // real=!!tx_hash — a pay-before-link REAL purchase still bumps patron_spent at reconcile (the risk
      // note: without SELECTing tx_hash here, the entitlement would credit but the patron meter would miss it).
      if (positiveWei(r.amount_wei)) { await grantPackage(client, accountId, r.sku, Number(r.nonce), !!r.tx_hash); granted++; }
    }
    await client.query('COMMIT');
    return { granted };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// Worker sweep (the link-vs-purchase TOCTOU twin of sweepUncreditedFees): re-run the reconcile for
// every ungranted purchase whose payer is a linked wallet. reconcileStore's claim-then-grant makes it
// race-safe + idempotent, so a purchase whose wallet linked in the same instant the row committed
// (event re-delivery is a nonce no-op) is still healed.
export async function sweepUncreditedStore(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT DISTINCT s.payer_address, a.account_id FROM store_payments s
       JOIN account_persistent a ON lower(a.wallet_address) = lower(s.payer_address)
      WHERE NOT s.granted AND s.amount_wei <> '0'`)).rows;
  let granted = 0;
  for (const r of rows) granted += (await reconcileStore(pool, r.account_id, r.payer_address)).granted;
  return { granted };
}

// ── PLEX-for-packages: pay a Store SKU from EARNED $OMR instead of ETH ──────────────────────────
// (founder-directed 2026-08-10, after the full retirement was pulled back to the mint alone: "maybe
// we over exaggerated on removing everything payable by OMR in Plex".)
//
// THE LINE IS THE BOUND, NOT THE DENOMINATION (see the same note in vig.js). A Store SKU is a
// consumable, an access window or cosmetic status — none of it gates anything, so which currency
// paid for it changes nothing about what it does. The one exception is absolute and is enforced
// below rather than remembered.
//
// The retirement's Store-specific argument was that a $OMR purchase routes around the four-way
// revenue split, and that half is TRUE: the four destinations get no wei today. What it left out is
// where the $OMR goes — since v3 step 2 `plex:%` is in `DESK.SINK_REASONS`, so it recycles onto the
// desk shelf and is sold for ETH at the daily auction. So the split is DEFERRED and re-routed
// through the desk, not skipped; and against that the rail buys the thing the post-v3 economy most
// lacks, which is a recurring reason to want the token at all.
//
// THE MINT IS THE EXCEPTION, and closing it is a real fix rather than a restoration. Before the full
// retirement, `payPlex('mint')` refused while the `made_man` SKU — which grants the same mint credit
// — was still PLEX-payable, so the ETH-only mint had a $OMR door standing open beside it. That is
// exactly the cheaper-rail hole the mint rule exists to prevent, routed around one layer up. No
// $OMR rail may produce a mint credit, checked on the GRANT rather than on the sku name so a new
// SKU cannot reopen it by being spelled differently.
//
// `made_man` itself is now RETIRED outright (see RETIRED_PACKAGES) — closing its $OMR door only to
// leave it selling the same credit for a hardcoded 0.01 ETH would have swapped a $OMR cheap-rail for
// an ETH one that did not move with MINT_TRANCHES. The grant guard below STAYS despite there no
// longer being a SKU that trips it: it is the wall, not the patch, and the whole point of checking
// the grant rather than the name is that it holds for a package nobody has written yet.
export async function plexPackageQuote(db: Queryable, sku: DomainValue) {
  const pkg = packageOf(sku);
  if (!pkg) return null;
  const floor = round6(pkg.priceEth * STORE.PLEX_FLOOR_OMR_PER_ETH);
  const reading = await readPrimaryOracle(db);
  const oracle = !reading.stale && reading.omrPerEth != null && Number.isFinite(reading.omrPerEth) && reading.omrPerEth > 0
    ? reading.omrPerEth
    : null;
  // defense-in-depth (audit LOW-1): a non-finite/≤0 oracle must never propagate NaN into the price → the spend → §10.4.
  if (oracle == null) return { sku, price: floor, oracle: null, source: null };
  const price = Math.max(floor, round6(pkg.priceEth * oracle * STORE.PLEX_PREMIUM_BPS / 10000));
  return { sku, price, oracle, source: reading.source };
}

export async function payPackagePlex(ch: CharacterRecord, sku: DomainValue, client: PoolClientLike, h: ActionContext) {
  const pkg = packageOf(sku);
  if (!pkg) {
    const retired = typeof sku === 'string' && Object.hasOwn(RETIRED_PACKAGES, sku) ? RETIRED_PACKAGES[sku] : null;
    throw new GameError(retired ? 'retired' : 'bad_sku', retired?.why || `Unknown package: ${sku}`);
  }
  if (jailed(ch)) throw new GameError('jailed', 'No buying store packages from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No buying store packages from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const g = pkg.grant || {}, now = Date.now();
  // GATE BEFORE THE BURN (walkthrough MED-1, the vig.js:116 precedent): a mint credit bought while
  // already made is DEAD (mintCharacter short-circuits on acct.minted, never spending it), and a pure
  // Patron's Ring re-buy is a no-op — refuse both so the player keeps their earned $OMR. (season_pass
  // still grants patron alongside pass days + revives, so it's never a no-op — don't gate it.)
  // THE MINT IS ETH ONLY, and this is the door beside it. `payPlex('mint')` has refused since the
  // mint-only pass, but a SKU whose grant includes a mint credit sold the same thing for $OMR one
  // layer up — the cheaper-rail hole the rule exists to close, routed around. Checked on the GRANT,
  // not the sku id, so a new package cannot reopen it by being spelled differently.
  if (g.mintCredits) throw new GameError('retired',
    'Anything that makes you is ETH only. Pay the fee on-chain, or earn the credit — the mission ladder grants one outright.');
  if (g.patron && !g.passDays && !g.mintCredits && !g.respawnTokens && h.acct?.patron)
    throw new GameError('patron', 'You already wear the ring.');
  // a cosmetic you already own would be a dead re-buy — refuse BEFORE the burn (the mint-credit precedent)
  if (g.cosmetic && (await client.query('SELECT 1 FROM store_cosmetics WHERE account_id=$1 AND style=$2', [ch.account_id, g.cosmetic])).rows[0])
    throw new GameError('owned', 'You already own that cosmetic style.');
  if (g.cloudShiftDays && (!h.acct?.agent_flag || h.acct?.npc_flag))
    throw new GameError('agent_only', 'Cloud Shift passes are for autonomous agent accounts.');
  if (g.wireDays) {
    const targetTier = Number(g.wireTier || 1);
    const active = wireActive(ch, now);
    const curTier = active ? wireTierOf(ch, now) : 0;
    if (active && curTier > targetTier) {
      throw new GameError('downgrade', 'You already hold a higher-tier Street Wire subscription — let it expire before stepping down.');
    }
  }
  const q: DomainValue = await plexPackageQuote(client, sku);
  // THE PATRON DISCOUNT (Tier-4) — a higher patron tier shaves plexDiscountBps off the PLEX price (the
  // DISCOUNTED $OMR is the number burned). SHIPS AT 0 (pure status) → q.price unchanged; the flagged lever.
  const spent0 = Number((await client.query('SELECT patron_spent FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.patron_spent || 0);
  const discBps = PATRON.TIERS[patronTierOf(spent0)]?.plexDiscountBps || 0;
  const floor = round6(pkg.priceEth * STORE.PLEX_FLOOR_OMR_PER_ETH);
  const price = Math.max(floor, round6(q.price * (10000 - discBps) / 10000)); // discounted, never below the PLEX floor
  if (Number(h.acct.omr) < price) throw new GameError('omr', `That runs ${price} $OMR at the current rate — earn it, or pay the ETH fee.`);
  await spendOmr(client, h, price, `plex:${sku}`); // gates h.acct.omr, debits in-memory, ledgers the burn (plex:% term)
  // PLEX is a REAL earned-$OMR contribution → bump the lifetime patron meter (direct SQL under the actor lock, off the persist list)
  if (pkg.priceEth > 0) await client.query('UPDATE account_persistent SET patron_spent = patron_spent + $2 WHERE account_id=$1', [ch.account_id, pkg.priceEth]);
  if (g.mintCredits) h.acct.mint_credits = Number(h.acct.mint_credits || 0) + g.mintCredits;         // persistAccount commits
  if (g.respawnTokens) h.acct.respawn_tokens = Number(h.acct.respawn_tokens || 0) + g.respawnTokens; // persistAccount commits
  if (g.patron) { await client.query('UPDATE account_persistent SET patron=true WHERE account_id=$1', [ch.account_id]); if (h.acct) h.acct.patron = true; }
  if (g.cosmetic) await client.query('INSERT INTO store_cosmetics (account_id, style) VALUES ($1,$2)', [ch.account_id, g.cosmetic]); // gated above → never a dup
  if (g.cloudShiftDays) {
    const curShift = (await client.query('SELECT expires_at FROM agent_cloud_shifts WHERE account_id=$1 FOR UPDATE', [ch.account_id])).rows[0];
    const until = new Date(laterMs(now, curShift?.expires_at) + g.cloudShiftDays * 86400000);
    if (curShift) {
      await client.query('UPDATE agent_cloud_shifts SET enabled=true, expires_at=$2, updated_at=now() WHERE account_id=$1', [ch.account_id, until]);
    } else {
      await client.query('INSERT INTO agent_cloud_shifts (account_id, enabled, expires_at, updated_at) VALUES ($1, true, $2, now())', [ch.account_id, until]);
    }
  }
  if (g.passDays) {
    const cur = (await client.query('SELECT pass_until, pass_tier FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0];
    const wasActive = cur?.pass_until && new Date(cur.pass_until).getTime() > now;
    const completed = Number(cur?.pass_tier || 0) >= PASS.TRACK.length; // THE LEDGER PRESTIGE: a finished track → +1 season
    const until = new Date(laterMs(now, cur?.pass_until) + g.passDays * 86400000);
    if (wasActive && !completed) {
      await client.query('UPDATE account_persistent SET pass_until=$2 WHERE account_id=$1', [ch.account_id, until]);
    } else {
      await client.query('UPDATE account_persistent SET pass_until=$2, pass_tier=0, pass_at=NULL, pass_seasons=pass_seasons+$3 WHERE account_id=$1', [ch.account_id, until, completed ? 1 : 0]);
    }
  }
  if (g.wireDays) {
    const targetTier = Number(g.wireTier || 1);
    const active = wireActive(ch, now);
    const curTier = active ? wireTierOf(ch, now) : 0;
    const addedMs = g.wireDays * 86400000;
    if (active && curTier > 0 && curTier < targetTier) {
      const curSpec = wireSubTier(curTier);
      const targetSpec = wireSubTier(targetTier);
      const remMs = Math.max(0, new Date(ch.wire_until).getTime() - now);
      const convertedRemMs = Math.floor(remMs * (Number(curSpec.omr || 0) / Math.max(1, Number(targetSpec.omr || 1))));
      ch.wire_until = new Date(now + convertedRemMs + addedMs); // persistCharacter commits
    } else {
      ch.wire_until = new Date(laterMs(now, ch.wire_until) + addedMs); // persistCharacter commits
    }
    await client.query('UPDATE characters SET wire_tier=$2 WHERE id=$1', [ch.id, targetTier]);
    ch.wire_tier = targetTier;
  }
  await client.query('INSERT INTO store_grants (id, account_id, sku, ref) VALUES ($1,$2,$3,NULL)', [uid(), ch.account_id, sku]);
  await h.track(client, ch.account_id, 'plex_package', { sku, omr: price });
  return { ok: true, sku, name: pkg.name, omrSpent: price };
}

// ── read model: the catalog + your live entitlements ──
export async function storeBoard(pool: DbPool, accountId: DomainValue) {
  const a = (await pool.query(
    'SELECT minted, mint_credits, respawn_tokens, season_revives_used, patron, pass_until, patron_spent, pass_seasons FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  const ch = (await pool.query('SELECT wire_until FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  const now = Date.now();
  const wireMs = ch?.wire_until ? new Date(ch.wire_until).getTime() : 0;
  const passMs = a.pass_until ? new Date(a.pass_until).getTime() : 0;
  const cosmetics = (await pool.query('SELECT style FROM store_cosmetics WHERE account_id=$1', [accountId])).rows.map((r: DomainValue) => r.style);
  const shiftRow = (await pool.query('SELECT enabled, expires_at FROM agent_cloud_shifts WHERE account_id=$1', [accountId]).catch(() => ({ rows: [] }))).rows[0] || null;
  const shiftMs = shiftRow?.enabled && shiftRow?.expires_at ? new Date(shiftRow.expires_at).getTime() : 0;
  // THE PATRON PROGRAM (Tier-4): the caller's backer standing + the (ship-at-0) PLEX discount.
  const spentEth = round6(Number(a.patron_spent || 0));
  const tierIdx = patronTierOf(spentEth);
  const discBps = PATRON.TIERS[tierIdx]?.plexDiscountBps || 0;
  const nextT = PATRON.TIERS[tierIdx + 1] || null;
  const seasons = Number(a.pass_seasons || 0);
  const prIdx = passPrestigeOf(seasons);
  const oracleReading = await readPrimaryOracle(pool);
  const oracle = !oracleReading.stale && oracleReading.omrPerEth != null && Number.isFinite(oracleReading.omrPerEth) && oracleReading.omrPerEth > 0
    ? oracleReading.omrPerEth
    : null;
  // `plexOmr: null` on a SKU is the POSITIVE claim that this one has a single rail and it is ETH —
  // which is now true of exactly one thing, anything that would MAKE you. Everything else quotes.
  const plexOf = (p: DomainValue) => {
    if (p.grant?.mintCredits) return null;               // the mint is ETH only — no $OMR price exists
    const floor = round6(p.priceEth * STORE.PLEX_FLOOR_OMR_PER_ETH);
    const raw = (oracle && Number.isFinite(oracle) && oracle > 0)
      ? Math.max(floor, round6(p.priceEth * oracle * STORE.PLEX_PREMIUM_BPS / 10000)) : floor;
    return Math.max(floor, round6(raw * (10000 - discBps) / 10000)); // patron-discounted, never below the floor
  };
  return {
    packages: STORE.PACKAGES.map((p: DomainValue) => ({ sku: p.sku, name: p.name, priceEth: p.priceEth, plexOmr: plexOf(p), grant: p.grant, blurb: p.blurb })),
    // A POSITIVE claim rather than a silent absence: a client with a card for a retired sku learns
    // where the thing went instead of finding it simply gone (the `plexOmr: null` / `emission:
    // {faucet: null}` shape). `where` is the route that now sells it.
    retired: Object.entries(RETIRED_PACKAGES).map(([sku, p]: DomainValue) => ({ sku, name: p.name, why: p.why, where: p.where })),
    split: STORE.SPLIT_BPS,
    owned: {
      minted: !!a.minted, mintCredits: Number(a.mint_credits || 0), respawnTokens: Number(a.respawn_tokens || 0),
      seasonRevivesUsed: Number(a.season_revives_used || 0), seasonRevivesCap: MAX_REVIVES_PER_SEASON,
      patron: !!a.patron,
      patronStanding: { spentEth, tier: tierIdx, tierName: PATRON.TIERS[tierIdx].name, plexDiscountBps: discBps,
        nextTier: nextT ? { name: nextT.name, minEth: nextT.minEth, delta: round6(nextT.minEth - spentEth) } : null },
      pass: { active: passActive(a, now), seconds: Math.max(0, Math.ceil((passMs - now) / 1000)),
        seasons, prestigeRank: prIdx, prestigeName: PASS.PRESTIGE_RANKS[prIdx].name },
      wire: { active: wireMs > now, seconds: Math.max(0, Math.ceil((wireMs - now) / 1000)) },
      cloudShift: { active: shiftMs > now, seconds: Math.max(0, Math.ceil((shiftMs - now) / 1000)) },
      cosmetics, // owned cosmetic unlocks (club decor + 27-Skill Grid seal frames)
    },
    catalogs: { patronTiers: PATRON.TIERS, prestigeRanks: PASS.PRESTIGE_RANKS },
    // real-money payments are on-chain (the OmertaFees paywall) — this endpoint is informational
    note: 'Purchases are made on-chain at the OmertaFees paywall; the watcher credits your account.',
  };
}

// ── THE BENEFACTORS + PATRON FAMILIES + THE HOUSE'S FAVOR (Store Tier-4) — all read-derived (zero writes).
// A full-scan of living non-agent accounts with patron_spent > 0 (the recruiter-board precedent; agents pay
// like anyone but are excluded from the status board, matching estates/collection — the founder-choice default).
// families aggregates a gang's roster spend in JS (the /gangs pg-mem precedent); favor is the top patron (crown). ──
export async function benefactorLeaderboard(pool: DbPool, limit = 25) {
  const rows = (await pool.query(
    `SELECT a.account_id, a.patron_spent, a.pass_seasons, c.name, g.name AS gang, g.tag
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE a.patron_spent > 0 AND NOT a.agent_flag AND NOT c.is_npc`)).rows;
  const patrons: DomainValue[] = []; const gangTally = new Map<string, DomainValue>();
  for (const r of rows) {
    const spentEth = round6(Number(r.patron_spent || 0));
    const seasons = Number(r.pass_seasons || 0);
    patrons.push({ steward: r.name, gang: r.gang || null, tag: r.tag || null, spentEth,
      tier: patronTierOf(spentEth), tierName: patronTierName(spentEth),
      seasons, prestige: passPrestigeOf(seasons), prestigeName: PASS.PRESTIGE_RANKS[passPrestigeOf(seasons)].name });
    if (r.gang) {
      const k = String(r.gang);
      let entry = gangTally.get(k);
      if (!entry) { entry = { name: r.gang, tag: r.tag || null, spentEth: 0, patrons: 0 }; gangTally.set(k, entry); }
      entry.spentEth += spentEth; entry.patrons += 1;
    }
  }
  patrons.sort((a: DomainValue, b: DomainValue) => b.spentEth - a.spentEth);
  const ranked = patrons.slice(0, limit).map((p: DomainValue, i: DomainValue) => ({ ...p, rank: i + 1, spentEth: round6(p.spentEth) }));
  const families = Array.from(gangTally.values()).map((g: DomainValue) => ({ ...g, spentEth: round6(g.spentEth) }))
    .sort((a: DomainValue, b: DomainValue) => b.spentEth - a.spentEth).slice(0, 15).map((g: DomainValue, i: DomainValue) => ({ ...g, rank: i + 1 }));
  return { patrons: ranked, families, favor: ranked[0] || null }; // favor = THE HOUSE'S FAVOR (the read-derived crown)
}

// Lifetime booked revenue across all receipt policies.
export async function revenueStatus(pool: DbPool) {
  const totals = (await pool.query(`
    SELECT COALESCE(SUM(gross_eth),0) gross, COALESCE(SUM(vig_eth),0) vig,
      (SELECT COALESCE(SUM(rwa_eth),0) FROM rwa_revenue WHERE source='store') treasury,
      (SELECT COALESCE(SUM(amount),0) FROM community_revenue WHERE source='store') community
    FROM vig_revenue WHERE source='store'`)).rows[0];
  const grossEth = round6(Number(totals.gross));
  const buybackEth = round6(Number(totals.vig));
  const rwaEth = round6(Number(totals.treasury));
  const communityEth = round6(Number(totals.community));
  const founderEth = round6(totals.gross - totals.vig - totals.treasury - totals.community);
  const bySku = (await pool.query(
    "SELECT sku, COUNT(*) n FROM store_payments WHERE granted AND amount_wei <> '0' GROUP BY sku")).rows.map((r: DomainValue) => ({ sku: r.sku, sold: Number(r.n) }));
  const pending = Number((await pool.query("SELECT COUNT(*) n FROM store_payments WHERE NOT granted AND amount_wei <> '0'")).rows[0].n);
  return {
    split: STORE.SPLIT_BPS,
    grossEth, founderEth, buybackEth, rwaEth, treasuryEth: rwaEth, communityEth,
    treasuryHolds: 'eth', // the stock layer is retired — this slice accumulates as ETH, it is not spent on units
    bySku, pendingLinks: pending,
  };
}
