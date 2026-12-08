import type { ActionContext, CharacterRecord, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// Compact data-driven World Graph: conserved crafting recipes + mystery journals (Belladonna & Property Inquiry).
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { levelOf, jailed, hospitalized, nerveCapOf, ladderFx } from './rules.ts';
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

const TIMED_CASE_WINDOW_MS = 6 * 3600 * 1000;
const TIMED_CASE_ROTATION = Object.freeze([
  {
    district: 'docks',
    title: 'Night Watch at Pier Nine',
    leadTitle: 'Check the Night Pier Manifest',
    closeTitle: 'File the Harbor Watch Dispatch',
  },
  {
    district: 'neon',
    title: 'Midnight Wire on Neon Mile',
    leadTitle: 'Tap the Marquee Payphone',
    closeTitle: 'Seal the Midnight Wire Note',
  },
  {
    district: 'foundry',
    title: 'Graveyard Shift Assay',
    leadTitle: 'Sample the Late Furnace Pour',
    closeTitle: 'Log the Shift Assay Slip',
  },
  {
    district: 'cathedral',
    title: 'Bell-Tower Dead Drop',
    leadTitle: 'Inspect the Cloister Alcove',
    closeTitle: 'Archive the Dead-Drop Cipher',
  },
]);

export function activeTimedWorldGraphs(now = Date.now()) {
  const slot = Math.floor(now / TIMED_CASE_WINDOW_MS);
  const idx = ((slot % TIMED_CASE_ROTATION.length) + TIMED_CASE_ROTATION.length) % TIMED_CASE_ROTATION.length;
  const tpl = TIMED_CASE_ROTATION[idx];
  const graphId = `timed-case-${slot}`;
  const leadId = `mystery:timed-${slot}-lead`;
  const closeId = `mystery:timed-${slot}-close`;
  const startsAt = new Date(slot * TIMED_CASE_WINDOW_MS).toISOString();
  const endsAt = new Date((slot + 1) * TIMED_CASE_WINDOW_MS).toISOString();
  return [
    {
      id: graphId,
      version: 1,
      season: 'timed',
      district: tpl.district,
      timedSlot: slot,
      startsAt,
      endsAt,
      title: tpl.title,
      description: `Six-hour rotating ${tpl.district} dispatch. Complete before the window closes for intel, salvage parts, and local resident favor.`,
      nodes: [
        {
          id: leadId,
          type: 'mystery_step',
          visibility: 'public',
          district: tpl.district,
          minLevel: 5,
          interactionId: `timed_lead_${slot}`,
          title: tpl.leadTitle,
          description: `Open the active six-hour ${tpl.district} watch inquiry before the shift rotates.`,
          requires: [],
          discovers: [closeId],
        },
        {
          id: closeId,
          type: 'mystery_step',
          visibility: 'discovered',
          district: tpl.district,
          minLevel: 5,
          interactionId: `timed_close_${slot}`,
          terminal: true,
          title: tpl.closeTitle,
          description: `Verify the ${tpl.district} watch findings with a local resident and close the timed dispatch.`,
          requires: [leadId],
          discovers: [],
        },
      ],
    },
  ];
}

function resolveMysteryGraph(graphId: DomainValue, now = Date.now()) {
  const key = String(graphId || '');
  if (MYSTERY_GRAPHS[key]) return MYSTERY_GRAPHS[key];
  return activeTimedWorldGraphs(now).find((g: DomainValue) => g.id === key) || null;
}

async function grantDistrictResidentFavor(client: PoolClientLike, ch: CharacterRecord, district: DomainValue) {
  const npc = (await client.query(
    'SELECT id, generation FROM characters WHERE alive AND is_npc AND loc=$1 AND id<>$2 ORDER BY id LIMIT 1',
    [district, ch.id],
  )).rows[0] || (await client.query(
    'SELECT id, generation FROM characters WHERE alive AND is_npc AND id<>$1 ORDER BY id LIMIT 1',
    [ch.id],
  )).rows[0];
  if (!npc) return null;
  const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const npcGen = Math.max(1, Math.floor(Number(npc.generation || 1)));
  const cur = (await client.query(
    `SELECT favor FROM city_npc_favors
      WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
    [ch.id, ownerGen, npc.id, npcGen],
  )).rows[0];
  const nextFavor = Math.min(3, Math.max(1, Number(cur?.favor || 0) + 1));
  if (cur) {
    await client.query(
      `UPDATE city_npc_favors SET favor=$5, updated_at=now()
        WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
      [ch.id, ownerGen, npc.id, npcGen, nextFavor],
    );
  } else {
    await client.query(
      `INSERT INTO city_npc_favors (owner_character_id, owner_generation, npc_character_id, npc_generation, favor, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (owner_character_id, owner_generation, npc_character_id, npc_generation)
       DO UPDATE SET favor = LEAST(3, city_npc_favors.favor + 1), updated_at = now()`,
      [ch.id, ownerGen, npc.id, npcGen, nextFavor],
    );
  }
  return { npcId: npc.id, favor: nextFavor };
}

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

function formatCatalogMystery(g: DomainValue, inst: DomainValue) {
  const base = `/v1/worldgraph/mysteries/${seg(g.id)}`;
  const actions: DomainValue[] = [];
  if (!inst || inst.status === 'canceled') {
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
    ...(g.district ? { district: g.district } : {}),
    ...(g.endsAt ? { endsAt: g.endsAt } : {}),
    started: Boolean(inst && inst.status !== 'canceled'),
    status: inst?.status || 'available',
    ...(inst ? { instanceId: inst.id } : {}),
    actions,
  };
}

export async function mysteryCatalogForCharacter(q: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const rows = (await q.query(
    `SELECT id, graph_id, graph_version, status
       FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2`,
    [ch.id, accountId],
  )).rows;
  const byId = new Map(rows.map((r: DomainValue) => [r.graph_id, r]));
  const allGraphs = [...Object.values(MYSTERY_GRAPHS), ...activeTimedWorldGraphs()];
  return allGraphs.map((g: DomainValue) => formatCatalogMystery(g, byId.get(g.id)));
}

export async function loadMysteryProjection(q: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const graph = resolveMysteryGraph(graphId);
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
  if (jailed(ch)) throw new GameError('jailed', 'Cannot investigate mysteries from lockup.');
  const graph = resolveMysteryGraph(graphId);
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const existing = (await client.query(
    `SELECT id, status FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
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
  } else if (existing.status === 'canceled') {
    await client.query('DELETE FROM mystery_node_state WHERE instance_id=$1', [existing.id]);
    await client.query(
      `UPDATE mystery_instances
          SET status='active', canceled_at=NULL, completed_at=NULL, failed_at=NULL, updated_at=now()
        WHERE id=$1`,
      [existing.id],
    );
    for (const node of graph.nodes.filter((n: DomainValue) => n.visibility === 'public')) {
      await client.query(
        `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
         VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
        [existing.id, node.id],
      );
    }
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

export async function completeMysteryNode(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue, nodeId: DomainValue, interactionId: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot work a mystery lead from lockup.');
  const graph = resolveMysteryGraph(graphId);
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
    } else if (typeof graph.id === 'string' && graph.id.startsWith('timed-case-')) {
      await client.query(
        'INSERT INTO city_intel_claims (account_id, source_id) VALUES ($1, $2) ON CONFLICT (account_id, source_id) DO NOTHING',
        [String(accountId), graph.id],
      );
      await grantMaterial(client, owner, 'mat:salvage_parts', 1);
      await grantDistrictResidentFavor(client, ch, node.district || graph.district || ch.loc);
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
  if (jailed(ch)) throw new GameError('jailed', 'Cannot salvage garage cars from lockup.');
  const recipe = RECIPES.find((r: DomainValue) => r.id === recipeId && r.kind === 'salvage');
  if (!recipe) throw new GameError('bad_recipe', 'No such salvage recipe.');
  if (recipe.district && ch.loc !== recipe.district) throw new GameError('location', `Visit ${recipe.district} first.`);
  const hl = (await client.query(
    'SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1',
    [accountId],
  )).rows[0];
  if (hl?.heirloom_car_id && String(hl.heirloom_car_id) === String(carId)) {
    throw new GameError('heirloom', 'That car is locked as your Dynasty Heirloom — unmark it in Dynasty before salvaging.');
  }
  const removed = await client.query(
    `DELETE FROM cars
      WHERE id=$1 AND character_id=$2 AND NOT listed AND NOT pledged AND NOT minted_onchain
        AND race_limit IS NULL AND NOT pink_slip
      RETURNING id`,
    [carId, ch.id],
  );
  if (!removed.rowCount) throw new GameError('no_car', 'No eligible car in your garage.');
  if (ch.getaway_car_id && String(ch.getaway_car_id) === String(carId)) {
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [ch.id, carId]);
    ch.getaway_car_id = null;
  }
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
  if (jailed(ch)) throw new GameError('jailed', 'Cannot craft items from lockup.');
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

export { cityOpportunitiesBoard as listCityOpportunities };

export const HOME_FURNISHINGS = Object.freeze([
  'cipher_desk',
  'workbench',
  'wall_safe',
  'liquor_cabinet',
  'map_table',
  'trophy_case',
]);

export const HOME_PUZZLE_IDS = Object.freeze([
  'evening-notebook',
  'lights-out',
  'visitor-welcome',
]);

function safeParseFurnishings(raw: DomainValue): string[] {
  if (Array.isArray(raw)) return raw.map((x: DomainValue) => String(x));
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed.map((x: DomainValue) => String(x)) : [];
  } catch {
    return [];
  }
}

export async function getHomeInterior(pool: Queryable, ch: CharacterRecord) {
  const deed = (await pool.query(
    'SELECT name, name_lc, district, home_authority_token FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1',
    [ch.account_id],
  )).rows[0] || null;
  const room = deed?.home_authority_token
    ? (await pool.query(
        'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2',
        [deed.name_lc, deed.home_authority_token],
      )).rows[0] || null
    : null;
  const activities = (await pool.query(
    `SELECT a.id, a.home_key, a.host_account_id, a.host_character_id, a.puzzle_id, a.layout_revision, a.layout_json, a.created_at,
            sd.name AS street_name, sd.district, hc.name AS host_name
       FROM city_home_activities a
       JOIN street_deeds sd ON sd.name_lc = a.home_key AND sd.home_authority_token = a.authority_token AND sd.onchain_token_id IS NULL
       JOIN characters hc ON hc.id = a.host_character_id AND hc.alive
      WHERE a.status = 'open' AND (sd.district = $1 OR a.host_account_id = $2)
      ORDER BY a.created_at DESC`,
    [ch.loc, ch.account_id],
  )).rows;
  const buff = (await pool.query(
    'SELECT activity_id, puzzle_id, expires_at FROM city_home_prep_buffs WHERE character_id=$1 AND expires_at > now()',
    [ch.id],
  )).rows[0] || null;
  return {
    district: ch.loc,
    deed: deed ? { name: deed.name, homeKey: deed.name_lc, district: deed.district, activated: Boolean(room) } : null,
    room: room ? {
      homeKey: room.home_key,
      district: deed.district,
      furnishings: safeParseFurnishings(room.layout_json),
      revision: Number(room.revision || 1),
      layoutRevision: Number(room.layout_revision || 1),
    } : null,
    catalog: {
      furnishings: [...HOME_FURNISHINGS],
      puzzles: [...HOME_PUZZLE_IDS],
    },
    openActivities: activities.map((a: DomainValue) => ({
      id: a.id,
      homeKey: a.home_key,
      streetName: a.street_name,
      district: a.district,
      hostName: a.host_name,
      hostCharacterId: a.host_character_id,
      mine: a.host_account_id === ch.account_id,
      puzzleId: a.puzzle_id,
      layoutRevision: Number(a.layout_revision || 1),
      furnishings: safeParseFurnishings(a.layout_json),
      createdAt: new Date(a.created_at).toISOString(),
    })),
    prepBuff: buff ? {
      active: true,
      activityId: buff.activity_id,
      puzzleId: buff.puzzle_id,
      crimeOddsBonus: 0.05,
      heistOddsBonus: 0.05,
      expiresAt: new Date(buff.expires_at).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((new Date(buff.expires_at).getTime() - Date.now()) / 1000)),
    } : null,
  };
}

