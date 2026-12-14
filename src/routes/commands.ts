import type { DbPool, DomainRow, DomainValue } from '../types.ts';
// Compact player & world command projection + UI workspace state routes.
import * as G from '../game.ts';
import { isDbDown } from '../dbhealth.ts';
import { reportUnhandledError } from '../observability.ts';

function safeError(error: DomainValue, req: DomainValue, reply: DomainValue) {
  reply.header('cache-control', 'no-store');
  if (error?.statusCode === 401) return reply.code(401).send({ error: 'unauthorized', message: 'A valid bearer token is required.' });
  if (isDbDown(error)) return reply.code(503).send({ error: 'db_down', message: 'The database is temporarily unavailable.' });
  if (error?.code === 'no_character') return reply.code(404).send({ error: 'no_character', message: 'Create a character first.' });
  if (error?.code === 'bad_command_request') return reply.code(400).send({ error: 'bad_command_request', message: 'Invalid command request.' });
  if (['contention', '40001', '40P01', '55P03'].includes(error?.code)) {
    return reply.code(409).send({ error: 'contention', message: 'Refresh before trying again.' });
  }
  if (error instanceof G.GameError) {
    return reply.code(400).send({ error: error.code || 'bad_request', message: error.message || 'Invalid command request.' });
  }
  const status = Number(error?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return reply.code(status).send({
      error: typeof error?.code === 'string' && /^[A-Za-z0-9_]+$/.test(error.code) ? error.code : 'bad_request',
      message: error?.message || 'Invalid request.',
    });
  }
  void reportUnhandledError(error, {
    service: 'omerta-api',
    surface: 'commands',
    method: req?.method,
    url: req?.url,
    reqId: req?.reqId,
    statusCode: 500,
  });
  return reply.code(500).send({ error: 'internal', message: 'The view could not be loaded.' });
}

async function buildWorldBoard(pool: DbPool, accountId: DomainValue, readPlayer: DomainValue) {
  const sheet = readPlayer
    ? await readPlayer(accountId)
    : await G.readCharacter(pool, accountId, async () => ({}));
  if (!sheet || typeof sheet !== 'object') {
    throw new G.GameError('no_character', 'Create a character first.');
  }
  const character = sheet.character || sheet;
  const gang = character.gang;
  const family = gang && typeof gang === 'object'
    ? { id: gang.id, name: gang.name, role: gang.role, relations: [] }
    : gang
      ? { id: character.gangId, name: gang, role: character.gangRole, relations: [] }
      : null;
  let crew = character.crew && typeof character.crew === 'object' ? character.crew : null;
  if (!crew && typeof pool?.query === 'function') {
    const crewRow = (await pool.query(
      'SELECT c.id, c.name, c.leader_account FROM crew_members m JOIN crews c ON c.id = m.crew_id WHERE m.account_id = $1 LIMIT 1',
      [accountId],
    )).rows[0];
    if (crewRow) {
      crew = { id: crewRow.id, name: crewRow.name, role: crewRow.leader_account === accountId ? 'leader' : 'member' };
    }
  }
  return {
    schemaVersion: 1,
    commandSchemaVersion: 1,
    asOf: Date.now(),
    player: { id: String(accountId), character },
    commands: [],
    commandsTruncated: false,
    opportunities: [],
    waiting: [],
    crew,
    family,
    operations: { catalog: [], instances: [] },
    discovery: { instances: [] },
    knowledge: { claims: [] },
    cases: { catalog: [], selected: null },
  };
}

const FORBIDDEN_WORKSPACE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenWorkspaceKey(obj: DomainRow): boolean {
  return Object.hasOwn(obj, '__proto__') || Object.hasOwn(obj, 'constructor') || Object.hasOwn(obj, 'prototype');
}

function decodeWorkspace(row: DomainValue) {
  let values: DomainRow = {};
  try {
    const parsed = JSON.parse(row?.payload || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean: DomainRow = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        if (!FORBIDDEN_WORKSPACE_KEYS.has(k)) clean[k] = v;
      }
      values = clean;
    }
  } catch { /* ignore corrupt JSON */ }
  return { ok: true, version: 1, revision: Number(row?.revision || 0), values, updatedAt: row?.updated_at || null };
}

export function register(app: DomainValue, { pool, auth, readPlayer }: DomainValue) {
  app.get('/v1/projections/player', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    const result = readPlayer
      ? await readPlayer(req.user.sub)
      : await G.readCharacter(pool, req.user.sub, async () => ({}));
    return { schemaVersion: 1, asOf: Date.now(), player: result.character || result };
  });

  app.get('/v1/projections/world', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    return buildWorldBoard(pool, req.user.sub, readPlayer);
  });

  app.get('/v1/commands', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    return buildWorldBoard(pool, req.user.sub, readPlayer);
  });

  app.post('/v1/commands/observations', { preHandler: auth, errorHandler: safeError }, async (_req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    return { ok: true };
  });

  app.post('/v1/commands/execute', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    const executionId = req.body?.executionId;
    const confirmed = req.body?.confirmed;
    if (typeof executionId !== 'string' || !executionId || (confirmed !== undefined && typeof confirmed !== 'boolean')) {
      return reply.code(400).send({ error: 'bad_command_request', message: 'Invalid command request.' });
    }
    return reply.code(404).send({ error: 'command_not_found', message: 'That move is no longer available.' });
  });

  app.get('/v1/ux/workspace', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    const row = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [req.user.sub])).rows[0];
    return decodeWorkspace(row);
  });

  app.put('/v1/ux/workspace', { preHandler: auth, errorHandler: safeError }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isSafeInteger(body.revision) || body.revision < 0
      || !body.changes || typeof body.changes !== 'object' || Array.isArray(body.changes)
      || hasForbiddenWorkspaceKey(body.changes)) {
      return reply.code(400).send({ error: 'workspace_invalid' });
    }
    const row = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [req.user.sub])).rows[0];
    const current = decodeWorkspace(row);
    if (current.revision !== body.revision) return reply.code(409).send({ error: 'workspace_conflict', ...current });
    const merged = Object.assign(Object.create(null), current.values, body.changes);
    const payload = JSON.stringify(merged);
    if (Buffer.byteLength(payload) > 240000) return reply.code(400).send({ error: 'workspace_too_large' });
    const updated = row
      ? await pool.query('UPDATE ux_workspaces SET payload=$2, revision=revision+1, updated_at=now() WHERE account_id=$1 AND revision=$3 RETURNING revision, payload, updated_at', [req.user.sub, payload, body.revision])
      : await pool.query('INSERT INTO ux_workspaces (account_id, payload, revision) VALUES ($1, $2, 1) ON CONFLICT (account_id) DO NOTHING RETURNING revision, payload, updated_at', [req.user.sub, payload]);
    if (!updated.rowCount) {
      const latest = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [req.user.sub])).rows[0];
      return reply.code(409).send({ error: 'workspace_conflict', ...decodeWorkspace(latest) });
    }
    return decodeWorkspace(updated.rows[0]);
  });
}
