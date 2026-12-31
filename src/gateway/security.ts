import type { DomainValue } from '../types.ts';
// Delegated credentials are opaque, revocable, scoped, and unusable as game JWTs.
import crypto from 'node:crypto';

export const SCOPES = Object.freeze([
  'omerta.player.read', 'omerta.inventory.read', 'omerta.world.read', 'omerta.social.read',
  'omerta.mysteries.read', 'omerta.economy.read', 'omerta.coordination.read',
  'omerta.coordination.prepare', 'omerta.actions.prepare', 'omerta.actions.commit',
]);
export const DEFAULT_SCOPES = Object.freeze(['omerta.player.read', 'omerta.world.read']);
export class GatewayError extends Error {
  code: string;
  statusCode: number;
  constructor(code: string, statusCode = 400) { super(code); this.code = code; this.statusCode = statusCode; }
}
export const fail = (code: string, status = 400): never => { throw new GatewayError(code, status); };
export const hash = (value: DomainValue) => crypto.createHash('sha256').update(value).digest('hex');
export function canonical(value: DomainValue): DomainValue {
  if (Array.isArray(value)) {
    return '[' + value.map((entry: DomainValue) =>
      entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' ? 'null' : canonical(entry)
    ).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .filter((key: DomainValue) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
      .map((key: DomainValue): DomainValue => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function isValidIsoDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return false;
  return Number.isFinite(Date.parse(value));
}

export function validate(value: DomainValue, schema: DomainValue) {
  if (!schema) fail('invalid_arguments');
  if (schema.enum && !schema.enum.includes(value)) fail('invalid_arguments');
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_arguments');
    if ((schema.required || []).some((key: DomainValue) => !Object.hasOwn(value, key))) fail('invalid_arguments');
    for (const [key, entry] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) fail('invalid_arguments');
      validate(entry, schema.properties[key]);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems || 0)
        || value.length > (schema.maxItems ?? 100)) fail('invalid_arguments');
    if (schema.uniqueItems && new Set(value.map(canonical)).size !== value.length) fail('invalid_arguments');
    value.forEach((entry: DomainValue) => validate(entry, schema.items));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length < (schema.minLength || 0)
        || value.length > (schema.maxLength ?? 4096)
        || (schema.pattern && !new RegExp(schema.pattern).test(value))
        || (schema.format === 'date-time' && !isValidIsoDateTime(value))) fail('invalid_arguments');
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)
        || (schema.type === 'integer' && !Number.isSafeInteger(value))
        || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail('invalid_arguments');
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') fail('invalid_arguments');
  } else fail('invalid_arguments');
  return value;
}
export const identifier = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[!-~]+$' };
export const object = (properties: DomainValue = {}, required: DomainValue = []) => ({ type: 'object', additionalProperties: false, properties, required });
export const connectionInput = object({
  provider: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,39}$', maxLength: 40 },
  label: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[^\\x00-\\x1f\\x7f]+$' },
  scopes: { type: 'array', minItems: 1, maxItems: SCOPES.length, uniqueItems: true, items: { type: 'string', enum: SCOPES } },
  expiresInSeconds: { type: 'integer', minimum: 300, maximum: 604800 },
}, ['provider', 'label', 'scopes']);

const connectionView = (row: DomainValue) => ({ id: row.id, provider: row.provider, label: row.label,
  scopes: JSON.parse(row.scopes_json), createdAt: row.created_at, expiresAt: row.expires_at,
  revokedAt: row.revoked_at });

