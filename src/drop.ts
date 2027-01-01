import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ── THE COMMUNITY DROP — G-3's claim rail (D1 variant b: in-game credit via SIWE) ──
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { PROVENANCE, wardOf } from './rules.ts';
import { isSolAddress, verifySolSig, normalizeWallet } from './sol.ts';
import { exactDecimalAdd } from './vanity.ts';

const num = (v: DomainValue) => Number(v || 0);
function parseStrictFiniteNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}
const isWallet = (w: DomainValue) => /^0x[0-9a-f]{40}$/.test(w);

const state = async (client: Queryable) =>
  (await client.query('SELECT opens_at, closes_at FROM drop_state WHERE id=1')).rows[0] || {};
const windowOf = (st: DomainValue, now = Date.now()) => {
  const opens = st.opens_at ? new Date(st.opens_at).getTime() : null;
  const closes = st.closes_at ? new Date(st.closes_at).getTime() : null;
  const announced = opens != null && closes != null;
  return { announced, opens, closes, open: announced && now >= opens && now < closes };
};
const parseCommunities = (s: DomainValue) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

// ── THE SHUT WINDOW SPEAKS THREE WAYS, NOT ONE (the ONE core — both claim legs throw through this,
const humanWait = (s: DomainValue) => (s >= 86400 ? `${Math.ceil(s / 86400)}d`
  : s >= 3600 ? `${Math.ceil(s / 3600)}h` : `${Math.max(1, Math.ceil(s / 60))}m`);
function assertWindowOpen(w: DomainValue, now = Date.now()) {
  if (w.open) return;
  if (!w.announced) throw new GameError('closed', 'No community drop is open.');
  if (w.opens != null && now < w.opens) {
    const left = Math.max(1, Math.ceil((w.opens - now) / 1000));
    throw new GameError('not_yet',
      `The envelopes open in ${humanWait(left)}. Nothing is lost by waiting — the vault holds it until then.`,
      { opensSeconds: left });
  }
  throw new GameError('closed', 'The claim window has closed. What went unclaimed stays in the vault — it never left.');
}

// ── THE BOARD (GET /v1/drop, readCharacter) — a STABLE key set in every state (the dormantView
export async function dropBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const w = windowOf(await state(client));
  const now = Date.now();
  const base: DomainValue = {
    announced: w.announced, open: w.open,
    opensSeconds: w.opens ? Math.max(0, Math.ceil((w.opens - now) / 1000)) : null,
    closesSeconds: w.closes ? Math.max(0, Math.ceil((w.closes - now) / 1000)) : null,
    wallet: !!h.acct.wallet_address,
    eligible: null, amount: null, freeMint: null, claimed: false, communities: [],
  };
  if (!h.acct.wallet_address) return base;
  const row = (await client.query(
    'SELECT omr, free_mint, communities, claimed, claimed_by FROM drop_allocations WHERE wallet_address=lower($1)',
    [h.acct.wallet_address])).rows[0];
  if (!row) { if (w.open) base.eligible = false; return base; }
  if (row.claimed) {
    base.claimed = true; base.eligible = true; base.amount = num(row.omr);
    base.freeMint = !!row.free_mint; base.communities = parseCommunities(row.communities);
  } else if (w.open) {
    base.eligible = true; base.amount = num(row.omr);
    base.freeMint = !!row.free_mint; base.communities = parseCommunities(row.communities);
  }
  return base;
}

// ── THE CLAIM (POST /v1/drop/claim, withCharacter — the write path; the account row is locked, so
export async function claimDrop(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const wallet = h.acct.wallet_address;
  if (!wallet) throw new GameError('wallet', 'Link your wallet first — the envelope pays the wallet the snapshot saw.');
  const w = windowOf(await state(client));
  assertWindowOpen(w);
  const row = (await client.query(
    `UPDATE drop_allocations SET claimed=true, claimed_by=$2, claimed_at=now()
      WHERE wallet_address=lower($1) AND NOT claimed RETURNING omr, free_mint, communities`,
    [wallet, h.accountId])).rows[0];
  if (!row) {
    const exists = (await client.query(
      'SELECT 1 FROM drop_allocations WHERE wallet_address=lower($1)', [wallet])).rows.length;
    if (!exists) throw new GameError('not_snapshotted', 'That wallet is not in any snapshot — the blocks are history.');
    throw new GameError('already', 'This wallet already opened its envelope.');
  }
  return settleEnvelope(client, h, row);
}

