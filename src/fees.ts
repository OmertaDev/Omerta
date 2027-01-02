import type { DbPool, DomainValue, PoolClientLike } from './types.ts';
// §11 inbound fee ingestion — the entry (0.01 ETH mint) and revive-insurance (0.10 ETH
// respawn) fees. Players pay them ON-CHAIN to the OmertaFees contract, which forwards the
// mint ETH entirely to DEV_WALLET; respawn/reroll keep their configured split. This backend never custodies
// ETH and never mints in-game value from a fee. The worker's fee watcher observes the
// contract's MintFeePaid / RespawnFeePaid events and calls `recordFeePayment` here, which
// (idempotently) records the payment and credits the paying account an in-game entitlement:
//   • mint    → account.mint_credits +1   (spend via POST /v1/character/mint → account.minted)
//   • respawn → account.respawn_tokens +1 (auto-consumed on a killing blow, see social.js)
//   • reroll  → account.reroll_credits +1 (spend via POST /v1/character/reroll → re-roll the build)
//
// Isolation: this module writes only `fee_payments`, the four entitlement columns on
// `account_persistent` (minted / mint_credits / respawn_tokens / reroll_credits), and — on a
// reroll spend — the paying character's OWN stat columns (a total-conserved re-roll, no value
// moves). It writes ZERO rows to `transactions` — real ETH is out-of-band value, outside the
// §10.4 in-game conservation set (a re-roll only redistributes a fixed stat budget, no currency).
import { getAddress } from 'viem';
import crypto from 'node:crypto';
import { GameError, notify, deadlockToRetry } from './game.ts';
import { recordVigRevenue } from './vig.ts';
import { recordCommunityRevenue } from './community.ts';
import { CONSTANTS, rollStats, TREASURY, COMMUNITY } from './rules.ts';

const norm = (addr: DomainValue) => { try { return getAddress(addr); } catch { return null; } };
// A payment only grants an entitlement if it actually carried value — belt-and-suspenders
// against a zero/underpriced fee misconfig on-chain (the contract also enforces a >0 floor).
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

async function creditEntitlement(client: PoolClientLike, accountId: DomainValue, kind: DomainValue) {
  if (kind === 'mint') await client.query('UPDATE account_persistent SET mint_credits = mint_credits + 1 WHERE account_id=$1', [accountId]);
  else if (kind === 'respawn') await client.query('UPDATE account_persistent SET respawn_tokens = respawn_tokens + 1 WHERE account_id=$1', [accountId]);
  else if (kind === 'reroll') await client.query('UPDATE account_persistent SET reroll_credits = reroll_credits + 1 WHERE account_id=$1', [accountId]);
  else throw new GameError('bad_fee_kind', `Unknown fee kind: ${kind}`);
  // tell the player their real-ETH payment landed (offline-durable + live push); the paywall's
  // silent moment otherwise gives zero in-game acknowledgement. Skip if no living character yet.
  const ch = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (ch) await notify(client, ch.id, 'fee_credited', { kind });
}