export function createGatewaySecurity({ pool, now = Date.now }: DomainValue) {
  async function revalidate(principal: DomainValue) {
    if (!principal?.connectionId || !principal?.accountId) fail('invalid_token', 401);
    const row = (await pool.query(`SELECT c.*,a.status AS account_status,a.token_version AS current_version,
        COALESCE(ap.agent_flag,false) AS agent_flag
      FROM agent_gateway_connections c
      JOIN accounts a ON a.id=c.account_id
      LEFT JOIN account_persistent ap ON ap.account_id=a.id
      WHERE c.id=$1`,
    [principal.connectionId])).rows[0];
    if (!row || row.account_id !== principal.accountId || row.revoked_at || row.account_status !== 'active'
        || row.agent_flag === true
        || new Date(row.expires_at).getTime() <= now()
        || Number(row.token_version) !== Number(row.current_version)) fail('invalid_token', 401);
    return { accountId: row.account_id, connectionId: row.id, provider: row.provider,
      scopes: JSON.parse(row.scopes_json), tokenVersion: Number(row.token_version), expiresAt: row.expires_at };
  }
  async function authenticate(authorization: DomainValue, provider: DomainValue) {
    if (typeof authorization !== 'string') return fail('invalid_token', 401);
    const m = /^Bearer\s+(ogw_[A-Za-z0-9_-]{43})$/i.exec(authorization.trim());
    if (!m) return fail('invalid_token', 401);
    const digest = hash(m[1]);
    const row = (await pool.query('SELECT id,account_id FROM agent_gateway_connections WHERE token_hash=$1', [digest])).rows[0];
    const principal = await revalidate({ connectionId: row?.id, accountId: row?.account_id });
    if (provider && principal.provider !== provider) fail('provider_mismatch', 403);
    return principal;
  }
  const MAX_ACTIVE_CONNECTIONS = 20;
  async function create(accountId: DomainValue, input: DomainValue) {
    validate(input, connectionInput);
    const run = async (db: DomainValue, locked: boolean) => {
      const account = (await db.query(
        locked
          ? `SELECT a.status, a.token_version, COALESCE(ap.agent_flag,false) AS agent_flag
               FROM accounts a LEFT JOIN account_persistent ap ON ap.account_id=a.id
              WHERE a.id=$1 FOR UPDATE OF a`
          : `SELECT a.status, a.token_version, COALESCE(ap.agent_flag,false) AS agent_flag
               FROM accounts a LEFT JOIN account_persistent ap ON ap.account_id=a.id
              WHERE a.id=$1`,
        [accountId],
      )).rows[0];
      if (!account || account.status !== 'active') fail('account_unavailable', 403);
      if (account.agent_flag === true) fail('player_confirmation_required', 403);
      const nowIso = new Date(now()).toISOString();
      const activeCount = Number((await db.query(
        `SELECT COUNT(*)::int AS n FROM agent_gateway_connections
          WHERE account_id=$1 AND revoked_at IS NULL AND expires_at > $2 AND token_version=$3`,
        [accountId, nowIso, account.token_version],
      )).rows[0]?.n || 0);
      if (activeCount >= MAX_ACTIVE_CONNECTIONS) fail('too_many_connections', 409);
      const id = crypto.randomUUID(), token = 'ogw_' + crypto.randomBytes(32).toString('base64url');
      const expiresAt = new Date(now() + (input.expiresInSeconds || 86400) * 1000).toISOString();
      const createdAt = nowIso;
      await db.query(`INSERT INTO agent_gateway_connections
        (id,account_id,provider,label,scopes_json,token_hash,token_version,created_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, accountId, input.provider, input.label, JSON.stringify(input.scopes), hash(token), account.token_version, createdAt, expiresAt]);
      return { connection: { id, provider: input.provider, label: input.label, scopes: input.scopes, createdAt, expiresAt, revokedAt: null }, token };
    };
    if (typeof pool.connect !== 'function') return run(pool, false);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client, true);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async function list(accountId: DomainValue) {
    const nowIso = new Date(now()).toISOString();
    return { connections: (await pool.query(`SELECT c.*, a.token_version AS current_version
      FROM agent_gateway_connections c
      JOIN accounts a ON a.id=c.account_id
      WHERE c.account_id=$1
      ORDER BY (CASE WHEN c.revoked_at IS NULL AND c.expires_at > $2 AND c.token_version = a.token_version THEN 0 ELSE 1 END) ASC, c.created_at DESC, c.id
      LIMIT 100`, [accountId, nowIso])).rows.map((row: DomainValue) => ({
        ...connectionView(row),
        ...(row.revoked_at == null && Number(row.token_version) !== Number(row.current_version) ? { state: 'revoked' } : {}),
      })) };
  }
  async function revokeAll(accountId: DomainValue) {
    const result = await pool.query(`UPDATE agent_gateway_connections SET revoked_at=$1
      WHERE account_id=$2 AND revoked_at IS NULL`, [new Date(now()).toISOString(), accountId]);
    return { revokedCount: result.rowCount || 0 };
  }
  async function revoke(accountId: DomainValue, id: DomainValue) {
    validate(id, identifier);
    const result = await pool.query(`UPDATE agent_gateway_connections SET revoked_at=$1
      WHERE account_id=$2 AND id=$3 AND revoked_at IS NULL`, [new Date(now()).toISOString(), accountId, id]);
    return { revoked: result.rowCount > 0 };
  }
  async function rateLimit(principal: DomainValue) {
    const window = Math.floor(now() / 60000);
    await pool.query(`INSERT INTO agent_gateway_rate_buckets (account_id,window_id,used)
      VALUES ($1,$2,0) ON CONFLICT (account_id) DO NOTHING`, [principal.accountId, window]);
    await pool.query(`UPDATE agent_gateway_rate_buckets SET window_id=$1,used=0
      WHERE account_id=$2 AND window_id<$1`, [window, principal.accountId]);
    const taken = await pool.query(`UPDATE agent_gateway_rate_buckets SET used=used+1
      WHERE account_id=$1 AND window_id=$2 AND used<60 RETURNING used`, [principal.accountId, window]);
    if (!taken.rows.length) fail('rate_limited', 429);
  }
  return { authenticate, revalidate, create, list, revoke, revokeAll, rateLimit };
}