export async function activateHomeInterior(ch: CharacterRecord, body: DomainValue, client: PoolClientLike) {
  const wantedKey = body?.homeKey ? String(body.homeKey).trim().toLowerCase() : null;
  const deed = wantedKey
    ? (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND name_lc=$2 AND onchain_token_id IS NULL FOR UPDATE',
        [ch.account_id, wantedKey],
      )).rows[0]
    : (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1 FOR UPDATE',
        [ch.account_id],
      )).rows[0];
  if (!deed) throw new GameError('no_deed', 'Claim an in-game street deed before activating a home room.');
  let token = deed.home_authority_token ? String(deed.home_authority_token) : '';
  if (!token) {
    token = crypto.randomUUID();
    await client.query('UPDATE street_deeds SET home_authority_token=$2 WHERE name=$1', [deed.name, token]);
  }
  const homeKey = String(deed.name_lc).slice(0, 128);
  const defaultFurnishings = ['cipher_desk', 'workbench', 'wall_safe'];
  const defaultJson = JSON.stringify(defaultFurnishings);
  const existing = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [homeKey, token],
  )).rows[0];
  if (!existing) {
    await client.query(
      `INSERT INTO city_home_rooms (home_key, authority_token, owner_account_id, layout_json, revision, layout_revision)
       VALUES ($1, $2, $3, $4, 1, 1)`,
      [homeKey, token, ch.account_id, defaultJson],
    );
  }
  const furnishings = existing ? safeParseFurnishings(existing.layout_json) : defaultFurnishings;
  return {
    ok: true,
    op: 'city_home_activate',
    homeKey,
    district: deed.district,
    furnishings,
    revision: existing ? Number(existing.revision || 1) : 1,
    layoutRevision: existing ? Number(existing.layout_revision || 1) : 1,
  };
}

