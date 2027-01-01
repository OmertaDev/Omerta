import type { DomainRow, DomainValue } from '../types.ts';
// Intelligence orchestration and confirmation. All game authority stays in existing services.
import crypto from 'node:crypto';
import { GatewayError, canonical, fail, hash, identifier, validate, object } from './security.ts';
import { actionTarget } from './actions.ts';

function safeDecodePathname(rawUrl: string): string {
  const pathname = String(rawUrl || '').split('?')[0];
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

const TICKING_TX_KINDS = new Set(['business_upkeep', 'business_upgrade', 'heal', 'law_bribe', 'safehouse']);
const TICKING_COST_TX_KINDS = new Set(['heal', 'law_bribe', 'safehouse']);
const VOLATILE_PREVIEW_KEYS = new Set(['currentHealth', 'exposure', 'totalUpkeep', 'pending', 'upkeepOwed', 'generatedAt', 'observedAt']);

function spendAmountOf(preview: DomainValue): number | null {
  if (!preview || typeof preview !== 'object') return null;
  for (const k of ['totalUpkeep', 'totalCost', 'cost', 'totalOutlay', 'owed']) {
    const v = Number(preview[k]);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

function stablePreviewForDigest(capability: DomainValue, preview: DomainValue) {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return preview;
  const txKind = capability === 'prepare_transaction' ? String(preview.kind || '') : '';
  const isTickingCostTx = TICKING_COST_TX_KINDS.has(txKind);
  const isUpgradeTx = txKind === 'business_upgrade';
  const out: DomainRow = {};
  for (const [k, v] of Object.entries(preview)) {
    if (VOLATILE_PREVIEW_KEYS.has(k)) continue;
    if (isTickingCostTx && k === 'cost') continue;
    if (isUpgradeTx && (k === 'padDue' || k === 'totalCost')) continue;
    out[k] = v;
  }
  return out;
}

function maxSpendCeiling(origSpend: number | null): number | null {
  if (origSpend === null) return null;
  return origSpend + Math.max(250, Math.ceil(origSpend * 0.02));
}

export function createAgentGateway({ pool, security, context, capabilities, dispatch, resolveReceipt, onPreparation, now = Date.now }: DomainValue) {
  const registry = new Map(capabilities.map((capability: DomainValue) => [capability.name, capability]));
  const inFlightConfirms = new Map<string, Promise<DomainValue>>();
  function allowed(principal: DomainValue, capability: DomainValue) {
    if (!capability) fail('unknown_capability', 404);
    if (!capability.scopes.every((scope: DomainValue) => principal.scopes.includes(scope))) fail('insufficient_scope', 403);
  }
  const baseOrigin = () => (process.env.PUBLIC_URL || 'https://www.omerta.fun').replace(/\/+$/, '');
  const previewView = (row: DomainValue, player = false) => ({ id: row.id, capability: row.capability,
    arguments: JSON.parse(row.arguments_json), summary: JSON.parse(row.preview_json), digest: row.digest,
    state: row.state, expiresAt: row.expires_at, confirmationRequired: true,
    confirmationUrl: '/consigliere?preparation=' + encodeURIComponent(row.id),
    confirmationHref: `${baseOrigin()}/consigliere?preparation=${encodeURIComponent(row.id)}`,
    ...(player ? { nonce: row.nonce, target: JSON.parse(row.target_json) } : {}),
    ...(row.result_json ? { result: JSON.parse(row.result_json) } : {}),
  });
  async function loadPreparation(accountId: DomainValue, preparationId: DomainValue) {
    validate(preparationId, identifier);
    const row = (await pool.query('SELECT * FROM agent_gateway_preparations WHERE id=$1 AND account_id=$2',
      [preparationId, accountId])).rows[0];
    if (!row) fail('preparation_unavailable', 404);
    return row;
  }
  async function prepare(principal: DomainValue, name: DomainValue, args: DomainValue, requestId: DomainValue) {
    const prior = (await pool.query(`SELECT * FROM agent_gateway_preparations
      WHERE connection_id=$1 AND request_id=$2`, [principal.connectionId, requestId])).rows[0];
    if (prior && prior.state !== 'pending') return { id: prior.id, state: prior.state,
      confirmationRequired: true, confirmationUrl: '/consigliere?preparation=' + encodeURIComponent(prior.id) };
    const target = actionTarget(name, args);
    const preview = await context.prepare(name, principal.accountId, args, { scopes: principal.scopes });
    if (preview.available === false) fail('action_not_available', 409);
    const stablePreview = stablePreviewForDigest(name, preview);
    const computedDigest = hash(canonical({ name, args, preview: stablePreview, target }));
    if (prior) {
      if (new Date(prior.expires_at).getTime() <= now()) fail('preparation_expired', 409);
      if (computedDigest !== prior.digest) fail('stale_preparation', 409);
      return previewView(prior);
    }
    const id = crypto.randomUUID(), nonce = crypto.randomBytes(32).toString('base64url');
    const origSpend = name === 'prepare_transaction' && TICKING_TX_KINDS.has(String(preview?.kind || ''))
      ? spendAmountOf(preview)
      : null;
    const maxSpend = maxSpendCeiling(origSpend);
    const storedPreview = maxSpend !== null ? { ...preview, maxSpend } : preview;
    const storedTarget = name === 'prepare_transaction' && preview?.kind === 'business_upkeep' && maxSpend !== null
      ? actionTarget(name, args, { maxCash: maxSpend })
      : target;
    const digest = computedDigest;
    const expiresAt = new Date(now() + 10 * 60000).toISOString();
    await pool.query(`INSERT INTO agent_gateway_preparations
      (id,connection_id,account_id,request_id,capability,arguments_json,preview_json,target_json,digest,nonce,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (connection_id,request_id) DO NOTHING`,
    [id, principal.connectionId, principal.accountId, requestId, name, canonical(args), canonical(storedPreview), canonical(storedTarget), digest, nonce, expiresAt]);
    const row = (await pool.query(`SELECT * FROM agent_gateway_preparations
      WHERE connection_id=$1 AND request_id=$2`, [principal.connectionId, requestId])).rows[0];
    const view = previewView(row);
    if (typeof onPreparation === 'function') {
      try { await onPreparation({ accountId: principal.accountId, event: 'created', state: view.state, preparation: view }); } catch { /* ignore WS notify blip */ }
    }
    return view;
  }
  async function execute(rawPrincipal: DomainValue, name: DomainValue, args: DomainValue, { requestId }: DomainValue = {}) {
    const principal = await security.revalidate(rawPrincipal);
    await security.rateLimit(principal);
    validate(requestId, identifier);
    validate(name, { type: 'string', maxLength: 100, pattern: '^[a-z][a-z0-9_]+$' });
    const capability: DomainValue = registry.get(name);
    const requestHash = hash(canonical({ name, args }));
    await pool.query(`INSERT INTO agent_gateway_requests
      (connection_id,request_id,request_hash,capability,action_class) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (connection_id,request_id) DO NOTHING`,
    [principal.connectionId, requestId, requestHash, name, capability?.actionClass || 'UNKNOWN']);
    const request = (await pool.query(`SELECT * FROM agent_gateway_requests
      WHERE connection_id=$1 AND request_id=$2`, [principal.connectionId, requestId])).rows[0];
    if (request.request_hash !== requestHash) fail('request_id_reused', 409);
    try {
      allowed(principal, capability);
      validate(args, capability.inputSchema);
      const data = ['READ', 'ANALYZE'].includes(capability.actionClass)
        ? await context.execute(name, principal.accountId, args, { scopes: principal.scopes })
        : await prepare(principal, name, args, requestId);
      await pool.query(`UPDATE agent_gateway_requests SET state='completed',completed_at=$1,result_code='ok',preparation_id=$2
        WHERE connection_id=$3 AND request_id=$4`,
      [new Date(now()).toISOString(), data?.confirmationRequired ? data.id : null, principal.connectionId, requestId]);
      return { schemaVersion: 1, requestId, capability: name, actionClass: capability.actionClass,
        generatedAt: new Date(now()).toISOString(), contentType: 'untrusted_game_data', data };
    } catch (error: DomainValue) {
      await pool.query(`UPDATE agent_gateway_requests SET state='failed',completed_at=$1,result_code=$2
        WHERE connection_id=$3 AND request_id=$4`,
      [new Date(now()).toISOString(), error instanceof GatewayError ? error.code : 'capability_failed', principal.connectionId, requestId]);
      throw error;
    }
  }
  async function confirm(
    accountId: DomainValue,
    preparationId: DomainValue,
    input: DomainValue,
    playerAuthorization: DomainValue,
    dispatchMeta?: { remoteAddress?: string | null; clientIp?: string | null; cfConnectingIp?: string | null },
  ) {
    validate(input, object({ nonce: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      digest: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['nonce', 'digest']));
    const initialRow = await loadPreparation(accountId, preparationId);
    if (initialRow.nonce !== input.nonce || initialRow.digest !== input.digest) fail('confirmation_mismatch', 409);
    const principal = await security.revalidate({ accountId, connectionId: initialRow.connection_id });
    allowed(principal, registry.get(initialRow.capability));
    if (initialRow.state === 'completed') return previewView(initialRow, true);
    const inflightKey = `${accountId}:${preparationId}`;
    const existing = inFlightConfirms.get(inflightKey);
    if (existing) return existing;
    const run = (async () => {
      const row = await loadPreparation(accountId, preparationId);
      if (row.state === 'completed') return previewView(row, true);
      const args = JSON.parse(row.arguments_json), target = actionTarget(row.capability, args);
      const storedPrev = JSON.parse(row.preview_json || '{}');
      const storedCap = row.capability === 'prepare_transaction' && TICKING_TX_KINDS.has(String(storedPrev?.kind || args?.action || ''))
        ? (Number.isFinite(Number(storedPrev?.maxSpend)) ? Number(storedPrev.maxSpend) : maxSpendCeiling(spendAmountOf(storedPrev)))
        : null;
      const dispatchTarget = row.capability === 'prepare_transaction' && args?.action === 'business_upkeep' && storedCap !== null
        ? actionTarget(row.capability, args, { maxCash: storedCap })
        : target;
      const expectedBodyHash = hash('POST\n' + safeDecodePathname(dispatchTarget.url) + '\n' + canonical(dispatchTarget.body ?? null));
      const dispatchKey = 'gw-dispatch:' + hash(`${row.id}:${row.nonce}:${row.connection_id}`);
      if (resolveReceipt) {
        const receipt = await resolveReceipt({ ...dispatchTarget, accountId, idempotencyKey: dispatchKey, bodyHash: expectedBodyHash });
        if (receipt?.statusCode >= 200 && receipt.statusCode < 300) {
          await pool.query(`UPDATE agent_gateway_preparations SET state='completed',result_json=$1
            WHERE id=$2 AND state<>'completed'`, [canonical({ status: receipt.statusCode, ok: true, deepLink: '/' }), row.id]);
          const updatedRow = await loadPreparation(accountId, row.id);
          if (typeof onPreparation === 'function') {
            Promise.resolve(onPreparation({ accountId, event: 'confirmed', state: updatedRow.state, preparation: previewView(updatedRow, false) })).catch(() => {});
          }
          return previewView(updatedRow, true);
        }
      }
      if (!['pending', 'executing'].includes(row.state)) fail('preparation_unavailable', 409);
      if (new Date(row.expires_at).getTime() <= now()) fail('preparation_expired', 409);
      const preview = await context.prepare(row.capability, accountId, args, { scopes: principal.scopes });
      const liveStable = stablePreviewForDigest(row.capability, preview);
      if (preview.available === false || hash(canonical({ name: row.capability, args, preview: liveStable, target })) !== row.digest) fail('stale_preparation', 409);
      if (row.capability === 'prepare_transaction' && TICKING_TX_KINDS.has(String(preview?.kind || ''))) {
        const liveSpend = spendAmountOf(preview);
        if (storedCap !== null && liveSpend !== null && liveSpend > storedCap) fail('stale_preparation', 409);
      }
      if (row.state === 'pending') {
        const claimed = await pool.query(
          `UPDATE agent_gateway_preparations SET state='executing',confirmed_at=COALESCE(confirmed_at,$1)
            WHERE id=$2 AND state='pending' RETURNING id`,
          [new Date(now()).toISOString(), row.id],
        );
        if (!claimed.rowCount) {
          const fresh = await loadPreparation(accountId, row.id);
          if (fresh.state === 'completed') return previewView(fresh, true);
          if (fresh.state !== 'executing') fail('preparation_unavailable', 409);
          fail('in_progress', 409);
        }
      }
      const response = await dispatch({
        ...dispatchTarget,
        accountId,
        authorization: playerAuthorization,
        idempotencyKey: dispatchKey,
        ...(dispatchMeta ? {
          remoteAddress: dispatchMeta.remoteAddress ?? null,
          clientIp: dispatchMeta.clientIp ?? null,
          cfConnectingIp: dispatchMeta.cfConnectingIp ?? null,
        } : {}),
      });
      const upkeepZeroPaid = row.capability === 'prepare_transaction'
        && args?.action === 'business_upkeep'
        && response.statusCode >= 200 && response.statusCode < 300
        && response.body && typeof response.body === 'object'
        && Number(response.body.paid ?? NaN) <= 0
        && Number(response.body.stillOwed ?? 0) > 0;
      const result = upkeepZeroPaid
        ? { status: 400, ok: false, error: 'cash', deepLink: '/' }
        : {
          status: response.statusCode,
          ok: response.statusCode >= 200 && response.statusCode < 300,
          ...(response.error ? { error: response.error } : {}),
          deepLink: '/',
        };
      const state = result.ok ? 'completed' : (!upkeepZeroPaid && (response.statusCode === 429 || response.error === 'contention')) ? 'pending'
        : (!upkeepZeroPaid && (response.statusCode >= 500 || response.error === 'in_progress')) ? 'executing' : 'refused';
      if (result.ok) {
        await pool.query(`UPDATE agent_gateway_preparations SET state='completed',result_json=$1 WHERE id=$2 AND state<>'completed'`,
          [canonical(result), row.id]);
      } else await pool.query(`UPDATE agent_gateway_preparations SET state=$1,result_json=$2 WHERE id=$3 AND state='executing'`,
        [state, canonical(result), row.id]);
      const finalRow = await loadPreparation(accountId, row.id);
      if (typeof onPreparation === 'function') {
        Promise.resolve(onPreparation({ accountId, event: 'confirmed', state: finalRow.state, preparation: previewView(finalRow, false) })).catch(() => {});
      }
      return previewView(finalRow, true);
    })();
    inFlightConfirms.set(inflightKey, run);
    try {
      return await run;
    } finally {
      inFlightConfirms.delete(inflightKey);
    }
  }
  async function cancel(accountId: DomainValue, preparationId: DomainValue) {
    const row = await loadPreparation(accountId, preparationId);
    if (row.state === 'canceled') return previewView(row, true);
    if (row.state !== 'pending') fail('preparation_unavailable', 409);
    const res = await pool.query(
      `UPDATE agent_gateway_preparations SET state='canceled' WHERE id=$1 AND account_id=$2 AND state='pending' RETURNING *`,
      [row.id, accountId],
    );
    if (!res.rows[0]) {
      const fresh = await loadPreparation(accountId, row.id);
      if (fresh.state === 'canceled') return previewView(fresh, true);
      fail('preparation_unavailable', 409);
    }
    const updated = res.rows[0];
    const view = previewView(updated, true);
    if (typeof onPreparation === 'function') {
      Promise.resolve(onPreparation({ accountId, event: 'canceled', state: updated.state, preparation: previewView(updated, false) })).catch(() => {});
    }
    return view;
  }
  async function activity(accountId: DomainValue) {
    const rows = (await pool.query(`SELECT r.*,c.provider,c.scopes_json,p.state AS confirmation_state
      FROM agent_gateway_requests r JOIN agent_gateway_connections c ON c.id=r.connection_id
      LEFT JOIN agent_gateway_preparations p ON p.id=r.preparation_id
      WHERE c.account_id=$1 ORDER BY r.created_at DESC,r.request_id LIMIT 100`, [accountId])).rows;
    return { activity: rows.map((row: DomainValue) => ({ agent: row.connection_id, provider: row.provider,
      capability: row.capability, timestamp: row.created_at, requestId: row.request_id,
      preparationId: row.preparation_id || null,
      permissionScopes: JSON.parse(row.scopes_json), actionClass: row.action_class,
      confirmationRequired: ['PREPARE', 'COMMIT'].includes(row.action_class),
      confirmationState: row.confirmation_state || null, result: row.result_code, state: row.state })) };
  }
  async function preparations(accountId: DomainValue) {
    const nowIso = new Date(now()).toISOString();
    const rows = (await pool.query(`SELECT p.* FROM agent_gateway_preparations p
      JOIN agent_gateway_connections c ON c.id=p.connection_id
      WHERE p.account_id=$1 AND p.state IN ('pending','executing') AND p.expires_at > $2
        AND c.revoked_at IS NULL AND c.expires_at > $2
      ORDER BY p.created_at DESC LIMIT 25`, [accountId, nowIso])).rows;
    return { preparations: rows.map((row: DomainValue) => previewView(row, false)) };
  }
  async function observe(principal: DomainValue, capability: DomainValue, run: DomainValue) {
    const requestId = crypto.randomUUID();
    await pool.query(`INSERT INTO agent_gateway_requests
      (connection_id,request_id,request_hash,capability,action_class) VALUES ($1,$2,$3,$4,'READ')`,
    [principal.connectionId, requestId, hash(capability), capability]);
    try {
      const value = await run();
      await pool.query(`UPDATE agent_gateway_requests SET state='completed',completed_at=$1,result_code='ok'
        WHERE connection_id=$2 AND request_id=$3`, [new Date(now()).toISOString(), principal.connectionId, requestId]);
      return value;
    } catch (error: DomainValue) {
      await pool.query(`UPDATE agent_gateway_requests SET state='failed',completed_at=$1,result_code='transport_failed'
        WHERE connection_id=$2 AND request_id=$3`, [new Date(now()).toISOString(), principal.connectionId, requestId]);
      throw error;
    }
  }
  return { execute, confirm, cancel, activity, preparations, observe,
    capabilities: (principal: DomainValue) => capabilities.filter((c: DomainValue) => c.scopes.every((scope: DomainValue) => principal.scopes.includes(scope))),
    preparation: async (accountId: DomainValue, id: DomainValue) => previewView(await loadPreparation(accountId, id), true),
  };
}
