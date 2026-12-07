import type { DomainValue } from './types.ts';
// Conserved inventory primitives backed directly by PostgreSQL ACID transactions.
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import {
  assertNever,
  err,
  ok,
  type InventoryBoardView,
  type ItemInstanceState,
  type ItemInstanceView,
  type ItemStackView,
  type OwnerRef,
  type Queryable,
  type Result,
} from './types.ts';

export function parseOwnerRef(owner: unknown): Result<OwnerRef, 'bad_item_owner'> {
  if (!owner || typeof owner !== 'object') {
    return err('bad_item_owner', 'Item owner scope must be character, account, or operation.');
  }
  const candidate = owner as { scope?: unknown; id?: unknown };
  if (typeof candidate.id !== 'string' || !candidate.id) {
    return err('bad_item_owner', 'Item owner scope must be character, account, or operation.');
  }
  switch (candidate.scope) {
    case 'account':
      return ok({ scope: 'account', id: candidate.id });
    case 'character':
      return ok({ scope: 'character', id: candidate.id });
    case 'operation':
      return ok({ scope: 'operation', id: candidate.id });
    default:
      return err('bad_item_owner', 'Item owner scope must be character, account, or operation.');
  }
}

function checkOwner(owner: unknown): OwnerRef {
  const parsed = parseOwnerRef(owner);
  if (!parsed.ok) throw new GameError(parsed.error, parsed.message);
  switch (parsed.value.scope) {
    case 'account':
    case 'character':
    case 'operation':
      return parsed.value;
    default:
      return assertNever(parsed.value);
  }
}

export async function inventoryBoard(q: Queryable, owner: OwnerRef): Promise<InventoryBoardView> {
  const o = checkOwner(owner);
  const stacks: ItemStackView[] = (await q.query(
    `SELECT template_id, quality, quantity, created_at, updated_at
       FROM item_stacks
      WHERE owner_scope=$1 AND owner_id=$2 AND quantity > 0
      ORDER BY template_id, quality`,
    [o.scope, o.id],
  )).rows.map((r: DomainValue) => ({
    templateId: String(r.template_id),
    quality: String(r.quality || 'standard'),
    qty: Number(r.quantity),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));

  const items: ItemInstanceView[] = (await q.query(
    `SELECT i.id, i.template_id, i.state, i.created_at, i.updated_at,
            EXISTS(SELECT 1 FROM operation_escrow e WHERE e.item_id = i.id) AS escrowed
       FROM item_instances i
      WHERE i.owner_scope=$1 AND i.owner_id=$2 AND i.state IN ('active', 'escrowed')
      ORDER BY i.created_at ASC, i.id ASC`,
    [o.scope, o.id],
  )).rows.map((r: DomainValue) => ({
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: Boolean(r.escrowed || r.state === 'escrowed'),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));

  return { stacks, items };
}

export async function grantMaterial(
  client: Queryable,
  owner: OwnerRef,
  templateId: string,
  qty: number,
  quality = 'standard',
): Promise<void> {
  const o = checkOwner(owner);
  await client.query(
    `INSERT INTO item_stacks (owner_scope, owner_id, template_id, quality, quantity)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (owner_scope, owner_id, template_id, quality)
     DO UPDATE SET quantity = item_stacks.quantity + EXCLUDED.quantity, updated_at = now()`,
    [o.scope, o.id, templateId, quality, qty],
  );
}

export async function consumeMaterial(
  client: Queryable,
  owner: OwnerRef,
  templateId: string,
  qty: number,
  quality = 'standard',
): Promise<void> {
  const o = checkOwner(owner);
  const res = await client.query(
    `UPDATE item_stacks SET quantity = quantity - $5, updated_at = now()
      WHERE owner_scope=$1 AND owner_id=$2 AND template_id=$3 AND quality=$4 AND quantity >= $5`,
    [o.scope, o.id, templateId, quality, qty],
  );
  if (!res.rowCount) throw new GameError('material_quantity', 'Insufficient crafting materials.');
}

export async function mintItem(
  client: Queryable,
  owner: OwnerRef,
  templateId: string,
): Promise<ItemInstanceView> {
  const o = checkOwner(owner);
  const id = crypto.randomUUID();
  const row = (await client.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, template_id, state, created_at, updated_at`,
    [id, templateId, o.scope, o.id],
  )).rows[0];
  return {
    id: String(row.id),
    templateId: String(row.template_id),
    state: row.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function transferItem(
  client: Queryable,
  fromOwner: OwnerRef,
  toOwner: OwnerRef,
  itemId: string,
): Promise<ItemInstanceView> {
  const from = checkOwner(fromOwner);
  const to = checkOwner(toOwner);
  const res = await client.query(
    `UPDATE item_instances SET owner_scope=$3, owner_id=$4, updated_at=now()
      WHERE id=$1 AND owner_scope=$2 AND owner_id=$5 AND state='active'
      RETURNING id, template_id, state, created_at, updated_at`,
    [itemId, from.scope, to.scope, to.id, from.id],
  );
  if (!res.rowCount) throw new GameError('item_unavailable', 'That item is unavailable.');
  const r = res.rows[0];
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
