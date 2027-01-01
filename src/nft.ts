import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE RARITY NFTs — economy v3 step 7 (design §7, §9.7).
import { GameError } from './game.ts';
import { spendOmr } from './vanity.ts';
import { RARITY, CARS, PORT, carOf, boatOf, rarityOf, rarityIdx, rarityUtilityBps, nftTokenId, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';

const KINDS: DomainValue = {
  car: {
    table: 'cars',
    label: (row: DomainValue) => carOf(row.model_id)?.name || row.model_id,
    catalog: (row: DomainValue) => row.model_id,
    esc: (row: DomainValue) => (row.listed ? 'It\'s on the block — cancel the listing first.'
      : row.pledged ? "It's pledged as loan collateral — square the debt first." : null),
    clear: 'race_limit=NULL, pink_slip=false',
  },
  boat: {
    table: 'boats',
    label: (row: DomainValue) => boatOf(row.kind)?.name || row.kind,
    catalog: (row: DomainValue) => row.kind,
    esc: (row: DomainValue) => (row.listed ? "She's on the block — cancel the listing first."
      : row.run_until ? "She's out on a run or awaiting collection — clear the deck first."
        : row.rendezvous ? 'Cancel the open rendezvous handoff offer on that boat first.' : null),
    clear: 'rendezvous=false',
  },
};
export const nftKind = (kind: DomainValue) => {
  const key = String(kind || '');
  return Object.hasOwn(KINDS, key) ? KINDS[key] : null;
};

async function itemsOf(client: PoolClientLike, ch: CharacterRecord, kind: DomainValue) {
  const k = KINDS[kind];
  return (await client.query(`SELECT * FROM ${k.table} WHERE character_id=$1 ORDER BY created_at`, [ch.id])).rows;
}

const describe = (kind: DomainValue, row: DomainValue, heirloomCarId: DomainValue = null) => {
  const k = KINDS[kind];
  const rarity = String(row.rarity || 'common');
  const utilityBps = rarityUtilityBps(rarity);
  const next = RARITY.TIERS[rarityIdx(rarity) + 1] || null;
  const heirloomBlocked = kind === 'car' && heirloomCarId && String(heirloomCarId) === String(row.id)
    ? 'That car is sealed in your Dynasty Vault as an heirloom — unmark it before extracting.'
    : null;
  return {
    id: row.id, kind, name: k.label(row), rarity, rarityName: rarityOf(rarity).name,
    onChain: !!row.minted_onchain,
    utility: { bps: utilityBps, pct: utilityBps / 100,
      appliesTo: kind === 'car' ? ['race_chassis'] : ['base_hold', 'base_speed'],
      active: !row.minted_onchain },
    tokenId: nftTokenId(kind, k.catalog(row), rarity),
    upgrade: next ? { to: next.id, toName: next.name, omr: RARITY.UPGRADE_OMR[rarityIdx(next.id)] } : null,
    blocked: k.esc(row) || heirloomBlocked || null,
  };
};

export async function nftBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const out: DomainValue[] = [];
  const hlRow = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
  const heirloomCarId = hlRow?.heirloom_car_id || null;
  for (const kind of Object.keys(KINDS)) for (const row of await itemsOf(client, ch, kind)) out.push(describe(kind, row, heirloomCarId));
  return {
    tiers: RARITY.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name,
      utilityBps: rarityUtilityBps(t.id), utilityPct: rarityUtilityBps(t.id) / 100 })),
    upgradeOmr: RARITY.UPGRADE_OMR,
    omr: Number(h.acct?.omr || 0),
    minted: !!h.acct?.minted,
    wallet: h.acct?.wallet_address || null,
    items: out.filter((i: DomainValue) => !i.onChain),
    onChain: out.filter((i: DomainValue) => i.onChain),
  };
}

export async function upgradeRarity(ch: CharacterRecord, kind: DomainValue, itemId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No refitting from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No refitting from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const k = nftKind(kind);
  if (!k) throw new GameError('bad_kind', 'Nothing of that sort to upgrade.');
  const row = (await client.query(
    `SELECT * FROM ${k.table} WHERE id=$1 AND character_id=$2 FOR UPDATE`, [String(itemId || ''), ch.id])).rows[0];
  if (!row) throw new GameError('not_yours', "That isn't yours.");
  if (row.minted_onchain) throw new GameError('extracted', "It's on-chain — what you hold is what it is.");
  const from = String(row.rarity || 'common');
  const next = RARITY.TIERS[rarityIdx(from) + 1];
  if (!next) throw new GameError('maxed', "There's nothing above that.");
  const cost = RARITY.UPGRADE_OMR[rarityIdx(next.id)];
  await spendOmr(client, h, cost, 'rarity:upgrade'); // a DESK sink — it recycles to the shelf, never burns
  await client.query(`UPDATE ${k.table} SET rarity=$2 WHERE id=$1`, [row.id, next.id]);
  if (kind === 'car') { const c = (h.owned?.cars || []).find((x: DomainValue) => x.id === row.id); if (c) c.rarity = next.id; }
  await h.track(client, ch.account_id, 'rarity_upgrade', { kind, from, to: next.id, omr: cost });
  return { ok: true, kind, id: row.id, name: k.label(row), was: from, rarity: next.id,
    rarityName: next.name, spent: cost,
    utility: { bps: rarityUtilityBps(next.id), pct: rarityUtilityBps(next.id) / 100,
      appliesTo: kind === 'car' ? ['race_chassis'] : ['base_hold', 'base_speed'], active: true },
    tokenId: nftTokenId(kind, k.catalog(row), next.id) };
}