export async function updateHomeLayout(ch: CharacterRecord, body: DomainValue, client: PoolClientLike) {
  const raw = body?.furnishings ?? body?.layout;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) {
    throw new GameError('bad_layout', 'Choose 1 to 6 furnishings for your deed room.');
  }
  const allowed = new Set<string>(HOME_FURNISHINGS);
  const furnishings: string[] = [];
  for (const item of raw) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!allowed.has(s)) throw new GameError('bad_layout', `Unknown room furnishing: ${s || 'empty'}.`);
    furnishings.push(s);
  }
  const deed = (await client.query(
    'SELECT * FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1 FOR UPDATE',
    [ch.account_id],
  )).rows[0];
  if (!deed) throw new GameError('no_deed', 'Claim an in-game street deed first.');
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const room = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const nextRevision = Math.max(1, Number(room.revision || 1)) + 1;
  const nextLayoutRevision = Math.max(1, Number(room.layout_revision || 1)) + 1;
  const layoutJson = JSON.stringify(furnishings);
  await client.query(
    `UPDATE city_home_rooms
        SET layout_json=$3, revision=$4, layout_revision=$5
      WHERE home_key=$1 AND authority_token=$2`,
    [room.home_key, room.authority_token, layoutJson, nextRevision, nextLayoutRevision],
  );
  return {
    ok: true,
    op: 'city_home_layout',
    homeKey: room.home_key,
    furnishings,
    revision: nextRevision,
    layoutRevision: nextLayoutRevision,
  };
}

