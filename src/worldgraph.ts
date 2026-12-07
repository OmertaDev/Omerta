import type { ActionContext, CharacterRecord, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// Compact data-driven World Graph: conserved crafting recipes + mystery journals (Belladonna & Property Inquiry).
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { levelOf } from './rules.ts';
import { inventoryBoard, grantMaterial, consumeMaterial, mintItem } from './items.ts';
import { unclaimedCityIntelCountOf } from './syndicate.ts';

export const ITEM_TEMPLATES: DomainValue = Object.freeze({
  'material:salvaged_steel': { title: 'Salvaged Steel', description: 'Recovered chassis steel from stripped iron.' },
  'material:hardened_steel': { title: 'Hardened Steel', description: 'Heat-treated steel stock from the Foundry.' },
  'mat:scrap_steel': { title: 'Scrap Steel', description: 'Salvaged structural steel plates from waterfront and foundry yards.' },
  'mat:wire': { title: 'Copper Wire', description: 'Insulated copper wiring stripped from switchboards and cargo rigs.' },
  'mat:salvage_parts': { title: 'Salvage Parts', description: 'Machined gears, linkages, and fittings recovered from industrial scrap.' },
  'item:precision_lock_tool': {
    title: 'Precision Lock Tool',
    description: 'Balanced tension wrench and feeler picks for sealed lockboxes.',
    characterAssignable: true,
  },
  'item:quiet_pier_manifest': {
    title: 'Quiet Pier Manifest',
    description: 'Forged dockmaster clearance sheet for quiet pier operations.',
    characterAssignable: true,
  },
  'item:chassis_armor_kit': {
    title: 'Chassis Armor Kit',
    description: 'Reinforced steel plating kit to restore a damaged garage car.',
    characterAssignable: false,
  },
  'item:belladonna_artifact': {
    title: 'Belladonna Keepsake',
    description: 'Inert archival keepsake recovered from the Belladonna lockbox.',
    characterAssignable: false,
  },
  'item:neighborhood_notebook': {
    title: 'Neighborhood Notebook',
    description: "A worn notebook with Elena's correction tucked inside.",
    characterAssignable: false,
  },
  'item:district_docks_keepsake': {
    title: 'Docks Harbor Ledger',
    description: 'Salt-stained manifest keepsake preserved from the Docks case.',
    characterAssignable: false,
  },
  'item:district_neon_keepsake': {
    title: 'Neon Mile Marquee Token',
    description: 'Brass checkroom token preserved from the Neon Mile investigation.',
    characterAssignable: false,
  },
  'item:district_foundry_keepsake': {
    title: 'Foundry Assay Stamp',
    description: 'Heavy iron assay die preserved from the Foundry case.',
    characterAssignable: false,
  },
  'item:district_brick_keepsake': {
    title: 'Brick Ward Tenement Key',
    description: 'Worn skeleton key preserved from the Brick Ward inquiry.',
    characterAssignable: false,
  },
  'item:district_canal_keepsake': {
    title: 'Canal Lockhouse Brass Seal',
    description: 'Stamped lockhouse wax seal preserved from the Canal case.',
    characterAssignable: false,
  },
  'item:district_cathedral_keepsake': {
    title: 'Cathedral Vestry Medallion',
    description: 'Tarnished vestry medallion preserved from the Cathedral Heights inquiry.',
    characterAssignable: false,
  },
});

export const RECIPES = Object.freeze([
  {
    id: 'recipe:car_salvage_basic',
    title: 'Strip Garage Car for Steel',
    description: 'Break down an unlisted, unpledged garage car into salvaged steel.',
    kind: 'salvage',
    district: 'foundry',
    cashCost: 0,
    inputs: [],
    outputs: [{ templateId: 'material:salvaged_steel', title: 'Salvaged Steel', quantity: 2 }],
  },
  {
    id: 'recipe:precision_lock_tool',
    title: 'Forge Precision Lock Tool',
    description: 'Machine salvaged steel into a precision lock tool at the Foundry bench.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 300,
    inputs: [{ templateId: 'material:salvaged_steel', title: 'Salvaged Steel', quantity: 2 }],
    outputs: [{ templateId: 'item:precision_lock_tool', title: 'Precision Lock Tool', quantity: 1 }],
  },
  {
    id: 'recipe:scrap_lock_tool',
    title: 'Assemble Scrap Lock Tool',
    description: 'Shape scrap steel and copper wire into a precision lock tool at the Foundry bench.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 300,
    inputs: [
      { templateId: 'mat:scrap_steel', title: 'Scrap Steel', quantity: 2 },
      { templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:precision_lock_tool', title: 'Precision Lock Tool', quantity: 1 }],
  },
  {
    id: 'recipe:chassis_armor_kit',
    title: 'Weld Chassis Armor Kit',
    description: 'Rivet scrap steel and salvage parts into a reinforced chassis repair kit.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 500,
    inputs: [
      { templateId: 'mat:scrap_steel', title: 'Scrap Steel', quantity: 2 },
      { templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:chassis_armor_kit', title: 'Chassis Armor Kit', quantity: 1 }],
  },
  {
    id: 'recipe:quiet_pier_manifest',
    title: 'Draft Quiet Pier Manifest',
    description: 'Wire a dockside stamp rig and salvage fittings into a clean pier clearance manifest.',
    kind: 'craft',
    district: 'docks',
    cashCost: 400,
    inputs: [
      { templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 },
      { templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:quiet_pier_manifest', title: 'Quiet Pier Manifest', quantity: 1 }],
  },
]);

function districtStoryGraph(district: string, title: string, leadTitle: string, closeTitle: string) {
  const leadId = `mystery:district-${district}-lead`;
  const closeId = `mystery:district-${district}-close`;
  return {
    id: `district-${district}-story`,
    version: 1,
    season: 'core',
    title,
    description: `Investigate the ${district} district case file, verify the local evidence, and preserve a keepsake.`,
    nodes: [
      {
        id: leadId,
        type: 'mystery_step',
        visibility: 'public',
        district,
        minLevel: 10,
        interactionId: `district_${district}_lead`,
        title: leadTitle,
        description: `Open the ${district} street inquiry and gather first-hand witness notes.`,
        requires: [],
        discovers: [closeId],
      },
      {
        id: closeId,
        type: 'mystery_step',
        visibility: 'discovered',
        district,
        minLevel: 10,
        interactionId: `district_${district}_close`,
        terminal: true,
        title: closeTitle,
        description: `Corroborate the ${district} evidence and seal the district case record.`,
        requires: [leadId],
        discovers: [],
      },
    ],
  };
}

export const MYSTERY_GRAPHS: DomainValue = Object.freeze({
  'belladonna-demo': {
    id: 'belladonna-demo',
    version: 1,
    season: 'core',
    title: 'Trace the Belladonna Stamp',
    description: 'Follow the Belladonna maker mark in the Foundry and seal the lockbox record.',
    nodes: [
      {
        id: 'mystery:belladonna-trace',
        type: 'mystery_step',
        visibility: 'public',
        district: 'foundry',
        interactionId: 'inspect_belladonna_stamp',
        title: 'Trace the Belladonna Stamp',
        description: 'Inspect the stamped casing on the Foundry workbench to uncover the lock specification.',
        requires: [],
        discovers: ['mystery:belladonna-lock'],
      },
      {
        id: 'mystery:belladonna-lock',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        interactionId: 'set_precision_tumblers',
        requiredItem: 'item:precision_lock_tool',
        title: 'Set the Precision Tumblers',
        description: 'Use a carried Precision Lock Tool to align the lockbox tumblers.',
        requires: ['mystery:belladonna-trace'],
        discovers: ['mystery:belladonna-file-closed'],
      },
      {
        id: 'mystery:belladonna-file-closed',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        interactionId: 'seal_belladonna_file',
        terminal: true,
        title: 'Seal the Belladonna File',
        description: 'Record the maker mark and close the Belladonna inquiry.',
        requires: ['mystery:belladonna-lock'],
        discovers: [],
      },
    ],
  },
  'property-investigation': {
    id: 'property-investigation',
    version: 1,
    season: 'core',
    title: 'A House With a Past',
    description: 'Follow an occupancy trail through the Docks, Neon Mile and the Foundry to verify a property title file.',
    nodes: [
      {
        id: 'mystery:property-briefing',
        type: 'mystery_step',
        visibility: 'public',
        district: 'docks',
        minLevel: 15,
        interactionId: 'property_briefing',
        title: 'A House With a Past',
        description: 'Meet registry clerk Irene Bell at the Docks to open the title inquiry.',
        requires: [],
        discovers: ['mystery:property-verify-title'],
      },
      {
        id: 'mystery:property-verify-title',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'docks',
        interactionId: 'property_verify_title',
        terminal: true,
        title: 'Verify the Title File',
        description: 'Confirm the reconciled address and boundary record at the Docks registry.',
        requires: ['mystery:property-briefing'],
        discovers: [],
      },
    ],
  },
  'neighborhood-initiation': {
    id: 'neighborhood-initiation',
    version: 1,
    season: 'core',
    title: 'A Name Worth Remembering',
    description: 'Meet Nico Bellini in Neon Mile, inspect Ada Ferri’s workshop delivery, and give Elena Serra a verified account.',
    nodes: [
      {
        id: 'mystery:neighborhood-fixer',
        type: 'mystery_step',
        visibility: 'public',
        district: 'neon',
        interactionId: 'meet_neighborhood_fixer',
        title: 'A Name Worth Remembering',
        description: 'Speak with Nico Bellini in Neon Mile to accept his neighborhood introduction.',
        requires: [],
        discovers: ['mystery:neighborhood-listen'],
      },
      {
        id: 'mystery:neighborhood-listen',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        interactionId: 'inspect_neighborhood_watch',
        title: 'Listen at the Workshop',
        description: "Inspect Ada Ferri's stopped workshop clock and delivery receipt.",
        requires: ['mystery:neighborhood-fixer'],
        discovers: ['mystery:neighborhood-newsroom'],
      },
      {
        id: 'mystery:neighborhood-newsroom',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        interactionId: 'publish_neighborhood_note',
        terminal: true,
        title: 'Set the Record Straight',
        description: "Put Ada's account beside your evidence at Elena Serra's newsroom.",
        requires: ['mystery:neighborhood-listen'],
        discovers: [],
      },
    ],
  },
  'district-docks-story': districtStoryGraph('docks', 'Tidewater Ledger', 'Canvas the Pier Sheds', 'Seal the Harbor Ledger'),
  'district-neon-story': districtStoryGraph('neon', 'After-Hours Marquee', 'Check the Backstage Coatroom', 'Archive the Marquee Token'),
  'district-foundry-story': districtStoryGraph('foundry', 'Cold Pour at Mill Three', 'Inspect the Slag Pit Moulds', 'Recover the Assay Stamp'),
  'district-brick-story': districtStoryGraph('brick', 'The Fourth-Floor Latch', 'Question the Courtyard Super', 'Preserve the Tenement Key'),
  'district-canal-story': districtStoryGraph('canal', 'Low Water at Lock Seven', 'Read the Night Sluice Log', 'Claim the Lockhouse Seal'),
  'district-cathedral-story': districtStoryGraph('cathedral', 'Bells Before Matins', 'Examine the Vestry Register', 'Secure the Vestry Medallion'),
});

const seg = (v: DomainValue) => encodeURIComponent(String(v));

export function issuedAction(id: DomainValue, label: DomainValue, path: DomainValue, body: DomainValue = {}, blockedBy: DomainValue = [], consequence = '') {
  return {
    id,
    label,
    method: 'POST',
    path,
    body,
    available: blockedBy.length === 0,
    blockedBy,
    ...(consequence ? { consequence } : {}),
  };
}

export function decorateInventory(board: DomainValue, { assignable = false }: DomainValue = {}) {
  return {
    stacks: board.stacks.map((s: DomainValue) => ({
      ...s,
      title: ITEM_TEMPLATES[s.templateId]?.title || s.templateId,
    })),
    items: board.items.map((item: DomainValue) => {
      const tpl = ITEM_TEMPLATES[item.templateId];
      return {
        ...item,
        title: tpl?.title || item.templateId,
        description: tpl?.description || '',
        actions: assignable && tpl?.characterAssignable && item.state === 'active' && !item.escrowed
          ? [issuedAction(
              `assign:${item.id}`,
              'Carry with this character',
              `/v1/worldgraph/items/${seg(item.id)}/assign-current-character`,
              {},
              [],
              'Custody moves from your account to this character.',
            )]
          : [],
      };
    }),
  };
}

export function recipeCatalogView(ch: CharacterRecord, owned: OwnedState, accountInventory: DomainValue) {
  const stackMap = new Map(accountInventory.stacks.map((s: DomainValue) => [s.templateId, s.qty]));
  const eligibleCars = (owned?.cars || []).filter((c: DomainValue) => !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip);

  return RECIPES.map((r: DomainValue) => {
    const blockedBy: DomainValue[] = [];
    if (r.district && ch.loc !== r.district) blockedBy.push({ code: 'location', required: r.district });
    if (r.cashCost > 0 && Number(ch.cash) < r.cashCost) blockedBy.push({ code: 'cash', required: r.cashCost, current: Number(ch.cash) });
    for (const inp of r.inputs) {
      const cur = stackMap.get(inp.templateId) || 0;
      if (cur < inp.quantity) blockedBy.push({ code: 'material_quantity', templateId: inp.templateId, required: inp.quantity, current: cur });
    }
    if (r.kind === 'salvage' && eligibleCars.length === 0) blockedBy.push({ code: 'owns_car' });
    const actions = r.kind === 'salvage'
      ? (eligibleCars[0]
          ? [issuedAction(`salvage:${r.id}`, 'Salvage car', `/v1/worldgraph/recipes/${seg(r.id)}/salvage/${seg(eligibleCars[0].id)}`, {}, blockedBy, 'Permanently strips the selected garage car into salvaged steel.')]
          : [])
      : [issuedAction(`craft:${r.id}`, `Craft ${r.title}`, `/v1/worldgraph/recipes/${seg(r.id)}/craft`, {}, blockedBy, r.cashCost ? `Spends $${r.cashCost} and required materials.` : 'Consumes required materials.')];
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      cashCost: r.cashCost,
      inputs: r.inputs,
      outputs: r.outputs,
      available: blockedBy.length === 0,
      blockedBy,
      actions,
      uiActions: actions,
    };
  });
}

export async function mysteryCatalogForCharacter(q: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const rows = (await q.query(
    `SELECT id, graph_id, graph_version, status
       FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2`,
    [ch.id, accountId],
  )).rows;
  const byId = new Map(rows.map((r: DomainValue) => [r.graph_id, r]));
  return Object.values(MYSTERY_GRAPHS).map((g: DomainValue) => {
    const inst = byId.get(g.id);
    const base = `/v1/worldgraph/mysteries/${seg(g.id)}`;
    const actions: DomainValue[] = [];
    if (!inst) {
      actions.push(issuedAction(`${g.id}:start`, 'Accept the quest', `${base}/start`));
    } else if (inst.status === 'active') {
      actions.push(issuedAction(`${g.id}:cancel`, 'Abandon this quest', `${base}/cancel`, { instanceId: inst.id }, [], 'Closes this quest.'));
    }
    return {
      graphId: g.id,
      version: g.version,
      season: g.season,
      title: g.title,
      description: g.description,
      started: Boolean(inst),
      status: inst?.status || 'available',
      ...(inst ? { instanceId: inst.id } : {}),
      actions,
    };
  });
}

export async function loadMysteryProjection(q: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const graph = MYSTERY_GRAPHS[graphId];
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const inst = (await q.query(
    `SELECT * FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4`,
    [ch.id, accountId, graph.id, graph.version],
  )).rows[0];
  if (!inst) throw new GameError('mystery_not_started', 'Start this quest before reading its journal.');

  const states = (await q.query(
    'SELECT node_id, state, completed_at FROM mystery_node_state WHERE instance_id=$1',
    [inst.id],
  )).rows;
  const stateMap = new Map(states.map((s: DomainValue) => [s.node_id, s]));
  const charInv = await inventoryBoard(q, { scope: 'character', id: ch.id });
  const heldTemplates = new Set(charInv.items.filter((i: DomainValue) => i.state === 'active').map((i: DomainValue) => i.templateId));

  const visibleNodes: DomainValue[] = [];
  for (const node of graph.nodes) {
    const st = stateMap.get(node.id);
    if (node.visibility !== 'public' && !st) continue;
    const status = st?.state === 'completed' ? 'completed' : 'available';
    const blockedBy: DomainValue[] = [];
    if (inst.status === 'active' && status !== 'completed') {
      for (const reqId of node.requires) {
        if (stateMap.get(reqId)?.state !== 'completed') blockedBy.push({ code: 'graph_dependency', required: reqId });
      }
      if (node.district && ch.loc !== node.district) blockedBy.push({ code: 'location', required: node.district });
      if (node.minLevel && levelOf(Number(ch.respect || 0)) < node.minLevel) blockedBy.push({ code: 'level', required: node.minLevel });
      if (node.requiredItem && !heldTemplates.has(node.requiredItem)) {
        blockedBy.push({ code: 'material_quantity', templateId: node.requiredItem, required: 1, current: 0 });
      }
    }
    const base = `/v1/worldgraph/mysteries/${seg(graph.id)}`;
    const body = node.interactionId ? { interactionId: node.interactionId } : {};
    const actions = inst.status === 'active' && status !== 'completed'
      ? [issuedAction(`${graph.id}:complete:${node.id}`, 'Complete this step', `${base}/nodes/${seg(node.id)}/complete`, body, blockedBy)]
      : [];
    visibleNodes.push({
      id: node.id,
      type: node.type,
      title: node.title,
      description: node.description,
      status,
      available: blockedBy.length === 0 && status !== 'completed',
      blockedBy,
      actions,
      uiActions: actions,
      ...(st?.completed_at ? { completedAt: new Date(st.completed_at).toISOString() } : {}),
    });
  }

  const base = `/v1/worldgraph/mysteries/${seg(graph.id)}`;
  const topActions = inst.status === 'active'
    ? [issuedAction(`${graph.id}:cancel`, 'Abandon this quest', `${base}/cancel`, { instanceId: inst.id }, [], 'Closes this quest.')]
    : [];

  const nextIncomplete = visibleNodes.find((n: DomainValue) => n.status !== 'completed');
  return {
    graph: { id: graph.id, version: graph.version, title: graph.title },
    instanceId: inst.id,
    status: inst.status,
    nodes: visibleNodes,
    ...(nextIncomplete ? { nextLeadNodeId: nextIncomplete.id } : {}),
    actions: topActions,
    uiActions: topActions,
    progress: {
      completed: visibleNodes.filter((n: DomainValue) => n.status === 'completed').length,
      total: graph.nodes.length,
    },
  };
}

export async function startMysteryInstance(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const graph = MYSTERY_GRAPHS[graphId];
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const existing = (await client.query(
    `SELECT id FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4`,
    [ch.id, accountId, graph.id, graph.version],
  )).rows[0];
  if (!existing) {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO mystery_instances (id, graph_id, graph_version, owner_scope, owner_id, authority_account_id, status, definition_hash)
       VALUES ($1, $2, $3, 'character', $4, $5, 'active', $6)`,
      [id, graph.id, graph.version, ch.id, accountId, crypto.createHash('sha256').update(`v${graph.version}:${graph.id}`).digest('hex')],
    );
    for (const node of graph.nodes.filter((n: DomainValue) => n.visibility === 'public')) {
      await client.query(
        `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
         VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
        [id, node.id],
      );
    }
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

export async function completeMysteryNode(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue, nodeId: DomainValue, interactionId: DomainValue) {
  const graph = MYSTERY_GRAPHS[graphId];
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const node = graph.nodes.find((n: DomainValue) => n.id === nodeId);
  if (!node) throw new GameError('mystery_node_unavailable', 'That mystery action is unavailable.');
  if (node.interactionId && interactionId !== node.interactionId) {
    throw new GameError('explicit_interaction', 'Use the issued interaction for this step.');
  }
  const inst = (await client.query(
    `SELECT * FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
    [ch.id, accountId, graph.id, graph.version],
  )).rows[0];
  if (!inst || inst.status !== 'active') throw new GameError('mystery_unavailable', 'That mystery instance is unavailable.');

  const st = (await client.query(
    'SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
    [inst.id, node.id],
  )).rows[0];
  if (node.visibility !== 'public' && !st) throw new GameError('mystery_node_unavailable', 'That mystery action is unavailable.');
  if (st?.state === 'completed') return loadMysteryProjection(client, accountId, ch, graphId);

  for (const reqId of node.requires) {
    const req = (await client.query('SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2', [inst.id, reqId])).rows[0];
    if (req?.state !== 'completed') throw new GameError('mystery_node_unavailable', 'Complete preceding steps first.');
  }
  if (node.district && ch.loc !== node.district) throw new GameError('location', `Visit ${node.district} first.`, { district: node.district });
  if (node.minLevel && levelOf(Number(ch.respect || 0)) < node.minLevel) throw new GameError('level', `Requires level ${node.minLevel}.`);
  if (node.requiredItem) {
    const item = (await client.query(
      `SELECT id FROM item_instances WHERE owner_scope='character' AND owner_id=$1 AND template_id=$2 AND state='active' LIMIT 1`,
      [ch.id, node.requiredItem],
    )).rows[0];
    if (!item) throw new GameError('material_quantity', 'Required tool is not carried by this character.');
  }

  await client.query(
    `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, completed_at)
     VALUES ($1, $2, 'completed', now(), now())
     ON CONFLICT (instance_id, node_id) DO UPDATE SET state='completed', completed_at=now()`,
    [inst.id, node.id],
  );
  for (const nextId of node.discovers) {
    await client.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
       VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
      [inst.id, nextId],
    );
  }
  if (node.terminal) {
    await client.query(`UPDATE mystery_instances SET status='completed', completed_at=now() WHERE id=$1`, [inst.id]);
    const owner = { scope: 'account' as const, id: String(accountId) };
    if (graph.id === 'belladonna-demo') {
      await mintItem(client, owner, 'item:belladonna_artifact');
    } else if (graph.id === 'neighborhood-initiation') {
      await mintItem(client, owner, 'item:neighborhood_notebook');
    } else if (typeof graph.id === 'string' && graph.id.startsWith('district-') && graph.id.endsWith('-story')) {
      const dist = graph.id.slice('district-'.length, -'-story'.length);
      const keepsakeId = `item:district_${dist}_keepsake`;
      if (ITEM_TEMPLATES[keepsakeId]) await mintItem(client, owner, keepsakeId);
    }
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

export async function cancelMysteryInstance(client: PoolClientLike, accountId: DomainValue, graphId: DomainValue, instanceId: DomainValue) {
  const res = await client.query(
    `UPDATE mystery_instances SET status='canceled', canceled_at=now()
      WHERE id=$1 AND authority_account_id=$2 AND graph_id=$3 AND status='active'
      RETURNING id`,
    [instanceId, accountId, graphId],
  );
  if (!res.rowCount) throw new GameError('mystery_unavailable', 'That mystery instance is unavailable.');
  return { ok: true, instanceId, status: 'canceled' };
}

export async function salvageGarageCar(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, h: ActionContext, recipeId: DomainValue, carId: DomainValue) {
  const recipe = RECIPES.find((r: DomainValue) => r.id === recipeId && r.kind === 'salvage');
  if (!recipe) throw new GameError('bad_recipe', 'No such salvage recipe.');
  if (recipe.district && ch.loc !== recipe.district) throw new GameError('location', `Visit ${recipe.district} first.`);
  const removed = await client.query(
    `DELETE FROM cars
      WHERE id=$1 AND character_id=$2 AND NOT listed AND NOT pledged AND NOT minted_onchain
        AND race_limit IS NULL AND NOT pink_slip
      RETURNING id`,
    [carId, ch.id],
  );
  if (!removed.rowCount) throw new GameError('no_car', 'No eligible car in your garage.');
  if (h?.owned?.cars) h.owned.cars = h.owned.cars.filter((c: DomainValue) => c.id !== carId);
  await client.query(
    `INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'worldgraph:salvage', 0, 'salvage')`,
    [crypto.randomUUID(), ch.id],
  );
  for (const out of recipe.outputs) {
    await grantMaterial(client, { scope: 'account', id: accountId }, out.templateId, out.quantity);
  }
  return { ok: true, recipeId, carId };
}

export async function executeCraftRecipe(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, h: ActionContext, recipeId: DomainValue) {
  const recipe = RECIPES.find((r: DomainValue) => r.id === recipeId && r.kind === 'craft');
  if (!recipe) throw new GameError('bad_recipe', 'No such crafting recipe.');
  if (recipe.district && ch.loc !== recipe.district) throw new GameError('location', `Visit ${recipe.district} first.`);
  if (recipe.cashCost > 0) {
    if (Number(ch.cash) < recipe.cashCost) throw new GameError('cash', `Crafting requires $${recipe.cashCost}.`);
    ch.cash = Number(ch.cash) - recipe.cashCost;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -recipe.cashCost, reason: `craft:${recipe.id}` });
  }
  for (const inp of recipe.inputs) {
    await consumeMaterial(client, { scope: 'account', id: accountId }, inp.templateId, inp.quantity);
  }
  const created: DomainValue[] = [];
  for (const out of recipe.outputs) {
    if (out.templateId.startsWith('material:') || out.templateId.startsWith('mat:')) {
      await grantMaterial(client, { scope: 'account', id: accountId }, out.templateId, out.quantity);
    } else {
      for (let i = 0; i < out.quantity; i++) {
        created.push(await mintItem(client, { scope: 'account', id: accountId }, out.templateId));
      }
    }
  }
  return { ok: true, recipeId, items: created };
}

export async function cityOpportunitiesBoard(db: Queryable, ch: CharacterRecord, acct: DomainValue, owned: OwnedState) {
  const accountId = String(ch.account_id || acct?.account_id || '');
  const rawAccountInv = await inventoryBoard(db, { scope: 'account', id: accountId });
  const rawCharInv = await inventoryBoard(db, { scope: 'character', id: String(ch.id) });
  const mysteries = await mysteryCatalogForCharacter(db, accountId, ch);
  const recipes = recipeCatalogView(ch, owned, rawAccountInv);
  const unclaimedIntelCount = await unclaimedCityIntelCountOf(db, accountId, ch);
  const accountInv = decorateInventory(rawAccountInv, { assignable: true });
  const characterInv = decorateInventory(rawCharInv);
  return {
    district: ch.loc,
    mysteries,
    recipes,
    unclaimedIntelCount,
    inventory: {
      ...accountInv,
      account: accountInv,
      character: characterInv,
    },
  };
}
