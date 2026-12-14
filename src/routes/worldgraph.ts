import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Phase 1 world-graph HTTP routes — direct SQL transactions over conserved items and mystery journals.
import crypto from 'node:crypto';
import * as G from '../game.ts';
import { inventoryBoard, transferItem } from '../items.ts';
import {
  ITEM_TEMPLATES,
  decorateInventory,
  recipeCatalogView,
  mysteryCatalogForCharacter,
  historicalMysteriesForAccount,
  loadMysteryProjection,
  startMysteryInstance,
  completeMysteryNode,
  cancelMysteryInstance,
  salvageGarageCar,
  executeCraftRecipe,
  cityOpportunitiesBoard,
  getHomeInterior,
  activateHomeInterior,
  updateHomeLayout,
  hostHomeActivity,
  solveHomeActivity,
  cityEncountersBoard,
  startCityEncounter,
  actCityEncounter,
  cityNpcGraphDetail,
  listCityHomes,
  getHomeInvitations,
  createHomeInvitation,
  respondHomeInvitation,
  getHomeRecovery,
  getHomeActivityHistory,
} from '../worldgraph.ts';

export const WORLD_GRAPH_CAPABILITIES = Object.freeze({
  directOnly: true,
  inventory: '/v1/worldgraph/inventory',
  recipes: '/v1/worldgraph/recipes',
  mysteries: '/v1/worldgraph/mysteries',
  operations: '/v1/worldgraph/operations',
});

export function innerIdempotencyKey(accountId: DomainValue, externalKey: DomainValue) {
  if (typeof externalKey !== 'string' || !externalKey.trim() || externalKey.trim() !== externalKey || externalKey.length > 200) {
    throw new G.GameError('bad_idempotency_key', 'Idempotency-Key must be a non-empty canonical string of at most 200 characters.');
  }
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify(['omerta-worldgraph-http-v1', accountId, externalKey]))
    .digest('hex');
  return `worldgraph:http:v1:${digest}`;
}

async function requireKey(req: DomainValue) {
  innerIdempotencyKey(req.user.sub, req.headers['idempotency-key']);
}