export async function hostHomeActivity(ch: CharacterRecord, body: DomainValue, client: PoolClientLike) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot host a deed room puzzle from lockup.');
  const puzzleId = String(body?.puzzleId || '').trim();
  if (!HOME_PUZZLE_IDS.includes(puzzleId as typeof HOME_PUZZLE_IDS[number])) {
    throw new GameError('bad_puzzle', "Choose 'evening-notebook', 'lights-out', or 'visitor-welcome'.");
  }
  const deed = (await client.query(
    'SELECT * FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1 FOR UPDATE',
    [ch.account_id],
  )).rows[0];
  if (!deed) throw new GameError('no_deed', 'Claim an in-game street deed first.');
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const room = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  await client.query(
    `UPDATE city_home_activities
        SET status='closed', close_reason='superseded', closed_at=now()
      WHERE home_key=$1 AND authority_token=$2 AND status='open'`,
    [room.home_key, room.authority_token],
  );
  const id = crypto.randomUUID();
  const hostGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const layoutRev = Math.max(1, Math.floor(Number(room.layout_revision || 1)));
  const rawLayout = String(room.layout_json || '["cipher_desk","workbench","wall_safe"]');
  const layoutJson = rawLayout.length >= 1 && rawLayout.length <= 10000
    ? rawLayout
    : '["cipher_desk","workbench","wall_safe"]';
  await client.query(
    `INSERT INTO city_home_activities
       (id, home_key, authority_token, host_account_id, host_character_id, host_generation,
        puzzle_id, layout_revision, layout_json, status, close_reason, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', NULL, NULL)`,
    [id, room.home_key, room.authority_token, ch.account_id, ch.id, hostGen, puzzleId, layoutRev, layoutJson],
  );
  return {
    ok: true,
    op: 'city_home_host',
    activityId: id,
    homeKey: room.home_key,
    district: deed.district,
    puzzleId,
    layoutRevision: layoutRev,
  };
}