// ── the ONE settle (the extortFront one-core discipline): both claim legs — the SIWE-linked EVM
async function settleEnvelope(client: PoolClientLike, h: ActionContext, row: DomainValue) {
  const omr = num(row.omr);
  if (omr > 0) {
    h.acct.omr = exactDecimalAdd(h.acct.omr, row.omr);
    await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: omr, reason: 'drop:claim' });
  }
  let freeMint = false;
  if (row.free_mint && !h.acct.minted) {
    h.acct.mint_credits = Number(h.acct.mint_credits || 0) + 1; // rides persistAccount ($13)
    await client.query('UPDATE account_persistent SET drop_free_mint=true WHERE account_id=$1', [h.accountId]);
    freeMint = true;
  }
  return { drop: 'claimed', omr, freeMint, communities: parseCommunities(row.communities) };
}

// ── THE SOLANA LEG (founder-directed launch build, 2026-08-16) — verify-at-claim, never linked. ──
export async function solanaChallenge(pool: DbPool, accountId: DomainValue) {
  const nonce = crypto.randomBytes(16).toString('hex');
  await pool.query(
    `INSERT INTO wallet_challenges (account_id, nonce, issued_at) VALUES ($1,$2,now())
       ON CONFLICT (account_id) DO UPDATE SET nonce=$2, issued_at=now()`, [accountId, nonce]);
  return { message: `OMERTÀ drop claim\naccount: ${accountId}\nnonce: ${nonce}` };
}

export async function claimDropSolana(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, { address, signature }: DomainValue = {}) {
  if (!isSolAddress(String(address || ''))) throw new GameError('bad_address', 'Not a valid Solana address.');
  const w = windowOf(await state(client));
  assertWindowOpen(w);
  const chal = (await client.query(
    'SELECT nonce, issued_at FROM wallet_challenges WHERE account_id=$1', [h.accountId])).rows[0];
  if (!chal) throw new GameError('no_challenge', 'Request a challenge first.');
  if (Date.now() - new Date(chal.issued_at).getTime() > 10 * 60 * 1000)
    throw new GameError('expired', 'Challenge expired — request a new one.');
  const message = `OMERTÀ drop claim\naccount: ${h.accountId}\nnonce: ${chal.nonce}`;
  if (!verifySolSig(address, message, signature))
    throw new GameError('bad_signature', 'Signature does not match that address.');
  const row = (await client.query(
    `UPDATE drop_allocations SET claimed=true, claimed_by=$2, claimed_at=now()
      WHERE wallet_address=$1 AND NOT claimed RETURNING omr, free_mint, communities`,
    [address, h.accountId])).rows[0];
  if (!row) {
    const exists = (await client.query(
      'SELECT 1 FROM drop_allocations WHERE wallet_address=$1', [address])).rows.length;
    if (!exists) throw new GameError('not_snapshotted', 'That wallet is not in any snapshot — the blocks are history.');
    throw new GameError('already', 'This wallet already opened its envelope.');
  }
  await client.query('DELETE FROM wallet_challenges WHERE account_id=$1', [h.accountId]);
  const settled = await settleEnvelope(client, h, row);
  return { ...settled, wallet: address };
}

// ── THE PROVENANCE COLORS (dynasty §9) — the portrait carries the colors of the tribe you came
function assertProvenanceOpened(w: DomainValue, now = Date.now()) {
  if (w.opens == null) throw new GameError('closed', 'No community drop is open.');
  if (now < w.opens) {
    const left = Math.max(1, Math.ceil((w.opens - now) / 1000));
    throw new GameError('not_yet',
      `The provenance ledger opens in ${humanWait(left)}. Nothing is lost by waiting.`,
      { opensSeconds: left });
  }
}