function assertStrictBody(allowedKeys: readonly string[]) {
  const allowed = new Set(allowedKeys);
  return async (req: DomainValue) => {
    const body = req.body;
    if (body === undefined || body === null) return;
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new G.GameError('bad_request', 'Request body must be a JSON object.');
    }
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        throw new G.GameError('bad_request', `Unexpected request body field: ${key}.`);
      }
    }
  };
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  const mutEmpty = { preHandler: [auth, requireKey, assertStrictBody([])] };
  const mutComplete = { preHandler: [auth, requireKey, assertStrictBody(['interactionId'])] };
  const mutCancel = { preHandler: [auth, requireKey, assertStrictBody(['instanceId'])] };

  app.get('/v1/worldgraph/inventory', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => {
      const account = decorateInventory(await inventoryBoard(client, { scope: 'account', id: req.user.sub }), { assignable: true });
      const carried = decorateInventory(await inventoryBoard(client, { scope: 'character', id: ch.id }));
      return { ...account, currentCharacterItems: carried.items, currentCharacterStacks: carried.stacks };
    }).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/items/:itemId/assign-current-character', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => {
      G.assertStreetActor(ch);
      const row = (await client.query(
        `SELECT template_id FROM item_instances
          WHERE id=$1 AND owner_scope='account' AND owner_id=$2 AND state='active'
            AND NOT EXISTS (SELECT 1 FROM operation_escrow e WHERE e.item_id = item_instances.id)
          FOR UPDATE`,
        [req.params.itemId, req.user.sub],
      )).rows[0];
      if (!row || !ITEM_TEMPLATES[row.template_id]?.characterAssignable) {
        throw new G.GameError('item_assignment_unavailable', 'That item cannot be assigned to the current character.');
      }
      const item = await transferItem(client, { scope: 'account', id: req.user.sub }, { scope: 'character', id: ch.id }, req.params.itemId);
      return { ok: true, kind: 'assign_current_character', item };
    }));

  app.get('/v1/worldgraph/recipes', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [req.user.sub])).rows[0];
      return {
        recipes: recipeCatalogView(ch, h.owned, await inventoryBoard(client, { scope: 'account', id: req.user.sub }), hl?.heirloom_car_id || null),
      };
    }).then((r: DomainValue) => ({ recipes: r.recipes })));

  app.post('/v1/worldgraph/recipes/:recipeId/craft', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      executeCraftRecipe(client, req.user.sub, ch, h, req.params.recipeId)));

  app.post('/v1/worldgraph/recipes/:recipeId/salvage/:carId', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      salvageGarageCar(client, req.user.sub, ch, h, req.params.recipeId, req.params.carId)));

  app.get('/v1/worldgraph/mysteries', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => ({
      mysteries: await mysteryCatalogForCharacter(client, req.user.sub, ch),
      historicalInstances: await historicalMysteriesForAccount(client, req.user.sub, ch),
    })).then((r: DomainValue) => ({ mysteries: r.mysteries, historicalInstances: r.historicalInstances })));

  app.get('/v1/worldgraph/mysteries/:graphId', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      loadMysteryProjection(client, req.user.sub, ch, req.params.graphId)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/mysteries/:graphId/start', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      startMysteryInstance(client, req.user.sub, ch, req.params.graphId)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/mysteries/:graphId/nodes/:nodeId/complete', mutComplete, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      completeMysteryNode(client, req.user.sub, ch, req.params.graphId, req.params.nodeId, req.body?.interactionId)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/mysteries/:graphId/cancel', mutCancel, async (req: DomainValue) => {
    const instanceId = typeof req.body?.instanceId === 'string' ? req.body.instanceId.trim() : '';
    if (!instanceId) {
      throw new G.GameError('mystery_unavailable', 'That mystery instance is unavailable.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await cancelMysteryInstance(client, req.user.sub, req.params.graphId, instanceId);
      await client.query('COMMIT');
      return res;
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw G.deadlockToRetry(e);
    } finally {
      client.release();
    }
  });

  app.get('/v1/worldgraph/operations', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async () => ({
      operations: [],
      recoverableOperations: [],
    })).then((r: DomainValue) => ({ operations: r.operations, recoverableOperations: r.recoverableOperations })));

  app.get('/v1/worldgraph/operations/:operationId', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    await G.readCharacter(pool, req.user.sub, async () => ({}));
    return reply.code(404).send({ error: 'operation_unavailable', message: 'That crew operation is not active on your board.' });
  });

  app.get('/v1/worldgraph/operations/:operationId/role', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    await G.readCharacter(pool, req.user.sub, async () => ({}));
    return reply.code(404).send({ error: 'operation_unavailable', message: 'No active role assignment exists for that operation.' });
  });

  app.get('/v1/city/opportunities', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      cityOpportunitiesBoard(client, ch, h.acct, h.owned)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/opportunities/npcs/:npcId/graphs/:graphRef', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      cityNpcGraphDetail(client, req.user.sub, ch, req.params.npcId, req.params.graphRef)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/encounters', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      cityEncountersBoard(client, ch)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/city/encounters/start', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      startCityEncounter(client, ch, req.body || {})));

  app.post('/v1/city/encounters/:id/act', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      actCityEncounter(client, ch, req.params.id, req.body || {})));

  app.get('/v1/city/homes', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      listCityHomes(client, ch, req.query?.district)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/home/interior', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      getHomeInterior(client, ch, req.query?.homeKey)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/home/invitations', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      getHomeInvitations(client, ch, req.query?.homeKey)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/city/home/invitations', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      createHomeInvitation(client, ch, req.body || {})));

  app.post('/v1/city/home/invitations/:id/respond', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      respondHomeInvitation(client, ch, req.params.id, req.body || {})));

  app.get('/v1/city/home/recovery', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      getHomeRecovery(client, ch)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/home/activity-history', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      getHomeActivityHistory(client, ch)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/city/home/activate', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      activateHomeInterior(ch, { homeKey: req.body?.homeKey, furnishings: req.body?.furnishings, layout: req.body?.layout }, client)));

  app.post('/v1/city/home/layout', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      updateHomeLayout(ch, { homeKey: req.body?.homeKey, furnishings: req.body?.furnishings, layout: req.body?.layout }, client)));

  app.post('/v1/city/home/host', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      hostHomeActivity(ch, { homeKey: req.body?.homeKey, puzzleId: req.body?.puzzleId }, client)));

  app.post('/v1/city/home/activities/:activityId/solve', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      solveHomeActivity(ch, req.params.activityId, { answer: req.body?.answer }, client, h)));
}
