import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Phase 1 world-graph HTTP routes — direct SQL transactions over conserved items and mystery journals.
import crypto from 'node:crypto';
import * as G from '../game.ts';
import { inventoryBoard, transferItem } from '../items.ts';
import {
  ITEM_TEMPLATES,
  decorateInventory,
  recipeCatalogView,
  homeFurnishingBonusesOf,
  mysteryCatalogForCharacter,
  historicalMysteriesForAccount,
  loadMysteryProjection,
  startMysteryInstance,
  completeMysteryNode,
  chooseMysteryOption,
  cancelMysteryInstance,
  salvageGarageCar,
  executeCraftRecipe,
  repairDurableTool,
  worldGraphOperationsBoard,
  openWorldGraphOperation,
  getWorldGraphOperationBoard,
  getWorldGraphOperationRoleView,
  claimWorldGraphOperationRole,
  contributeWorldGraphOperationStep,
  completeWorldGraphOperation,
  cancelWorldGraphOperation,
  cityOpportunitiesBoard,
  getHomeInterior,
  activateHomeInterior,
  updateHomeLayout,
  storeHomeItem,
  retrieveHomeItem,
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
  districtStandingBoard,
} from '../worldgraph.ts';
import { cityHomeRetrieveBodySchema, cityHomeStoreBodySchema } from '../schemas.ts';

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
  const mutChoice = { preHandler: [auth, requireKey, assertStrictBody(['optionId', 'interactionId'])] };
  const mutCancel = { preHandler: [auth, requireKey, assertStrictBody(['instanceId'])] };
  const mutOpOpen = { preHandler: [auth, requireKey, assertStrictBody(['roleId', 'scope'])] };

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

  app.post('/v1/worldgraph/items/:itemId/repair', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      repairDurableTool(client, req.user.sub, ch, h, req.params.itemId)));

  app.get('/v1/worldgraph/recipes', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [req.user.sub])).rows[0];
      const homeBonuses = await homeFurnishingBonusesOf(client, String(req.user.sub));
      return {
        recipes: recipeCatalogView(
          ch,
          h.owned,
          await inventoryBoard(client, { scope: 'account', id: req.user.sub }),
          hl?.heirloom_car_id || null,
          { homeWorkbenchDistrict: homeBonuses.homeWorkbenchUnlocked ? homeBonuses.homeDistrict : null },
        ),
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
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      completeMysteryNode(client, req.user.sub, ch, req.params.graphId, req.params.nodeId, req.body?.interactionId, h)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/mysteries/:graphId/choices/:nodeId', mutChoice, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      chooseMysteryOption(client, req.user.sub, ch, req.params.graphId, req.params.nodeId, req.body?.optionId, req.body?.interactionId, h)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/worldgraph/mysteries/:graphId/cancel', mutCancel, async (req: DomainValue) => {
    const instanceId = typeof req.body?.instanceId === 'string' ? req.body.instanceId.trim() : '';
    if (!instanceId) {
      throw new G.GameError('mystery_unavailable', 'That mystery instance is unavailable.');
    }
    const liveChar = (await pool.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [req.user.sub],
    )).rows[0];
    if (liveChar) {
      return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => {
        const instRow = (await client.query<{ owner_scope: string; owner_id: string }>(
          `SELECT owner_scope, owner_id FROM mystery_instances
            WHERE id=$1 AND authority_account_id=$2 AND graph_id=$3 AND status='active'`,
          [instanceId, req.user.sub, req.params.graphId],
        )).rows[0];
        if (!instRow) throw new G.GameError('mystery_unavailable', 'That mystery instance is unavailable.');
        const isHistoricalDeadOwner = instRow.owner_scope === 'character'
          && String(instRow.owner_id) !== String(ch.id)
          && !(await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [instRow.owner_id])).rows[0];
        if (!isHistoricalDeadOwner) {
          G.assertStreetActor(ch, { msgs: { jailed: 'Cannot abandon a mystery from lockup.' } });
        }
        return cancelMysteryInstance(client, req.user.sub, req.params.graphId, instanceId);
      });
    }
    // No living character: only permit dead-character historical escrow recovery, never fresh characterless accounts.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const hasDeadChar = (await client.query(
        'SELECT 1 FROM characters WHERE account_id=$1 AND NOT alive LIMIT 1',
        [req.user.sub],
      )).rows[0];
      if (!hasDeadChar) {
        throw new G.GameError('no_character', 'Create a character first.');
      }
      await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [req.user.sub]);
      const instRow = (await client.query(
        `SELECT owner_scope, owner_id FROM mystery_instances
          WHERE id=$1 AND authority_account_id=$2 AND graph_id=$3 AND status='active' FOR UPDATE`,
        [instanceId, req.user.sub, req.params.graphId],
      )).rows[0];
      if (!instRow) throw new G.GameError('mystery_unavailable', 'That mystery instance is unavailable.');
      const deadOwner = instRow.owner_scope === 'character'
        ? (await client.query(
            'SELECT alive FROM characters WHERE id=$1 AND account_id=$2',
            [instRow.owner_id, req.user.sub],
          )).rows[0]
        : null;
      if (!deadOwner || deadOwner.alive) {
        throw new G.GameError('no_character', 'Create a character first.');
      }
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
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      worldGraphOperationsBoard(client, String(req.user.sub), ch)
    ).then((r: Record<string, unknown>) => ({
      catalog: r.catalog,
      operations: r.operations,
      recoverableOperations: r.recoverableOperations,
    })));

  app.post('/v1/worldgraph/operations/:graphId/open', mutOpOpen, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      openWorldGraphOperation(client, String(req.user.sub), ch, req.params.graphId, (req.body || {}) as Record<string, unknown>)));

  app.get('/v1/worldgraph/operations/:operationId', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const res = await G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => ({
      operation: await getWorldGraphOperationBoard(client, String(req.user.sub), ch, req.params.operationId),
    }));
    if (!res.operation) {
      return reply.code(404).send({ error: 'operation_unavailable', message: 'That crew operation is not active on your board.' });
    }
    return { operation: res.operation };
  });

  app.get('/v1/worldgraph/operations/:operationId/role', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const res = await G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => ({
      roleView: await getWorldGraphOperationRoleView(client, String(req.user.sub), req.params.operationId, ch),
    }));
    if (!res.roleView) {
      return reply.code(404).send({ error: 'operation_unavailable', message: 'No active role assignment exists for that operation.' });
    }
    return res.roleView;
  });

  app.post('/v1/worldgraph/operations/:operationId/roles/:roleId/claim', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      claimWorldGraphOperationRole(client, String(req.user.sub), ch, req.params.operationId, req.params.roleId)));

  app.post('/v1/worldgraph/operations/:operationId/steps/:nodeId/contribute', mutEmpty, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      contributeWorldGraphOperationStep(client, String(req.user.sub), ch, req.params.operationId, req.params.nodeId)));

  app.post('/v1/worldgraph/operations/:operationId/complete', mutEmpty, async (req: DomainValue) => {
    let prelockedCharIds = new Set<string>();
    return G.withCharacter(
      pool,
      req.user.sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        completeWorldGraphOperation(client, String(req.user.sub), ch, h, req.params.operationId, { prelockedCharIds }),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          const callerId = (await client.query<{ id: string }>(
            'SELECT id FROM characters WHERE account_id=$1 AND alive',
            [req.user.sub],
          )).rows[0]?.id;
          const roleCharRows = (await client.query<{ id: string }>(
            `SELECT c.id
               FROM world_operation_roles r
               JOIN characters c ON c.account_id = r.account_id AND c.alive
              WHERE r.operation_id=$1`,
            [req.params.operationId],
          )).rows;
          const ids = [...new Set([callerId, ...roleCharRows.map((r) => r.id)].filter(Boolean).map(String))].sort();
          prelockedCharIds = new Set(ids);
          for (const id of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
          }
          return prelockedCharIds;
        },
      },
    );
  });

  app.post('/v1/worldgraph/operations/:operationId/cancel', mutEmpty, async (req: DomainValue) => {
    const liveChar = (await pool.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [req.user.sub],
    )).rows[0];
    if (liveChar) {
      let prelockedCharIds = new Set<string>();
      return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => {
        const deadEscrow = (await client.query(
          `SELECT 1 FROM operation_escrow e
             JOIN characters c ON c.id = e.depositor_id
            WHERE e.operation_id=$1 AND e.depositor_scope='character' AND c.account_id=$2 AND NOT c.alive
            LIMIT 1`,
          [req.params.operationId, req.user.sub],
        )).rows[0];
        if (!deadEscrow) {
          G.assertStreetActor(ch, { msgs: { jailed: 'Cannot cancel a crew operation from lockup.' } });
        }
        return cancelWorldGraphOperation(client, String(req.user.sub), req.params.operationId, ch, {
          prelockedCharIds,
          hasDeadEscrow: Boolean(deadEscrow),
        });
      }, {
        beforeCharacterLock: async (client: PoolClientLike) => {
          const callerId = (await client.query<{ id: string }>(
            'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
            [req.user.sub],
          )).rows[0]?.id;
          const escChars = (await client.query<{ depositor_id: string }>(
            `SELECT DISTINCT depositor_id
               FROM operation_escrow
              WHERE operation_id=$1 AND depositor_scope='character'`,
            [req.params.operationId],
          )).rows;
          const ids = [...new Set([callerId, ...escChars.map((r) => r.depositor_id)].filter(Boolean).map(String))].sort();
          prelockedCharIds = new Set(ids);
          for (const id of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
          }
          return prelockedCharIds;
        },
      });
    }
    // No living character: only permit dead-character historical escrow recovery, never characterless accounts.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const hasDeadChar = (await client.query(
        'SELECT 1 FROM characters WHERE account_id=$1 AND NOT alive LIMIT 1',
        [req.user.sub],
      )).rows[0];
      if (!hasDeadChar) {
        throw new G.GameError('no_character', 'Create a character first.');
      }
      // Canonical order: characters (id ASC) -> account_persistent -> world_operations -> operation_escrow
      const escChars = (await client.query(
        `SELECT DISTINCT depositor_id
           FROM operation_escrow
          WHERE operation_id=$1 AND depositor_scope='character'`,
        [req.params.operationId],
      )).rows as Array<{ depositor_id?: string | null }>;
      const charIds = [...new Set(escChars.map((r) => String(r.depositor_id || '')).filter(Boolean))].sort();
      const prelockedCharIds = new Set<string>(charIds);
      for (const cid of charIds) {
        await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      }
      await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [req.user.sub]);
      const deadEscrow = (await client.query(
        `SELECT 1 FROM operation_escrow e
           JOIN characters c ON c.id = e.depositor_id
          WHERE e.operation_id=$1 AND e.depositor_scope='character' AND c.account_id=$2 AND NOT c.alive
          LIMIT 1`,
        [req.params.operationId, req.user.sub],
      )).rows[0];
      if (!deadEscrow) {
        throw new G.GameError('no_character', 'Create a character first.');
      }
      const res = await cancelWorldGraphOperation(client, String(req.user.sub), req.params.operationId, null, {
        prelockedCharIds,
        hasDeadEscrow: true,
      });
      await client.query('COMMIT');
      return res;
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => {});
      throw G.deadlockToRetry(e);
    } finally {
      client.release();
    }
  });

  app.get('/v1/city/opportunities', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      cityOpportunitiesBoard(client, ch, h.acct, h.owned)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/opportunities/npcs/:npcId/graphs/:graphRef', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      cityNpcGraphDetail(client, req.user.sub, ch, req.params.npcId, req.params.graphRef)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/standing', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      districtStandingBoard(client, ch)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.get('/v1/city/encounters', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      cityEncountersBoard(client, ch)
    ).then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));

  app.post('/v1/city/encounters/start', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      startCityEncounter(client, ch, (req.body || {}) as Record<string, unknown>, h)));

  app.post('/v1/city/encounters/:id/act', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      actCityEncounter(client, ch, req.params.id, (req.body || {}) as Record<string, unknown>, h)));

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

  app.post('/v1/city/home/store', { preHandler: auth, schema: { body: cityHomeStoreBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      storeHomeItem(ch, (req.body || {}) as Record<string, unknown>, client)));

  app.post('/v1/city/home/retrieve', { preHandler: auth, schema: { body: cityHomeRetrieveBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      retrieveHomeItem(ch, (req.body || {}) as Record<string, unknown>, client)));

  app.post('/v1/city/home/host', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      hostHomeActivity(ch, { homeKey: req.body?.homeKey, puzzleId: req.body?.puzzleId }, client)));

  app.post('/v1/city/home/activities/:activityId/solve', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(
      pool,
      req.user.sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        solveHomeActivity(ch, req.params.activityId, { answer: req.body?.answer }, client, h),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          const callerId = (await client.query<{ id: string }>(
            'SELECT id FROM characters WHERE account_id=$1 AND alive',
            [req.user.sub],
          )).rows[0]?.id;
          const actRow = (await client.query<{ host_character_id: string }>(
            'SELECT host_character_id FROM city_home_activities WHERE id=$1',
            [req.params.activityId],
          )).rows[0];
          const ids = [...new Set([callerId, actRow?.host_character_id].filter(Boolean).map(String))].sort();
          for (const id of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
          }
        },
      },
    ));
}