// Record one on-chain payment. Idempotent on the contract nonce: a re-delivered event (reorg,
// watcher restart) is a no-op. If the payer's wallet is already linked, the entitlement is
// credited now; otherwise the row waits (account_id NULL) until `reconcileFees` runs at link.
export async function recordFeePayment(pool: DbPool, { nonce, kind, payer, amountWei, txHash, routing = null }: DomainValue) {
  if (kind !== 'mint' && kind !== 'respawn' && kind !== 'reroll') throw new GameError('bad_fee_kind', `Unknown fee kind: ${kind}`);
  const addr = norm(payer);
  if (!addr) throw new GameError('bad_payer', 'Payer is not a valid EVM address.');
  const validNonceType = typeof nonce === 'number'
    || typeof nonce === 'bigint'
    || (typeof nonce === 'string' && nonce.trim() !== '');
  const n = validNonceType ? Number(nonce) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new GameError('bad_nonce', 'Bad payment nonce.');
  const weiStr = canonicalWei(amountWei);
  const grossWei = BigInt(weiStr);
  const routed = Boolean(routing && routing.route && routing.route !== 'direct');
  let routedVigWei: bigint | null = null;
  let routedTreasuryWei: bigint | null = null;
  let routedCommunityWei: bigint | null = null;
  if (routing != null) {
    if (typeof routing !== 'object' || Array.isArray(routing)) {
      throw new GameError('bad_routing', 'Invalid fee routing metadata.');
    }
    const parseOptWei = (val: unknown): bigint | null => {
      if (val === undefined || val === null) return null;
      return BigInt(canonicalWei(val));
    };
    routedVigWei = parseOptWei(routing.toVig);
    routedTreasuryWei = parseOptWei(routing.toTreasury);
    routedCommunityWei = parseOptWei(routing.toCommunity);
    const routedDevWei = parseOptWei(routing.toDev);
    if (routed) {
      const splitSum = (routedVigWei ?? 0n) + (routedTreasuryWei ?? 0n) + (routedCommunityWei ?? 0n) + (routedDevWei ?? 0n);
      if (splitSum > grossWei) {
        throw new GameError('bad_routing', 'Fee routing splits exceed gross payment amount.');
      }
      if (routedDevWei !== null && splitSum !== grossWei) {
        throw new GameError('bad_routing', 'Fee routing splits do not sum to gross payment amount.');
      }
    } else {
      if ((routedTreasuryWei ?? 0n) > 0n || (routedCommunityWei ?? 0n) > 0n) {
        throw new GameError('bad_routing', 'Direct fee routing cannot include treasury or community legs.');
      }
      const directSum = (routedVigWei ?? 0n) + (routedDevWei ?? 0n);
      if (directSum > grossWei) {
        throw new GameError('bad_routing', 'Fee routing splits exceed gross payment amount.');
      }
      if (routedVigWei !== null && routedDevWei !== null && directSum !== grossWei) {
        throw new GameError('bad_routing', 'Direct fee routing splits do not sum to gross payment amount.');
      }
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // idempotency: the nonce PK rejects a re-delivered event. Try the insert; a duplicate
    // key (23505) means we've already processed this payment — roll back and report it.
    // AUDIT (fee lens F1): swallow ONLY the true duplicate. A bare catch absorbed EVERY insert
    // error (timeout, serialization failure, a future constraint) as "duplicate", returned
    // normally, and let the watcher advance its cursor past a real-money payment that was never
    // recorded — an unrecoverable lost fee. Rethrow anything but 23505 so the outer handler rolls
    // back and the cursor does NOT advance (the block window re-scans idempotently next tick).
    try {
      await client.query(
        'INSERT INTO fee_payments (nonce, kind, payer_address, amount_wei, tx_hash, mint_dev_only) VALUES ($1,$2,$3,$4,$5,$6)',
        [n, kind, addr, weiStr, txHash || null, kind === 'mint']);
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      if (e?.code === '23505') return { recorded: false, duplicate: true };
      throw e;
    }
    // Character mint fees are 100% DEV_WALLET (2026-09-08 allocation amendment).
    // Other fees retain their configured revenue shares. Booked
    // ONLY for a REAL on-chain payment (one carrying a txHash from the observed FeePaid event) — the
    // store.js/bonds.js precedent (AUDIT-full-system-v2 D-MED2). A comp / manual QA record with no
    // txHash grants the entitlement but injects ZERO Vig revenue — else it would fabricate real-ETH
    // "revenue" that runVigBuyback (which sums vig_revenue with no source filter) would spend,
    // unbacking the withdrawal reserve, invisible to runVigInvariants.
    const weiToEth6 = (v: DomainValue) => {
      try { return Math.round(Number(BigInt(v ?? '0')) / 1e18 * 1e6) / 1e6; } catch { return 0; }
    };
    if (txHash && kind !== 'mint') {
      if (routed && routedVigWei !== null) {
        const vigEth = weiToEth6(routedVigWei);
        if (vigEth > 0 && !(await client.query("SELECT 1 FROM vig_revenue WHERE source='fee' AND ref=$1", [String(n)])).rows[0]) {
          await client.query(
            "INSERT INTO vig_revenue (source, ref, kind, gross_eth, vig_eth) VALUES ('fee',$1,$2,$3,$4)",
            [String(n), kind, weiToEth6(weiStr), vigEth],
          );
        }
      } else {
        await recordVigRevenue(client, { source: 'fee', ref: n, kind, amountWei: weiStr });
      }
    }
    // THE FLOAT (omerta-rwa-float-design.md): a FEE_RWA_BPS slice of the same real payment funds the
    // treasury slice is earmarked from the non-mint developer remainder. When OmertaFees routes via
    // nonMintRouter (RevenueRouted), book the exact on-chain router allocations so community_revenue
    // and rwa_revenue never drift from actual ETH routed.
    if (txHash && kind !== 'mint') {
      let grossEth = 0;
      try { grossEth = Number(BigInt(weiStr)) / 1e18; } catch { grossEth = 0; }
      const rwaEth = routed && routedTreasuryWei !== null
        ? weiToEth6(routedTreasuryWei)
        : Math.round(grossEth * TREASURY.FEE_TREASURY_BPS() / 10000 * 1e6) / 1e6;
      if (rwaEth > 0 && !(await client.query(
        "SELECT 1 FROM rwa_revenue WHERE source='fee' AND ref=$1", [String(n)])).rows[0])
        await client.query("INSERT INTO rwa_revenue (source, ref, rwa_eth) VALUES ('fee',$1,$2)", [String(n), rwaEth]);
      const commEth = routed && routedCommunityWei !== null
        ? weiToEth6(routedCommunityWei)
        : Math.round(grossEth * COMMUNITY.FEE_BPS() / 10000 * 1e6) / 1e6;
      if (commEth > 0)
        await recordCommunityRevenue(client, { source: 'fee', ref: String(n), currency: 'eth', gross: grossEth, amount: commEth });
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('wallet_link:' || LOWER($1::text)))", [addr]);
    const acct = (await client.query('SELECT account_id FROM account_persistent WHERE lower(wallet_address)=lower($1) FOR UPDATE', [addr])).rows[0];
    let credited = false;
    if (acct) {
      // attribute now; only GRANT the entitlement when the payment carried value
      const grant = positiveWei(weiStr);
      if (grant) await creditEntitlement(client, acct.account_id, kind);
      await client.query('UPDATE fee_payments SET account_id=$2, credited=$3 WHERE nonce=$1', [n, acct.account_id, grant]);
      credited = grant;
    }
    await client.query('COMMIT');
    return { recorded: true, credited, attributed: !!acct };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// Worker sweep (audit: link-vs-fee TOCTOU): a fee whose wallet links in the same instant the fee
// row commits can land uncredited with NO later trigger — event re-delivery is a nonce no-op and
// the player only re-heals by re-running SIWE. Periodically re-run the reconcile for every
// uncredited payment whose payer is a linked wallet; reconcileFees's claim-then-credit makes the
// sweep race-safe and idempotent.
export async function sweepUncreditedFees(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT DISTINCT f.payer_address, a.account_id FROM fee_payments f
       JOIN account_persistent a ON lower(a.wallet_address) = lower(f.payer_address)
      WHERE NOT f.credited AND f.amount_wei <> '0'`)).rows;
  let credited = 0;
  for (const r of rows) credited += (await reconcileFees(pool, r.account_id, r.payer_address)).credited;
  return { credited };
}

// Called right after a wallet links (SIWE): sweep any payments this wallet made BEFORE it was
// linked and grant the entitlements now. Each becomes credited exactly once (the flag guards it).
export async function reconcileFees(pool: DbPool, accountId: DomainValue, address: DomainValue) {
  const addr = norm(address);
  if (!addr) return { credited: 0 };
  const client = await pool.connect();
  let credited = 0;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('wallet_link:' || LOWER($1::text)))", [addr]);
    const acct = (await client.query('SELECT wallet_address FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct?.wallet_address || String(acct.wallet_address).toLowerCase() !== addr.toLowerCase()) {
      await client.query('ROLLBACK');
      return { credited: 0 };
    }
    // CLAIM-then-credit, atomically: the guarded UPDATE ... WHERE NOT credited RETURNING lets
    // exactly one transaction win each row. Two concurrent links (or a link racing the watcher)
    // can no longer both see the same uncredited row and each grant a token — the loser's UPDATE
    // matches zero rows. (Prior SELECT-then-credit double-credited one on-chain fee into N tokens.)
    // AUDIT (fee lens F4): match case-INSENSITIVELY, exactly like sweepUncreditedFees's JOIN. Both
    // sides store checksummed addresses today (so this is behaviour-preserving), but an exact-case
    // predicate here against a case-insensitive discovery join was a fragile coupling: any future
    // path storing a differently-cased address would make the row forever uncreditable AND make the
    // sweep re-select it every cycle (a busy no-op). lower()=lower() closes that.
    const claimed = (await client.query(
      "UPDATE fee_payments SET credited=true, account_id=$2 WHERE lower(payer_address)=lower($1) AND NOT credited AND amount_wei <> '0' RETURNING kind, amount_wei",
      [addr, accountId])).rows;
    for (const r of claimed) {
      if (positiveWei(r.amount_wei)) { await creditEntitlement(client, accountId, r.kind); credited++; }
    }
    await client.query('COMMIT');
    return { credited };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// Spend one mint credit to "mint" the account's living street — the two-tier upgrade from a
// free trial character to a permanent, withdrawal-eligible one. Idempotent: an already-minted
// account is a no-op (never burns a second credit). account-level `minted` is the gate truth;
// the living character's `minted` mirror is for the view + the fiction (a "made" man).
export async function mintCharacter(pool: DbPool, accountId: DomainValue) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // lock the CHARACTER row first, then the account — the canonical characters→accounts order
    // (matching withCharacter + rerollCharacter), so mint can't AB-BA against any of them; the rare
    // residual still maps to a clean retryable `contention` via deadlockToRetry below. A character
    // exists before minting; if there's no living street, minting is a no-op-with-error either branch.
    const ch = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive FOR UPDATE', [accountId])).rows[0];
    const acct = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct) throw new GameError('no_account', 'No such account.');
    if (acct.minted) {
      if (ch) await client.query('UPDATE characters SET minted=true WHERE id=$1', [ch.id]);
      await client.query('COMMIT');
      return { minted: true, alreadyMinted: true };
    }
    if (Number(acct.mint_credits) < 1)
      throw new GameError('no_mint_credit', 'You need a mint credit first — pull the Dockside Heist on the mission ladder (free), or buy one with ETH or earned $OMR.');
    if (!ch) throw new GameError('no_character', 'Create a character first, then mint it.');
    await client.query('UPDATE account_persistent SET minted=true, mint_credits = mint_credits - 1 WHERE account_id=$1', [accountId]);
    await client.query('UPDATE characters SET minted=true WHERE id=$1', [ch.id]);
    await notify(client, ch.id, 'made', {}); // a made man — the street is permanent now
    await client.query('COMMIT');
    return { minted: true };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw deadlockToRetry(e); }
  finally { client.release(); }
}

// Spend one reroll credit (a paid 0.01 ETH re-roll) to RE-ROLL the living character's build. The
// roll is total-conserved (same fixed budget, new shape — no power creep, no §10.4 surface: no
// currency moves) and server-authoritative + rng_audit'd. Infinitely repeatable — each re-roll
// consumes one paid credit. The CHARACTER row is locked first (the canonical characters→accounts
// order, matching withCharacter) so a double-submit can't spend two credits on one intent and a
// concurrent action can't clobber the new build. The rare AB-BA vs mintCharacter (account→character,
// once-ever) surfaces as a clean retryable `contention` via deadlockToRetry rather than a raw 500.
export async function rerollCharacter(pool: DbPool, accountId: DomainValue) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // lock the CHARACTER row first, then the account — the canonical characters→accounts order (a
    // concurrent withCharacter action locks the character too, so the re-roll serializes with it and
    // no persist can clobber the new build, and there's no AB-BA vs the standard lock order).
    const ch = (await client.query('SELECT id, muscle, cunning, speed, forged FROM characters WHERE account_id=$1 AND alive FOR UPDATE', [accountId])).rows[0];
    if (!ch) throw new GameError('no_character', 'Create a character first.');
    const acct = (await client.query('SELECT reroll_credits FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct) throw new GameError('no_account', 'No such account.');
    if (Number(acct.reroll_credits) < 1)
      throw new GameError('no_reroll_credit', 'Pay the 0.01 ETH re-roll fee on-chain first, then re-roll your build.');
    // Preserve gym-trained stat points while stripping any wallet-forge bonus/budget perk when replacing a forged build.
    const currentTotal = Number(ch.muscle || 0) + Number(ch.cunning || 0) + Number(ch.speed || 0);
    let forgeExtra = 0;
    if (ch.forged && ch.forged !== 'unknown') {
      const aud = (await client.query(
        "SELECT outcome FROM rng_audit WHERE character_id=$1 AND action='wallet_forge' ORDER BY at DESC LIMIT 1",
        [ch.id],
      )).rows[0];
      const m = aud ? /^[^+]+\+(\d+)\+b(\d+)\b/.exec(String(aud.outcome || '')) : null;
      if (m) {
        forgeExtra = Number(m[1]) + Number(m[2]);
      } else {
        const wr = (await client.query(
          'SELECT bonus, budget FROM wallet_rolls WHERE account_id=$1 AND archetype=$2 ORDER BY created_at DESC LIMIT 1',
          [accountId, ch.forged],
        )).rows[0];
        if (wr) forgeExtra = Number(wr.bonus || 0) + Number(wr.budget || 0);
      }
    }
    const targetTotal = Math.max(CONSTANTS.CREATE_STAT_TOTAL, currentTotal - forgeExtra);
    const st = rollStats();
    let extra = targetTotal - CONSTANTS.CREATE_STAT_TOTAL;
    const statKeys = ['muscle', 'cunning', 'speed'] as const;
    while (extra-- > 0) st[statKeys[Math.floor(Math.random() * statKeys.length)]] += 1;
    await client.query('UPDATE account_persistent SET reroll_credits = reroll_credits - 1 WHERE account_id=$1', [accountId]);
    // a re-roll REPLACES the build — a wallet-forged archetype (and its bonus) goes with it, so the
    // sheet can never claim a forge over a build the forge did not cast (the stale-promise class)
    await client.query('UPDATE characters SET muscle=$2, cunning=$3, speed=$4, forged=NULL WHERE id=$1', [ch.id, st.muscle, st.cunning, st.speed]);
    await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,$4,$5)',
      [crypto.randomUUID(), ch.id, 'reroll_stats', Math.random(), `${st.muscle}/${st.cunning}/${st.speed}`]);
    await notify(client, ch.id, 'rerolled', st);
    await client.query('COMMIT');
    // SAY WHAT IT COST. A re-roll consumes a paid credit — the 0.01 ETH on-chain fee, which the
    // refusal one call earlier names — and neither the reply nor the line mentioned it. Its own
    // sibling on the SAME credit (walletforge.js `spentCredit`) has said so since it shipped.
    return { rerolled: true, stats: st, spentCredit: true, creditsLeft: Number(acct.reroll_credits) - 1 };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw deadlockToRetry(e); }
  finally { client.release(); }
}

export async function feeStatus(pool: DbPool, accountId: DomainValue) {
  const a = (await pool.query('SELECT minted, mint_credits, respawn_tokens, reroll_credits FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  return { minted: !!a.minted, mintCredits: Number(a.mint_credits || 0), respawnTokens: Number(a.respawn_tokens || 0), rerollCredits: Number(a.reroll_credits || 0) };
}