export async function claimColors(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, { communities, pick }: DomainValue = {}) {
  const now = Date.now();
  const w = windowOf(await state(client), now);
  assertProvenanceOpened(w, now);
  if (h.acct.provenance_pick != null) {
    throw new GameError('already', 'This bloodline already claimed its provenance colors — a birth certificate is issued once.');
  }
  const wallet = h.acct.wallet_address;
  let preview: DomainValue = null;
  if (wallet) preview = (await client.query(
    'SELECT wallet_address, communities FROM drop_allocations WHERE wallet_address=lower($1) AND NOT stamped',
    [wallet])).rows[0];
  if (!preview) {
    preview = (await client.query(
      'SELECT wallet_address, communities FROM drop_allocations WHERE claimed_by=$1 AND NOT stamped ORDER BY wallet_address LIMIT 1',
      [h.accountId])).rows[0];
  }
  // Compute scarcity aggregate BEFORE taking the write lock on drop_allocations, aggregating in SQL
  // rather than streaming every snapshot row into JS memory.
  let scarcityCounts: Map<number, number> | null = null;
  if (preview) {
    const previewQualifying = parseCommunities(preview.communities).filter((c: DomainValue) => wardOf(c));
    const previewWant = Array.isArray(communities) && communities.length
      ? [...new Set(communities.map(Number).filter((c: DomainValue) => previewQualifying.includes(c)))] : previewQualifying;
    if (previewWant.length > 1 && !previewWant.includes(Number(pick))) {
      const aggRows = (await client.query(
        `SELECT elem::int AS community, COUNT(*)::int AS n
           FROM drop_allocations,
                LATERAL jsonb_array_elements_text(communities::jsonb) AS elem
          WHERE elem ~ '^-?[0-9]+$' AND elem::int = ANY($1::int[])
          GROUP BY elem::int`,
        [previewWant],
      )).rows;
      scarcityCounts = new Map(previewWant.map((c: number) => [c, 0]));
      for (const r of aggRows) scarcityCounts.set(Number(r.community), Number(r.n || 0));
    }
  }
  let row: DomainValue = null;
  if (wallet) row = (await client.query(
    `UPDATE drop_allocations SET stamped=true WHERE wallet_address=lower($1) AND NOT stamped RETURNING communities`,
    [wallet])).rows[0];
  if (!row) {
    const mine = (await client.query(
      'SELECT wallet_address FROM drop_allocations WHERE claimed_by=$1 AND NOT stamped ORDER BY wallet_address LIMIT 1',
      [h.accountId])).rows[0];
    if (mine) row = (await client.query(
      `UPDATE drop_allocations SET stamped=true WHERE wallet_address=$1 AND NOT stamped RETURNING communities`,
      [mine.wallet_address])).rows[0];
  }
  if (!row) {
    const owned = (await client.query(
      'SELECT 1 FROM drop_allocations WHERE claimed_by=$1', [h.accountId])).rows.length;
    const linked = wallet ? (await client.query(
      'SELECT 1 FROM drop_allocations WHERE wallet_address=lower($1)', [wallet])).rows.length : 0;
    if (!owned && !linked) {
      if (!wallet) throw new GameError('wallet', 'Link your wallet first — the colors belong to the wallet the snapshot saw.');
      throw new GameError('not_snapshotted', 'That wallet is not in any snapshot — the blocks are history.');
    }
    throw new GameError('already', 'That wallet already claimed its colors — a birth certificate is issued once.');
  }
  const qualifying = parseCommunities(row.communities).filter((c: DomainValue) => wardOf(c));
  if (!qualifying.length) throw new GameError('no_colors', 'No colors ride that wallet.');
  const want = Array.isArray(communities) && communities.length
    ? [...new Set(communities.map(Number).filter((c: DomainValue) => qualifying.includes(c)))] : qualifying;
  if (!want.length) throw new GameError('no_colors', 'None of those colors ride that wallet.');
  let visible = Number(pick);
  if (!want.includes(visible)) {
    if (want.length === 1) {
      visible = want[0];
    } else {
      const counts = scarcityCounts && want.every((c: number) => scarcityCounts!.has(c))
        ? scarcityCounts
        : new Map(want.map((c: number) => [c, 0]));
      visible = [...want].sort((a: number, b: number) => (counts.get(a) || 0) - (counts.get(b) || 0) || a - b)[0];
    }
  }
  await client.query('UPDATE account_persistent SET provenance=$2, provenance_pick=$3 WHERE account_id=$1',
    [h.accountId, JSON.stringify(want), visible]);
  return { colors: 'claimed', communities: want, pick: visible, ward: wardOf(visible).name };
}

export async function colorsBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const base: DomainValue = { wallet: !!h.acct.wallet_address, stamped: false, eligible: false, wards: [], ward: null };
  const mine = h.acct.provenance_pick != null ? wardOf(h.acct.provenance_pick) : null;
  if (mine) { base.stamped = true; base.ward = mine.name; return base; }
  const now = Date.now();
  const w = windowOf(await state(client), now);
  if (w.opens == null || now < w.opens) return base;
  let row: DomainValue = null;
  if (h.acct.wallet_address) row = (await client.query(
    'SELECT communities, stamped FROM drop_allocations WHERE wallet_address=lower($1)', [h.acct.wallet_address])).rows[0];
  if (!row || row.stamped) {
    const claimed = (await client.query(
      'SELECT communities, stamped FROM drop_allocations WHERE claimed_by=$1 AND NOT stamped ORDER BY wallet_address LIMIT 1',
      [h.accountId])).rows[0];
    if (claimed) row = claimed;
  }
  if (!row) return base;
  const qualifying = parseCommunities(row.communities).filter((c: DomainValue) => wardOf(c));
  if (row.stamped || !qualifying.length) { base.stamped = !!row.stamped; return base; }
  base.eligible = true;
  base.wards = qualifying.map((c: DomainValue) => ({ id: c, name: wardOf(c).name }));
  return base;
}