export async function solveHomeActivity(ch: CharacterRecord, activityId: DomainValue, body: DomainValue, client: PoolClientLike, h?: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot visit a deed room from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', 'Cannot solve a hosted room puzzle from a hospital bed.');
  const actId = String(activityId ?? body?.activityId ?? '').trim();
  if (!actId) throw new GameError('no_activity', 'Choose an open hosted room activity.');
  const answer = String(body?.answer ?? '').trim();
  if (!answer || answer.length > 160) {
    throw new GameError('answer', 'Provide an answer to solve this hosted room puzzle.');
  }
  const act = (await client.query(
    `SELECT a.*, sd.district
       FROM city_home_activities a
       JOIN street_deeds sd ON sd.name_lc = a.home_key AND sd.home_authority_token = a.authority_token AND sd.onchain_token_id IS NULL
       JOIN characters hc ON hc.id = a.host_character_id AND hc.alive
      WHERE a.id=$1`,
    [actId],
  )).rows[0];
  if (!act || act.status !== 'open') throw new GameError('activity_closed', 'That hosted room puzzle is no longer open.');
  const isHost = act.host_account_id === ch.account_id || act.host_character_id === ch.id;
  if (!isHost && ch.loc !== act.district) {
    throw new GameError('location', `Travel to ${act.district} to join this hosted room puzzle.`, { district: act.district });
  }
  const claimed = await client.query(
    `INSERT INTO city_home_activity_completions (activity_id, character_id)
     VALUES ($1, $2) ON CONFLICT (activity_id, character_id) DO NOTHING RETURNING activity_id`,
    [act.id, ch.id],
  );
  if (!claimed.rowCount) {
    throw new GameError('already_solved', 'You already solved this hosted room puzzle.');
  }
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + 6 * 3600 * 1000);
  const existingBuff = (await client.query('SELECT character_id, expires_at FROM city_home_prep_buffs WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  const buffAlreadyActive = !!existingBuff?.expires_at && new Date(existingBuff.expires_at).getTime() > nowMs;
  if (existingBuff) {
    await client.query(
      'UPDATE city_home_prep_buffs SET activity_id=$2, puzzle_id=$3, expires_at=$4, created_at=now() WHERE character_id=$1',
      [ch.id, act.id, act.puzzle_id, expiresAt],
    );
  } else {
    await client.query(
      'INSERT INTO city_home_prep_buffs (character_id, activity_id, puzzle_id, expires_at) VALUES ($1, $2, $3, $4)',
      [ch.id, act.id, act.puzzle_id, expiresAt],
    );
  }
  const lvl = levelOf(Number(ch.respect || 0));
  const maxN = h?.owned
    ? nerveCapOf(lvl, h.owned.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned.curator100?.has?.('crimes') ? 2 : 0)
    : Math.max(Number(ch.nerve || 0), nerveCapOf(lvl));
  const nerveBefore = Number(ch.nerve || 0);
  const nextNerve = buffAlreadyActive ? nerveBefore : Math.max(nerveBefore, Math.min(maxN, nerveBefore + 4));
  const nerveGained = Math.max(0, Math.round(nextNerve - nerveBefore));
  if (nerveGained > 0) {
    ch.nerve = nextNerve;
    await client.query('UPDATE characters SET nerve=$2 WHERE id=$1', [ch.id, nextNerve]);
  }
  return {
    ok: true,
    op: 'city_home_solve',
    activityId: act.id,
    puzzleId: act.puzzle_id,
    district: act.district,
    nerveGained,
    prepBuffExpiresAt: expiresAt.toISOString(),
  };
}
