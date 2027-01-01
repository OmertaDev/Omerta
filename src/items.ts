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
            s.remaining AS durability_remaining,
            EXISTS(SELECT 1 FROM operation_escrow e WHERE e.item_id = i.id) AS escrowed
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.owner_scope=$1 AND i.owner_id=$2 AND i.state IN ('active', 'escrowed')
      ORDER BY i.created_at ASC, i.id ASC`,
    [o.scope, o.id],
  )).rows.map((r: DomainValue) => ({
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: Boolean(r.escrowed || r.state === 'escrowed'),
    durabilityRemaining: r.durability_remaining == null ? null : Number(r.durability_remaining),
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
  const raw = Number(qty);
  const n = Math.floor(Number.isNaN(raw) ? 0 : raw);
  if (n <= 0) return;
  if (!Number.isSafeInteger(n) || n > 2147483647) throw new GameError('material_quantity', 'Invalid material quantity.');
  const res = await client.query(
    `INSERT INTO item_stacks (owner_scope, owner_id, template_id, quality, quantity)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (owner_scope, owner_id, template_id, quality)
     DO UPDATE SET quantity = item_stacks.quantity + EXCLUDED.quantity, updated_at = now()
     RETURNING quantity`,
    [o.scope, o.id, templateId, quality, n],
  );
  const after = Number(res.rows[0]?.quantity ?? n);
  const before = Math.max(0, after - n);
  const eventId = crypto.randomUUID();
  const guardKey = `stack:grant:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'grant_stack', $2, $3, $4, $5, '{}', now())`,
    [guardKey, o.scope, o.id, reqHash, eventId],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, template_id, quality, quantity_delta, quantity_before, quantity_after, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'stack_granted:0', 'stack_granted', $2, $3, $4, $5, $6, $7, $8, 'grant_material', $9)`,
    [eventId, templateId, quality, n, before, after, o.scope, o.id, guardKey],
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
  const raw = Number(qty);
  const n = Math.floor(Number.isNaN(raw) ? 0 : raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw new GameError('material_quantity', 'Insufficient crafting materials.');
  const res = await client.query(
    `UPDATE item_stacks SET quantity = quantity - $5, updated_at = now()
      WHERE owner_scope=$1 AND owner_id=$2 AND template_id=$3 AND quality=$4 AND quantity >= $5
      RETURNING quantity`,
    [o.scope, o.id, templateId, quality, n],
  );
  if (!res.rowCount) throw new GameError('material_quantity', 'Insufficient crafting materials.');
  const after = Number(res.rows[0]?.quantity ?? 0);
  const before = after + n;
  const eventId = crypto.randomUUID();
  const guardKey = `stack:consume:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'consume_stack', $2, $3, $4, $5, '{}', now())`,
    [guardKey, o.scope, o.id, reqHash, eventId],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, template_id, quality, quantity_delta, quantity_before, quantity_after, from_owner_scope, from_owner_id, reason, idempotency_key)
     VALUES ($1, 'stack_consumed:0', 'stack_consumed', $2, $3, $4, $5, $6, $7, $8, 'consume_material', $9)`,
    [eventId, templateId, quality, -n, before, after, o.scope, o.id, guardKey],
  );
}

const STEEL_MATERIAL_TEMPLATES = Object.freeze(['mat:scrap_steel', 'material:salvaged_steel'] as const);

export function isSteelMaterialTemplate(templateId: string): boolean {
  return templateId === 'mat:scrap_steel' || templateId === 'material:salvaged_steel';
}

export async function lockMaterialStacksOrdered(
  client: Queryable,
  owners: readonly OwnerRef[],
  templateIds: readonly string[],
  quality = 'standard',
): Promise<void> {
  const normalizedOwners = owners.map((o) => checkOwner(o));
  const expandedTemplates = new Set<string>();
  for (const tpl of templateIds) {
    if (!tpl) continue;
    if (isSteelMaterialTemplate(tpl)) {
      expandedTemplates.add(STEEL_MATERIAL_TEMPLATES[0]);
      expandedTemplates.add(STEEL_MATERIAL_TEMPLATES[1]);
    } else {
      expandedTemplates.add(tpl);
    }
  }
  const keyMap = new Map<string, { scope: OwnerRef['scope']; id: string; templateId: string }>();
  for (const o of normalizedOwners) {
    for (const tpl of expandedTemplates) {
      const k = `${o.scope}\0${o.id}\0${tpl}`;
      if (!keyMap.has(k)) keyMap.set(k, { scope: o.scope, id: o.id, templateId: tpl });
    }
  }
  const tuples = [...keyMap.values()].sort((a, b) =>
    a.scope.localeCompare(b.scope)
    || a.id.localeCompare(b.id)
    || a.templateId.localeCompare(b.templateId),
  );
  for (const t of tuples) {
    await client.query(
      `INSERT INTO item_stacks (owner_scope, owner_id, template_id, quality, quantity)
       VALUES ($1, $2, $3, $4, 0)
       ON CONFLICT (owner_scope, owner_id, template_id, quality) DO NOTHING`,
      [t.scope, t.id, t.templateId, quality],
    );
    await client.query(
      `SELECT quantity
         FROM item_stacks
        WHERE owner_scope=$1 AND owner_id=$2 AND template_id=$3 AND quality=$4
          FOR UPDATE`,
      [t.scope, t.id, t.templateId, quality],
    );
  }
}

export async function transferMaterial(
  client: Queryable,
  fromOwner: OwnerRef,
  toOwner: OwnerRef,
  templateId: string,
  qty: number,
  opts: { quality?: string; allowSteelAlias?: boolean } = {},
): Promise<void> {
  const quality = opts.quality ?? 'standard';
  const from = checkOwner(fromOwner);
  const to = checkOwner(toOwner);
  await lockMaterialStacksOrdered(client, [from, to], [templateId], quality);
  if (opts.allowSteelAlias && isSteelMaterialTemplate(templateId)) {
    await consumeSteelMaterial(client, from, templateId, qty, quality);
  } else {
    await consumeMaterial(client, from, templateId, qty, quality);
  }
  await grantMaterial(client, to, templateId, qty, quality);
}

export async function consumeSteelMaterial(
  client: Queryable,
  owner: OwnerRef,
  preferredTemplateId: string,
  qty: number,
  quality = 'standard',
): Promise<void> {
  if (!isSteelMaterialTemplate(preferredTemplateId)) {
    return consumeMaterial(client, owner, preferredTemplateId, qty, quality);
  }
  const o = checkOwner(owner);
  const n = Math.floor(Number(qty));
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) {
    throw new GameError('material_quantity', 'Insufficient crafting materials.');
  }
  const altTemplateId = preferredTemplateId === 'mat:scrap_steel'
    ? 'material:salvaged_steel'
    : 'mat:scrap_steel';
  const rows = (await client.query(
    `SELECT template_id, quantity
       FROM item_stacks
      WHERE owner_scope=$1 AND owner_id=$2 AND quality=$3 AND template_id IN ($4, $5) AND quantity > 0
      ORDER BY template_id ASC
      FOR UPDATE`,
    [o.scope, o.id, quality, STEEL_MATERIAL_TEMPLATES[0], STEEL_MATERIAL_TEMPLATES[1]],
  )).rows;
  const held = new Map<string, number>();
  for (const r of rows) held.set(String(r.template_id), Number(r.quantity || 0));
  const primaryHeld = held.get(preferredTemplateId) || 0;
  const altHeld = held.get(altTemplateId) || 0;
  if (primaryHeld + altHeld < n) {
    throw new GameError('material_quantity', 'Insufficient steel crafting materials.');
  }
  const fromPrimary = Math.min(primaryHeld, n);
  const fromAlt = n - fromPrimary;
  if (fromPrimary > 0) await consumeMaterial(client, o, preferredTemplateId, fromPrimary, quality);
  if (fromAlt > 0) await consumeMaterial(client, o, altTemplateId, fromAlt, quality);
}

export async function mintItem(
  client: Queryable,
  owner: OwnerRef,
  templateId: string,
  opts: { initialDurability?: number } = {},
): Promise<ItemInstanceView> {
  const o = checkOwner(owner);
  const id = crypto.randomUUID();
  const guardKey = `mint:${id}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  const row = (await client.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, template_id, state, created_at, updated_at`,
    [id, templateId, o.scope, o.id],
  )).rows[0];
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'create_item', $2, $3, $4, $5, '{}', now())`,
    [guardKey, o.scope, o.id, reqHash, id],
  );
  const createEventId = crypto.randomUUID();
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'created:0', 'created', 'crafted', $2, $3, 'standard', $4, $5, 'mint_item', $6)`,
    [createEventId, id, templateId, o.scope, o.id, guardKey],
  );
  if (opts.initialDurability != null && Number.isFinite(opts.initialDurability)) {
    const dur = Math.max(1, Math.min(150, Math.floor(opts.initialDurability)));
    await client.query(
      `INSERT INTO item_durability_states (item_id, creation_event, remaining, revision)
       VALUES ($1, $2, $3, 1)`,
      [id, createEventId, dur],
    );
  }
  return {
    id: String(row.id),
    templateId: String(row.template_id),
    state: row.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function wearItemDurability(
  client: Queryable,
  owner: OwnerRef,
  templateId: string,
  wear: number,
  initial = 100,
  minRequired?: number,
): Promise<{ worn: boolean; remaining: number | null }> {
  const o = checkOwner(owner);
  const w = Math.max(0, Math.floor(Number(wear) || 0));
  const initRaw = Number(initial);
  const init = Math.max(0, Math.min(150, Math.floor(Number.isFinite(initRaw) ? initRaw : 100)));
  const minReqRaw = minRequired == null ? null : Number(minRequired);
  const minUsable = minReqRaw != null && Number.isFinite(minReqRaw) && minReqRaw > 0
    ? Math.floor(minReqRaw)
    : Math.min(10, Math.max(1, w));
  const row = (await client.query(
    `SELECT i.id, s.remaining
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.owner_scope = $1 AND i.owner_id = $2 AND i.template_id = $3
        AND i.state = 'active' AND COALESCE(s.remaining, $5) >= $4
      ORDER BY CASE WHEN COALESCE(s.remaining, $5) >= $6 THEN 0 ELSE 1 END, i.created_at ASC, i.id ASC
      LIMIT 1
      FOR UPDATE OF i`,
    [o.scope, o.id, templateId, minUsable, init, Math.max(1, w, minUsable)],
  )).rows[0];
  if (!row) return { worn: false, remaining: null };
  if (row.remaining == null) {
    const ev = (await client.query(
      `SELECT id FROM item_events WHERE item_id = $1 AND event_kind = 'created' ORDER BY sequence ASC LIMIT 1`,
      [row.id],
    )).rows[0];
    if (!ev) return { worn: false, remaining: init };
    const nextRem = Math.max(0, Math.min(150, init - w));
    const ins = await client.query(
      `INSERT INTO item_durability_states (item_id, creation_event, remaining, revision)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (item_id) DO UPDATE
         SET remaining = CASE WHEN item_durability_states.remaining > $4 THEN item_durability_states.remaining - $4 ELSE 0 END,
             revision = item_durability_states.revision + 1
       RETURNING remaining`,
      [row.id, ev.id, nextRem, w],
    );
    return { worn: true, remaining: Number(ins.rows[0]?.remaining ?? nextRem) };
  }
  const nextRem = Math.max(0, Math.min(150, Number(row.remaining) - w));
  const upd = await client.query(
    `UPDATE item_durability_states
        SET remaining = CASE WHEN remaining > $2 THEN remaining - $2 ELSE 0 END,
            revision = revision + 1
      WHERE item_id = $1
      RETURNING remaining`,
    [row.id, w],
  );
  return { worn: true, remaining: Number(upd.rows[0]?.remaining ?? nextRem) };
}

export async function repairItemDurability(
  client: Queryable,
  owners: readonly OwnerRef[],
  itemOrTemplateId: string,
  maxDurability = 100,
): Promise<{ itemId: string; templateId: string; durabilityBefore: number; durabilityAfter: number } | null> {
  const checked = owners.map((o) => checkOwner(o));
  const key = String(itemOrTemplateId || '').trim();
  if (!key || checked.length === 0) return null;
  const maxDur = Math.max(1, Math.min(150, Math.floor(Number(maxDurability) || 100)));
  const ownerClauses = checked.map((_, idx) => `(i.owner_scope = $${idx * 2 + 1} AND i.owner_id = $${idx * 2 + 2})`).join(' OR ');
  const params: unknown[] = [];
  for (const o of checked) params.push(o.scope, o.id);
  params.push(key, maxDur);
  const keyIdx = params.length - 1;
  const maxIdx = params.length;
  const row = (await client.query(
    `SELECT i.id, i.template_id, s.remaining, s.revision
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE (${ownerClauses})
        AND (i.id = $${keyIdx} OR i.template_id = $${keyIdx})
        AND i.state = 'active'
        AND NOT EXISTS (SELECT 1 FROM operation_escrow e WHERE e.item_id = i.id)
      ORDER BY COALESCE(s.remaining, $${maxIdx}) ASC, i.created_at ASC, i.id ASC
      LIMIT 1
      FOR UPDATE OF i`,
    params,
  )).rows[0];
  if (!row) return null;
  const before = row.remaining == null ? maxDur : Number(row.remaining);
  if (before >= maxDur) {
    return { itemId: String(row.id), templateId: String(row.template_id), durabilityBefore: before, durabilityAfter: before };
  }
  if (row.revision != null) {
    await client.query(
      'UPDATE item_durability_states SET remaining = $2, revision = revision + 1 WHERE item_id = $1',
      [row.id, maxDur],
    );
  } else {
    const ev = (await client.query(
      `SELECT id FROM item_events WHERE item_id = $1 AND event_kind = 'created' ORDER BY sequence ASC LIMIT 1`,
      [row.id],
    )).rows[0];
    if (!ev) return null;
    await client.query(
      `INSERT INTO item_durability_states (item_id, creation_event, remaining, revision)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (item_id) DO UPDATE SET remaining = $3, revision = item_durability_states.revision + 1`,
      [row.id, ev.id, maxDur],
    );
  }
  return { itemId: String(row.id), templateId: String(row.template_id), durabilityBefore: before, durabilityAfter: maxDur };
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
  const eventId = crypto.randomUUID();
  const guardKey = `transfer:${r.id}:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'transfer_item', $2, $3, $4, $5, '{}', now())`,
    [guardKey, to.scope, to.id, reqHash, r.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality, from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'transferred:0', 'transferred', 'transferred', $2, $3, 'standard', $4, $5, $6, $7, 'transfer_item', $8)`,
    [eventId, r.id, r.template_id, from.scope, from.id, to.scope, to.id, guardKey],
  );
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function storeAccountItem(
  client: Queryable,
  accountId: string,
  itemId: string,
): Promise<ItemInstanceView> {
  const acc = String(accountId || '').trim();
  const id = String(itemId || '').trim();
  if (!acc || !id) throw new GameError('item_unavailable', 'Choose an active account-owned item to store.');
  const res = await client.query<{
    id: string;
    template_id: string;
    state: string;
    created_at: string | Date;
    updated_at: string | Date;
  }>(
    `UPDATE item_instances
        SET state='stored', updated_at=now()
      WHERE id=$1 AND owner_scope='account' AND owner_id=$2 AND state='active' AND definition_hash IS NULL
        AND NOT EXISTS (SELECT 1 FROM operation_escrow e WHERE e.item_id = item_instances.id)
      RETURNING id, template_id, state, created_at, updated_at`,
    [id, acc],
  );
  if (!res.rowCount) {
    throw new GameError('item_unavailable', 'That item is not an active, unescrowed account item eligible for storage.');
  }
  const r = res.rows[0];
  const eventId = crypto.randomUUID();
  const guardKey = `store:${r.id}:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'store_item', 'account', $2, $3, $4, '{}', now())`,
    [guardKey, acc, reqHash, r.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
        from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'stored:0', 'stored', 'modified', $2, $3, 'standard',
             'account', $4, 'account', $4, 'city_home_store', $5)`,
    [eventId, r.id, r.template_id, acc, guardKey],
  );
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function retrieveStoredAccountItem(
  client: Queryable,
  accountId: string,
  itemId: string,
): Promise<ItemInstanceView> {
  const acc = String(accountId || '').trim();
  const id = String(itemId || '').trim();
  if (!acc || !id) throw new GameError('item_unavailable', 'Choose a stored item to retrieve.');
  const res = await client.query<{
    id: string;
    template_id: string;
    state: string;
    created_at: string | Date;
    updated_at: string | Date;
  }>(
    `UPDATE item_instances
        SET state='active', updated_at=now()
      WHERE id=$1 AND owner_scope='account' AND owner_id=$2 AND state='stored'
      RETURNING id, template_id, state, created_at, updated_at`,
    [id, acc],
  );
  if (!res.rowCount) {
    throw new GameError('item_unavailable', 'That stored item could not be found in your custody records.');
  }
  const r = res.rows[0];
  const eventId = crypto.randomUUID();
  const guardKey = `retrieve:${r.id}:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'retrieve_stored_item', 'account', $2, $3, $4, '{}', now())`,
    [guardKey, acc, reqHash, r.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
        from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'retrieved:0', 'retrieved', 'modified', $2, $3, 'standard',
             'account', $4, 'account', $4, 'city_home_retrieve', $5)`,
    [eventId, r.id, r.template_id, acc, guardKey],
  );
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function escrowItemForMarket(
  client: Queryable,
  accountId: string,
  characterId: string,
  itemId: string,
  listingId: string,
  allowedTemplates: readonly string[],
  defaultMaxDurability = 100,
): Promise<{ itemId: string; templateId: string; durability: number }> {
  const acc = String(accountId || '').trim();
  const cid = String(characterId || '').trim();
  const id = String(itemId || '').trim();
  const lid = String(listingId || '').trim();
  if (!acc || !id || !lid) throw new GameError('item_unavailable', 'Choose an active durable tool to list.');
  const row = (await client.query<{
    id: string;
    template_id: string;
    owner_scope: string;
    owner_id: string;
    remaining: string | number | null;
  }>(
    `SELECT i.id, i.template_id, i.owner_scope, i.owner_id, s.remaining
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.id=$1
        AND i.state='active'
        AND i.definition_hash IS NULL
        AND ((i.owner_scope='account' AND i.owner_id=$2) OR (i.owner_scope='character' AND i.owner_id=$3))
        AND NOT EXISTS (SELECT 1 FROM operation_escrow e WHERE e.item_id = i.id)
      FOR UPDATE OF i`,
    [id, acc, cid],
  )).rows[0];
  if (!row) {
    throw new GameError('item_unavailable', 'That durable tool is not active in your unescrowed inventory.');
  }
  const tpl = String(row.template_id);
  if (!allowedTemplates.includes(tpl)) {
    throw new GameError('bad_tool', 'Only workshop durable tools can be listed on the tool exchange.');
  }
  const escrowOwnerId = `market_tool:${lid}`;
  await client.query(
    `UPDATE item_instances
        SET state='escrowed', owner_scope='operation', owner_id=$2, updated_at=now()
      WHERE id=$1`,
    [row.id, escrowOwnerId],
  );
  const eventId = crypto.randomUUID();
  const guardKey = `mkt_escrow:${row.id}:${lid}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'escrow_item', 'operation', $2, $3, $4, '{}', now())`,
    [guardKey, escrowOwnerId, reqHash, row.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
        from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'escrowed:0', 'escrowed', 'transferred', $2, $3, 'standard',
             $4, $5, 'operation', $6, 'market_tool_list', $7)`,
    [eventId, row.id, tpl, String(row.owner_scope), String(row.owner_id), escrowOwnerId, guardKey],
  );
  const durability = row.remaining == null ? defaultMaxDurability : Math.max(0, Number(row.remaining));
  return { itemId: String(row.id), templateId: tpl, durability };
}

export async function releaseMarketEscrowedItem(
  client: Queryable,
  listingId: string,
  toAccountId: string,
  itemId: string,
  reason: 'market_tool_buy' | 'market_tool_cancel',
): Promise<ItemInstanceView> {
  const lid = String(listingId || '').trim();
  const toAcc = String(toAccountId || '').trim();
  const id = String(itemId || '').trim();
  const escrowOwnerId = `market_tool:${lid}`;
  const res = await client.query<{
    id: string;
    template_id: string;
    state: string;
    created_at: string | Date;
    updated_at: string | Date;
  }>(
    `UPDATE item_instances
        SET state='active', owner_scope='account', owner_id=$3, updated_at=now()
      WHERE id=$1 AND state='escrowed' AND owner_scope='operation' AND owner_id=$2
      RETURNING id, template_id, state, created_at, updated_at`,
    [id, escrowOwnerId, toAcc],
  );
  if (!res.rowCount) {
    throw new GameError('item_unavailable', 'That escrowed tool could not be released.');
  }
  const r = res.rows[0];
  const eventId = crypto.randomUUID();
  const guardKey = `mkt_release:${r.id}:${lid}:${reason}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'release_escrow', 'account', $2, $3, $4, '{}', now())`,
    [guardKey, toAcc, reqHash, r.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
        from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
     VALUES ($1, 'released:0', 'released', 'transferred', $2, $3, 'standard',
             'operation', $4, 'account', $5, $6, $7)`,
    [eventId, r.id, r.template_id, escrowOwnerId, toAcc, reason, guardKey],
  );
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    state: r.state as ItemInstanceState,
    escrowed: false,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function recordConsumedItemAudit(
  client: Queryable,
  item: { id: string; templateId: string; ownerScope: string; ownerId: string },
  reason: string,
): Promise<boolean> {
  const existing = (await client.query(
    `SELECT 1 FROM item_events WHERE item_id=$1 AND event_kind='consumed' LIMIT 1`,
    [item.id],
  )).rows[0];
  if (existing) return false;
  const eventId = crypto.randomUUID();
  const guardKey = `consume:${item.id}:${eventId}`;
  const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
  await client.query(
    `INSERT INTO item_mutation_guards
       (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
     VALUES ($1, 'consume_item', $2, $3, $4, $5, '{}', now())`,
    [guardKey, item.ownerScope, item.ownerId, reqHash, item.id],
  );
  await client.query(
    `INSERT INTO item_events
       (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
        from_owner_scope, from_owner_id, reason, idempotency_key)
     VALUES ($1, 'consumed:0', 'consumed', 'consumed', $2, $3, 'standard',
             $4, $5, $6, $7)`,
    [eventId, item.id, item.templateId, item.ownerScope, item.ownerId, reason, guardKey],
  );
  return true;
}