// ── MOD: load the published allocation dataset (idempotent by wallet; a CLAIMED row is history and
export async function loadAllocations(pool: DbPool, rows: DomainValue) {
  if (!Array.isArray(rows) || !rows.length) throw new GameError('rows', 'Provide allocation rows.');
  if (rows.length > 200000) throw new GameError('rows', 'Load the dataset in batches of at most 200,000 rows.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let loaded = 0, skippedClaimed = 0;
    for (const r of rows) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new GameError('rows', 'Invalid allocation row.');
      const wallet = normalizeWallet(r.wallet);
      if (!isWallet(wallet) && !isSolAddress(wallet)) throw new GameError('wallet', `Bad wallet address: ${r.wallet}`);
      const omr = parseStrictFiniteNumber(r.omr);
      if (!Number.isFinite(omr) || omr < 0) throw new GameError('amount', `Bad omr amount for ${wallet}`);
      const communities = JSON.stringify((Array.isArray(r.communities) ? r.communities : [])
        .map((c: DomainValue) => Number(c)).filter(Number.isFinite));
      const cur = (await client.query(
        'SELECT claimed FROM drop_allocations WHERE wallet_address=$1 FOR UPDATE', [wallet])).rows[0];
      if (cur?.claimed) { skippedClaimed += 1; continue; }
      if (cur) await client.query(
        'UPDATE drop_allocations SET omr=$2, free_mint=$3, communities=$4 WHERE wallet_address=$1',
        [wallet, omr, !!r.freeMint, communities]);
      else await client.query(
        'INSERT INTO drop_allocations (wallet_address, omr, free_mint, communities) VALUES ($1,$2,$3,$4)',
        [wallet, omr, !!r.freeMint, communities]);
      loaded += 1;
    }
    await client.query('COMMIT');
    return { ok: true, loaded, skippedClaimed };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

const parseTimestamp = (v: DomainValue) => {
  if ((typeof v === 'string' && v.trim() !== '') || (typeof v === 'number' && Number.isFinite(v)) || v instanceof Date) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
};

// ── MOD: set the claim window. Both timestamps required and ordered; closing early is setting
export async function setDropWindow(pool: DbPool, opensAt: DomainValue, closesAt: DomainValue) {
  const opens = parseTimestamp(opensAt), closes = parseTimestamp(closesAt);
  if (!opens || !closes)
    throw new GameError('window', 'opensAt and closesAt must be timestamps.');
  if (closes <= opens) throw new GameError('window', 'The window must close after it opens.');
  await pool.query('UPDATE drop_state SET opens_at=$1, closes_at=$2 WHERE id=1', [opens, closes]);
  return { ok: true, opensAt: opens.toISOString(), closesAt: closes.toISOString() };
}

// ── MOD: the drop's books — allocated vs claimed vs lapsed (the clawback REPORT: what goes
export async function dropStatus(pool: DbPool) {
  const w = windowOf(await state(pool));
  const rows = (await pool.query('SELECT omr, free_mint, claimed FROM drop_allocations')).rows;
  const t = { wallets: rows.length, omr: 0, freeMints: 0, claimedWallets: 0, omrClaimed: 0, freeMintsClaimed: 0 };
  for (const r of rows) {
    t.omr += num(r.omr);
    if (r.free_mint) t.freeMints += 1;
    if (r.claimed) {
      t.claimedWallets += 1; t.omrClaimed += num(r.omr);
      if (r.free_mint) t.freeMintsClaimed += 1;
    }
  }
  return {
    window: { announced: w.announced, open: w.open,
      opensAt: w.opens ? new Date(w.opens).toISOString() : null,
      closesAt: w.closes ? new Date(w.closes).toISOString() : null },
    wallets: t.wallets, omrAllocated: t.omr, freeMints: t.freeMints,
    claimedWallets: t.claimedWallets, omrClaimed: t.omrClaimed,
    freeMintsClaimed: t.freeMintsClaimed,
    omrUnclaimed: t.omr - t.omrClaimed,
  };
}
