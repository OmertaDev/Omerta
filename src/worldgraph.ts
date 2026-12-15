import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// Compact data-driven World Graph: conserved crafting recipes + mystery journals (Belladonna & Property Inquiry).
import crypto from 'node:crypto';
import { GameError, assertStreetActor } from './game.ts';
import { levelOf, jailed, hospitalized, nerveCapOf, ladderFx, dayOf } from './rules.ts';
import { inventoryBoard, grantMaterial, consumeMaterial, mintItem } from './items.ts';
import { unclaimedCityIntelCountOf } from './syndicate.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { addHotLootPity } from './hotloot.ts';

const safeStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function parseOptionalHomeKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new GameError('no_deed', 'Invalid deed home key.');
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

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
const MAX_TIMED_SLOT = Math.floor(8_640_000_000_000_000 / TIMED_CASE_WINDOW_MS) - 1;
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

function timedWorldGraphForSlot(slot: number) {
  const idx = ((slot % TIMED_CASE_ROTATION.length) + TIMED_CASE_ROTATION.length) % TIMED_CASE_ROTATION.length;
  const tpl = TIMED_CASE_ROTATION[idx];
  const graphId = `timed-case-${slot}`;
  const leadId = `mystery:timed-${slot}-lead`;
  const closeId = `mystery:timed-${slot}-close`;
  const startsAt = new Date(slot * TIMED_CASE_WINDOW_MS).toISOString();
  const endsAt = new Date((slot + 1) * TIMED_CASE_WINDOW_MS).toISOString();
  return {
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
  };
}

export function activeTimedWorldGraphs(now = Date.now()) {
  const slot = Math.max(0, Math.min(MAX_TIMED_SLOT, Math.floor(now / TIMED_CASE_WINDOW_MS)));
  return [timedWorldGraphForSlot(slot)];
}

export function resolveMysteryGraph(graphId: DomainValue, now = Date.now(), { allowHistoricalTimed = false }: { allowHistoricalTimed?: boolean } = {}) {
  const key = typeof graphId === 'string' ? graphId : '';
  if (Object.hasOwn(MYSTERY_GRAPHS, key)) return MYSTERY_GRAPHS[key];
  const active = activeTimedWorldGraphs(now).find((g: DomainValue) => g.id === key);
  if (active) return active;
  if (allowHistoricalTimed) {
    const match = /^timed-case-(\d+)$/.exec(key);
    if (match) {
      const slot = Number(match[1]);
      const currentSlot = Math.floor(now / TIMED_CASE_WINDOW_MS);
      if (Number.isSafeInteger(slot) && String(slot) === match[1] && slot >= 0 && slot <= Math.min(currentSlot, MAX_TIMED_SLOT)) {
        return timedWorldGraphForSlot(slot);
      }
    }
  }
  return null;
}

async function findDistrictResidentNpc(client: Queryable, ch: CharacterRecord, district: DomainValue) {
  return (await client.query(
    'SELECT id, generation FROM characters WHERE alive AND is_npc AND loc=$1 AND id<>$2 ORDER BY id LIMIT 1',
    [district, ch.id],
  )).rows[0] || null;
}

async function grantDistrictResidentFavor(client: PoolClientLike, ch: CharacterRecord, district: DomainValue, preferredNpc: DomainValue = null) {
  const distKey = safeStr(district).toLowerCase();
  if (!distKey) return null;
  const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const npc = preferredNpc || (await findDistrictResidentNpc(client, ch, distKey));
  let nextNpcFavor = 0;
  if (npc) {
    const npcGen = Math.max(1, Math.floor(Number(npc.generation || 1)));
    const cur = (await client.query(
      `SELECT favor FROM city_npc_favors
        WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
      [ch.id, ownerGen, npc.id, npcGen],
    )).rows[0];
    nextNpcFavor = Math.min(3, Math.max(1, Number(cur?.favor || 0) + 1));
    if (cur) {
      await client.query(
        `UPDATE city_npc_favors SET favor=$5, updated_at=now()
          WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
        [ch.id, ownerGen, npc.id, npcGen, nextNpcFavor],
      );
    } else {
      await client.query(
        `INSERT INTO city_npc_favors (owner_character_id, owner_generation, npc_character_id, npc_generation, favor, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (owner_character_id, owner_generation, npc_character_id, npc_generation)
         DO UPDATE SET favor = LEAST(3, city_npc_favors.favor + 1), updated_at = now()`,
        [ch.id, ownerGen, npc.id, npcGen, nextNpcFavor],
      );
    }
  }
  const seedFavor = Math.min(3, Math.max(1, nextNpcFavor || 1));
  const distRow = (await client.query<{ favor: number }>(
    `INSERT INTO city_district_favors (owner_character_id, owner_generation, district, favor, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (owner_character_id, owner_generation, district)
     DO UPDATE SET favor = LEAST(3, GREATEST(city_district_favors.favor + 1, $4)), updated_at = now()
     RETURNING favor`,
    [ch.id, ownerGen, distKey, seedFavor],
  )).rows[0];
  const nextFavor = Math.max(nextNpcFavor, Math.min(3, Math.max(1, Number(distRow?.favor || seedFavor))));
  return { npcId: npc?.id || null, district: distKey, favor: nextFavor };
}

export async function districtFavorsOf(
  db: Queryable,
  characterId: string,
  generation: number,
): Promise<Record<string, number>> {
  const charId = safeStr(characterId);
  if (!charId) return {};
  const ownerGen = Math.max(1, Math.floor(Number(generation || 1)));
  const out: Record<string, number> = {};
  const bump = (distRaw: unknown, favRaw: unknown) => {
    const dist = safeStr(distRaw).toLowerCase();
    const fav = Math.max(0, Math.min(3, Number(favRaw || 0)));
    if (dist && fav > (out[dist] || 0)) out[dist] = fav;
  };
  const distRows = (await db.query<{ district: string; favor: number }>(
    `SELECT district, favor FROM city_district_favors
      WHERE owner_character_id=$1 AND owner_generation=$2 AND favor > 0`,
    [charId, ownerGen],
  )).rows;
  for (const r of distRows) bump(r.district, r.favor);
  const npcRows = (await db.query<{ district: string; favor: number }>(
    `SELECT c.loc AS district, f.favor
       FROM city_npc_favors f
       JOIN characters c ON c.id = f.npc_character_id AND c.alive AND c.is_npc AND c.generation = f.npc_generation
      WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor > 0`,
    [charId, ownerGen],
  )).rows;
  for (const r of npcRows) bump(r.district, r.favor);
  return out;
}

export async function hasDistrictInnerCircle(
  db: DbPool | PoolClientLike,
  characterId: string,
  generation: number,
  district: string,
): Promise<boolean> {
  const charId = safeStr(characterId);
  const distKey = safeStr(district).toLowerCase();
  if (!charId || !distKey) return false;
  const ownerGen = Math.max(1, Math.floor(Number(generation || 1)));
  const distHit = (await db.query(
    `SELECT 1 FROM city_district_favors
      WHERE owner_character_id=$1 AND owner_generation=$2 AND district=$3 AND favor >= 3
      LIMIT 1`,
    [charId, ownerGen, distKey],
  )).rows[0];
  if (distHit) return true;
  const npcHit = (await db.query(
    `SELECT 1 FROM city_npc_favors f
       JOIN characters c ON c.id = f.npc_character_id AND c.alive AND c.is_npc AND c.generation = f.npc_generation
      WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND c.loc=$3 AND f.favor >= 3
      LIMIT 1`,
    [charId, ownerGen, distKey],
  )).rows[0];
  return Boolean(npcHit);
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
      title: (Object.hasOwn(ITEM_TEMPLATES, s.templateId) ? ITEM_TEMPLATES[s.templateId]?.title : null) || s.templateId,
    })),
    items: board.items.map((item: DomainValue) => {
      const tpl = Object.hasOwn(ITEM_TEMPLATES, item.templateId) ? ITEM_TEMPLATES[item.templateId] : null;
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

export function recipeCatalogView(ch: CharacterRecord, owned: OwnedState, accountInventory: DomainValue, heirloomCarId: DomainValue = null) {
  const stackMap = new Map(accountInventory.stacks.map((s: DomainValue) => [s.templateId, s.qty]));
  const lockedHeirloomId = heirloomCarId ?? owned?.heirloomCarId ?? owned?.heirloom_car_id ?? null;
  const eligibleCars = (owned?.cars || []).filter((c: DomainValue) => !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip && (!lockedHeirloomId || String(c.id) !== String(lockedHeirloomId)));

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
  const allGraphs: DomainValue[] = [...Object.values(MYSTERY_GRAPHS), ...activeTimedWorldGraphs()];
  const knownIds = new Set(allGraphs.map((g: DomainValue) => g.id));
  for (const r of rows) {
    if (r.status === 'active' && !knownIds.has(r.graph_id)) {
      const historical = resolveMysteryGraph(r.graph_id, Date.now(), { allowHistoricalTimed: true });
      if (historical) {
        allGraphs.push(historical);
        knownIds.add(historical.id);
      }
    }
  }
  return allGraphs.map((g: DomainValue) => formatCatalogMystery(g, byId.get(g.id)));
}

export async function historicalMysteriesForAccount(q: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const rows = (await q.query(
    `SELECT m.id, m.graph_id, m.graph_version, m.owner_scope, m.owner_id, m.status, m.created_at,
            (SELECT COUNT(*) FROM operation_escrow e WHERE e.operation_id = m.id) AS escrow_count
       FROM mystery_instances m
      WHERE m.authority_account_id=$1
        AND NOT (m.owner_scope='character' AND m.owner_id=$2)
        AND (m.status='active' OR EXISTS (SELECT 1 FROM operation_escrow e WHERE e.operation_id = m.id))
      ORDER BY m.created_at DESC
      LIMIT 50`,
    [accountId, ch.id],
  )).rows;
  return rows.map((r: DomainValue) => {
    const g = resolveMysteryGraph(r.graph_id, Date.now(), { allowHistoricalTimed: true });
    const base = `/v1/worldgraph/mysteries/${seg(r.graph_id)}`;
    return {
      instanceId: r.id,
      graphId: r.graph_id,
      version: Number(r.graph_version || 1),
      title: g?.title || r.graph_id,
      ownerScope: r.owner_scope,
      ownerId: r.owner_id,
      status: r.status,
      escrowCount: Number(r.escrow_count || 0),
      createdAt: new Date(r.created_at).toISOString(),
      actions: r.status === 'active'
        ? [issuedAction(`${r.graph_id}:cancel:${r.id}`, 'Cancel & release escrow', `${base}/cancel`, { instanceId: r.id }, [], 'Cancels this historical mystery and releases any escrowed items.')]
        : [],
    };
  });
}

export async function loadMysteryProjection(q: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const nowMs = Date.now();
  const graph = resolveMysteryGraph(graphId, nowMs, { allowHistoricalTimed: true });
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const expiredTimed = graph.season === 'timed' && Boolean(graph.endsAt) && Date.parse(graph.endsAt) <= nowMs;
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
    const status = st?.state === 'completed'
      ? 'completed'
      : (inst.status === 'active' ? 'available' : inst.status);
    const blockedBy: DomainValue[] = [];
    if (inst.status === 'active' && status !== 'completed') {
      if (expiredTimed) blockedBy.push({ code: 'expired', endsAt: graph.endsAt });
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
      available: inst.status === 'active' && blockedBy.length === 0 && status !== 'completed',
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

  const nextIncomplete = inst.status === 'active'
    ? visibleNodes.find((n: DomainValue) => n.status !== 'completed')
    : null;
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot investigate mysteries from lockup.' } });
  const graph = resolveMysteryGraph(graphId);
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const isDistrictOrTimed = (typeof graph.id === 'string' && graph.id.startsWith('district-') && graph.id.endsWith('-story'))
    || graph.season === 'timed';
  const entryNode = (graph.nodes || []).find((n: DomainValue) => n.visibility === 'public') || graph.nodes?.[0] || null;
  const entryDistrict = graph.district || entryNode?.district || null;
  if (isDistrictOrTimed) {
    if (entryDistrict && ch.loc !== entryDistrict) {
      throw new GameError('location', `Visit ${entryDistrict} first.`, { district: entryDistrict });
    }
    if (entryNode?.minLevel && levelOf(Number(ch.respect || 0)) < entryNode.minLevel) {
      throw new GameError('level', `Requires level ${entryNode.minLevel}.`);
    }
  }
  const existing = (await client.query(
    `SELECT id, status FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
    [ch.id, accountId, graph.id, graph.version],
  )).rows[0];
  let ownerGen: number | null = null;
  let npcCharId: string | null = null;
  let npcGen: number | null = null;
  if (isDistrictOrTimed && entryDistrict && (!existing || existing.status === 'canceled')) {
    const localNpc = await findDistrictResidentNpc(client, ch, entryDistrict);
    if (localNpc) {
      ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
      npcCharId = String(localNpc.id);
      npcGen = Math.max(1, Math.floor(Number(localNpc.generation || 1)));
    }
  }
  if (!existing) {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO mystery_instances
         (id, graph_id, graph_version, owner_scope, owner_id, authority_account_id, status, definition_hash,
          owner_generation, npc_character_id, npc_generation)
       VALUES ($1, $2, $3, 'character', $4, $5, 'active', $6, $7, $8, $9)`,
      [id, graph.id, graph.version, ch.id, accountId, crypto.createHash('sha256').update(`v${graph.version}:${graph.id}`).digest('hex'), ownerGen, npcCharId, npcGen],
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
          SET status='active', canceled_at=NULL, completed_at=NULL, failed_at=NULL,
              owner_generation=$2, npc_character_id=$3, npc_generation=$4, updated_at=now()
        WHERE id=$1`,
      [existing.id, ownerGen, npcCharId, npcGen],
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot work a mystery lead from lockup.' } });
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
    await client.query(`UPDATE mystery_instances SET status='completed', completed_at=now(), updated_at=now() WHERE id=$1`, [inst.id]);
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
      await grantMaterial(client, owner, 'mat:salvage_parts', 1);
      await grantDistrictResidentFavor(client, ch, node.district || graph.district || ch.loc);
    }
  } else {
    await client.query(`UPDATE mystery_instances SET updated_at=now() WHERE id=$1`, [inst.id]);
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

export async function cancelMysteryInstance(client: PoolClientLike, accountId: DomainValue, graphId: DomainValue, instanceId: DomainValue) {
  const res = await client.query(
    `UPDATE mystery_instances SET status='canceled', canceled_at=now(), updated_at=now()
      WHERE id=$1 AND authority_account_id=$2 AND graph_id=$3 AND status='active'
      RETURNING id`,
    [instanceId, accountId, graphId],
  );
  if (!res.rowCount) throw new GameError('mystery_unavailable', 'That mystery instance is unavailable.');
  const escrows = (await client.query(
    `SELECT e.item_id, e.depositor_scope, e.depositor_id, i.template_id
       FROM operation_escrow e
       JOIN item_instances i ON i.id = e.item_id
      WHERE e.operation_id=$1
      ORDER BY e.item_id ASC
      FOR UPDATE`,
    [instanceId],
  )).rows;
  const releasedItems: DomainValue[] = [];
  for (const esc of escrows) {
    let toScope: 'account' | 'character' = esc.depositor_scope === 'character' ? 'character' : 'account';
    let toId = String(esc.depositor_id);
    if (toScope === 'character') {
      const liveDep = (await client.query(
        'SELECT 1 FROM characters WHERE id=$1 AND account_id=$2 AND alive FOR SHARE',
        [toId, String(accountId)],
      )).rows[0];
      if (!liveDep) {
        toScope = 'account';
        toId = String(accountId);
      }
    }
    await client.query('DELETE FROM operation_escrow WHERE item_id=$1 AND operation_id=$2', [esc.item_id, instanceId]);
    await client.query(
      `UPDATE item_instances
          SET owner_scope=$2, owner_id=$3, state='active', updated_at=now()
        WHERE id=$1 AND owner_scope='operation' AND owner_id=$4 AND state='escrowed'`,
      [esc.item_id, toScope, toId, instanceId],
    );
    const eventId = crypto.randomUUID();
    const guardKey = `release:${esc.item_id}:${eventId}`;
    const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
    await client.query(
      `INSERT INTO item_mutation_guards
         (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
       VALUES ($1, 'release_escrow', $2, $3, $4, $5, '{}', now())`,
      [guardKey, toScope, toId, reqHash, esc.item_id],
    );
    await client.query(
      `INSERT INTO item_events
         (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
          from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
       VALUES ($1, 'released:0', 'released', 'used_in_mystery', $2, $3, 'standard',
               'operation', $4, $5, $6, 'cancel_mystery_escrow', $7)`,
      [eventId, esc.item_id, esc.template_id, String(instanceId), toScope, toId, guardKey],
    );
    releasedItems.push({ id: String(esc.item_id), templateId: String(esc.template_id), ownerScope: toScope, ownerId: toId });
  }
  return { ok: true, instanceId, status: 'canceled', ...(releasedItems.length ? { releasedItems } : {}) };
}

export async function salvageGarageCar(client: PoolClientLike, accountId: DomainValue, ch: CharacterRecord, h: ActionContext, recipeId: DomainValue, carId: DomainValue) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot salvage garage cars from lockup.' } });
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot craft items from lockup.' } });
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
  const hl = (await db.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [accountId])).rows[0];
  const recipes = recipeCatalogView(ch, owned, rawAccountInv, hl?.heirloom_car_id || null);
  const unclaimedIntelCount = await unclaimedCityIntelCountOf(db, accountId, ch);
  const accountInv = decorateInventory(rawAccountInv, { assignable: true });
  const characterInv = decorateInventory(rawCharInv);
  const npcs = await listDistrictContacts(db, ch);
  return {
    district: ch.loc,
    mysteries,
    recipes,
    npcs,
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

const HOME_PUZZLE_SPECS: Record<string, { clue: string; requiredFurnishing: string; answers: readonly string[] }> = Object.freeze({
  'evening-notebook': {
    clue: 'Match the cipher notebook to the harbor desk fixture in this room (e.g. cipher_desk).',
    requiredFurnishing: 'cipher_desk',
    answers: ['cipher_desk', 'cipher desk', 'notebook', 'ledger', 'pier'],
  },
  'lights-out': {
    clue: 'Name the hidden wall fixture that stays sealed when the room goes dark (e.g. wall_safe).',
    requiredFurnishing: 'wall_safe',
    answers: ['wall_safe', 'wall safe', 'breaker', 'blackout', 'lights out'],
  },
  'visitor-welcome': {
    clue: 'Name the room fixture where visitors sign in and prep tools (e.g. workbench).',
    requiredFurnishing: 'workbench',
    answers: ['workbench', 'guestbook', 'welcome', 'parlor', 'map_table', 'map table'],
  },
});

function normalizeHomeAnswer(raw: DomainValue) {
  return safeStr(raw).toLowerCase().replace(/\s+/g, ' ');
}

function safeParseFurnishings(raw: DomainValue): string[] {
  if (Array.isArray(raw)) return raw.filter((x: DomainValue): x is string => typeof x === 'string');
  try {
    const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]');
    return Array.isArray(parsed) ? parsed.filter((x: DomainValue): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function getHomeInterior(pool: Queryable, ch: CharacterRecord, rawHomeKey?: DomainValue) {
  const requestedKey = typeof rawHomeKey === 'string' && rawHomeKey.trim() ? rawHomeKey.trim().toLowerCase() : null;
  const ownDeed = (await pool.query(
    'SELECT name, name_lc, district, account_id, home_authority_token FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1',
    [ch.account_id],
  )).rows[0] || null;
  let deed = ownDeed;
  if (requestedKey && requestedKey !== ownDeed?.name_lc) {
    const other = (await pool.query(
      `SELECT sd.name, sd.name_lc, sd.district, sd.account_id, sd.home_authority_token,
              (SELECT c.name FROM characters c WHERE c.account_id=sd.account_id AND c.alive LIMIT 1) AS owner_name
         FROM street_deeds sd
        WHERE sd.name_lc=$1 AND sd.onchain_token_id IS NULL
        LIMIT 1`,
      [requestedKey],
    )).rows[0] || null;
    if (other) {
      const invited = (await pool.query(
        `SELECT 1 FROM city_home_invitations
          WHERE home_key=$1 AND authority_token=$2 AND guest_account_id=$3 AND guest_character_id=$4 AND status='accepted'
          LIMIT 1`,
        [other.name_lc, other.home_authority_token || '', ch.account_id, ch.id],
      )).rows[0];
      if (other.account_id === ch.account_id || Boolean(invited)) deed = other;
    }
  }
  const mine = Boolean(deed && deed.account_id === ch.account_id);
  const room = deed?.home_authority_token
    ? (await pool.query(
        'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2',
        [deed.name_lc, deed.home_authority_token],
      )).rows[0] || null
    : null;
  const activities = (await pool.query(
    `SELECT a.id, a.home_key, a.host_account_id, a.host_character_id, a.puzzle_id, a.layout_revision, a.layout_json, a.created_at,
            sd.name AS street_name, sd.district, hc.name AS host_name,
            EXISTS (SELECT 1 FROM city_home_activity_completions ac WHERE ac.activity_id = a.id AND ac.character_id = $3) AS solved_by_me
       FROM city_home_activities a
       JOIN street_deeds sd ON sd.name_lc = a.home_key AND sd.home_authority_token = a.authority_token AND sd.onchain_token_id IS NULL
       JOIN characters hc ON hc.id = a.host_character_id AND hc.alive
      WHERE a.status = 'open'
        AND (
          a.host_account_id = $2
          OR (
            sd.district = $1
            AND EXISTS (
              SELECT 1 FROM city_home_invitations inv
               WHERE inv.home_key = a.home_key
                 AND inv.authority_token = a.authority_token
                 AND inv.guest_account_id = $2
                 AND inv.guest_character_id = $3
                 AND inv.status = 'accepted'
            )
          )
        )
      ORDER BY a.created_at DESC`,
    [ch.loc, ch.account_id, ch.id],
  )).rows;
  const buff = (await pool.query(
    'SELECT activity_id, puzzle_id, expires_at FROM city_home_prep_buffs WHERE character_id=$1 AND expires_at > now()',
    [ch.id],
  )).rows[0] || null;
  return {
    district: ch.loc,
    home: deed ? {
      key: deed.name_lc,
      name: deed.name,
      district: deed.district,
      activated: Boolean(room),
      mine,
      ownerName: mine ? ch.name : (deed.owner_name || 'Deed Holder'),
    } : null,
    deed: deed ? { name: deed.name, homeKey: deed.name_lc, district: deed.district, activated: Boolean(room), mine } : null,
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
      solvedByMe: Boolean(a.solved_by_me),
      puzzleId: a.puzzle_id,
      clue: HOME_PUZZLE_SPECS[String(a.puzzle_id)]?.clue || 'Inspect the hosted room furnishings to answer.',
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot activate a deed room from lockup.' } });
  const wantedKey = parseOptionalHomeKey(body?.homeKey);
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
  const rawFurn = body?.furnishings ?? body?.layout;
  const parsedFurn = Array.isArray(rawFurn)
    ? [...new Set(rawFurn.filter((x: DomainValue): x is string => typeof x === 'string').map((x: string) => x.trim()).filter((x: string) => HOME_FURNISHINGS.includes(x)))].slice(0, 6)
    : [];
  const defaultFurnishings = parsedFurn.length ? parsedFurn : ['cipher_desk', 'workbench', 'wall_safe'];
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot remodel a deed room from lockup.' } });
  const raw = body?.furnishings ?? body?.layout;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) {
    throw new GameError('bad_layout', 'Choose 1 to 6 furnishings for your deed room.');
  }
  const allowed = new Set<string>(HOME_FURNISHINGS);
  const seen = new Set<string>();
  const furnishings: string[] = [];
  for (const item of raw) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!allowed.has(s)) throw new GameError('bad_layout', `Unknown room furnishing: ${s || 'empty'}.`);
    if (seen.has(s)) continue;
    seen.add(s);
    furnishings.push(s);
  }
  const wantedKey = parseOptionalHomeKey(body?.homeKey);
  const deed = wantedKey
    ? (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND name_lc=$2 AND onchain_token_id IS NULL FOR UPDATE',
        [ch.account_id, wantedKey],
      )).rows[0]
    : (await client.query(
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
  const openAct = (await client.query(
    `SELECT id, puzzle_id FROM city_home_activities
      WHERE home_key=$1 AND authority_token=$2 AND status='open'
      FOR UPDATE`,
    [room.home_key, room.authority_token],
  )).rows[0];
  if (openAct) {
    const reqFurn = HOME_PUZZLE_SPECS[String(openAct.puzzle_id)]?.requiredFurnishing;
    if (reqFurn && !furnishings.includes(reqFurn)) {
      await client.query(
        `UPDATE city_home_activities
            SET status='closed', close_reason='layout_changed', closed_at=now()
          WHERE id=$1`,
        [openAct.id],
      );
    } else {
      await client.query(
        `UPDATE city_home_activities
            SET layout_revision=$2, layout_json=$3
          WHERE id=$1`,
        [openAct.id, nextLayoutRevision, layoutJson],
      );
    }
  }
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
  assertStreetActor(ch, { msgs: { jailed: 'Cannot host a deed room puzzle from lockup.' } });
  const puzzleId = safeStr(body?.puzzleId);
  if (!HOME_PUZZLE_IDS.includes(puzzleId as typeof HOME_PUZZLE_IDS[number])) {
    throw new GameError('bad_puzzle', "Choose 'evening-notebook', 'lights-out', or 'visitor-welcome'.");
  }
  const wantedKey = parseOptionalHomeKey(body?.homeKey);
  const deed = wantedKey
    ? (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND name_lc=$2 AND onchain_token_id IS NULL FOR UPDATE',
        [ch.account_id, wantedKey],
      )).rows[0]
    : (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1 FOR UPDATE',
        [ch.account_id],
      )).rows[0];
  if (!deed) throw new GameError('no_deed', 'Claim an in-game street deed first.');
  if (ch.loc !== deed.district) {
    throw new GameError('location', `Travel to ${deed.district} to host a room puzzle in this deed.`, { district: deed.district });
  }
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const room = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const roomFurnishings = safeParseFurnishings(room.layout_json);
  const puzzleSpec = HOME_PUZZLE_SPECS[puzzleId];
  if (puzzleSpec?.requiredFurnishing && !roomFurnishings.includes(puzzleSpec.requiredFurnishing)) {
    throw new GameError('missing_furnishing', `Install ${puzzleSpec.requiredFurnishing} in your deed room before hosting ${puzzleId}.`);
  }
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
  assertStreetActor(ch, {
    msgs: {
      jailed: 'Cannot visit a deed room from lockup.',
      hosp: 'Cannot solve a hosted room puzzle from a hospital bed.',
    },
  });
  const actId = safeStr(activityId) || safeStr(body?.activityId);
  if (!actId) throw new GameError('no_activity', 'Choose an open hosted room activity.');
  const answer = safeStr(body?.answer);
  if (!answer || answer.length > 160) {
    throw new GameError('answer', 'Provide an answer to solve this hosted room puzzle.');
  }
  const act = (await client.query(
    `SELECT a.*, sd.district
       FROM city_home_activities a
       JOIN street_deeds sd ON sd.name_lc = a.home_key AND sd.home_authority_token = a.authority_token AND sd.onchain_token_id IS NULL
       JOIN characters hc ON hc.id = a.host_character_id AND hc.alive
      WHERE a.id=$1
      FOR UPDATE OF a`,
    [actId],
  )).rows[0];
  if (!act || act.status !== 'open') throw new GameError('activity_closed', 'That hosted room puzzle is no longer open.');
  const isHost = act.host_account_id === ch.account_id || act.host_character_id === ch.id;
  if (isHost) {
    throw new GameError('own_activity', 'Guests solve hosted deed room puzzles — invite a visitor to solve yours.');
  }
  if (ch.loc !== act.district) {
    throw new GameError('location', `Travel to ${act.district} to join this hosted room puzzle.`, { district: act.district });
  }
  const acceptedInvite = (await client.query(
    `SELECT 1 FROM city_home_invitations
      WHERE home_key=$1 AND authority_token=$2 AND guest_account_id=$3 AND guest_character_id=$4 AND status='accepted'
      LIMIT 1`,
    [act.home_key, act.authority_token, ch.account_id, ch.id],
  )).rows[0];
  if (!acceptedInvite) {
    throw new GameError('invitation_required', 'Accept an invitation from the deed holder before entering this hosted room puzzle.');
  }
  const spec = HOME_PUZZLE_SPECS[String(act.puzzle_id)] || null;
  const normAns = normalizeHomeAnswer(answer);
  if (!spec || !spec.answers.includes(normAns)) {
    throw new GameError('wrong_answer', `That answer does not match the room clue. Hint: ${spec?.clue || 'Check the room furnishings.'}`);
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
  const sharpUntil = new Date(Math.max(ch.drill_sharp_until ? new Date(ch.drill_sharp_until).getTime() : 0, nowMs + 2 * 3600 * 1000));
  ch.drill_sharp_until = sharpUntil;
  await client.query('UPDATE characters SET drill_sharp_until=$2 WHERE id=$1', [ch.id, sharpUntil]);
  let hotLootPity: DomainValue = null;
  if (!buffAlreadyActive) {
    try { hotLootPity = await addHotLootPity(client, ch.id, 2, h?.owned); } catch { /* non-blocking */ }
  }
  return {
    ok: true,
    op: 'city_home_solve',
    activityId: act.id,
    puzzleId: act.puzzle_id,
    district: act.district,
    nerveGained,
    drillSharpUntil: sharpUntil.toISOString(),
    ...(hotLootPity ? { hotLootPity } : {}),
    prepBuffExpiresAt: expiresAt.toISOString(),
  };
}

// ── CITY 1.5 DISTRICT PvE DRILLS, NPC CONTACTS & DEED HOME EXTENSIONS (Wave 23 #62) ──────────────
export const DISTRICT_DRILLS = Object.freeze([
  { id: 'docks-patrol', district: 'docks', title: 'Pier Nine Watch Spar', enemyName: 'Harbor Watchman', enemyRole: 'Dockside Patrol', summary: 'Read the patrol lantern feints on the wet timber pier without alerting the port authority.' },
  { id: 'neon-patrol', district: 'neon', title: 'Velvet Rope Standoff', enemyName: 'Club Doorman', enemyRole: 'Neon Mile Bouncer', summary: 'Outmaneuver a veteran door heavy in the alley behind the marquee.' },
  { id: 'foundry-patrol', district: 'foundry', title: 'Slag Yard Test', enemyName: 'Foundry Foreman', enemyRole: 'Shift Enforcer', summary: 'Hold your footing in the iron yard against telegraphed wrench swings.' },
  { id: 'brick-patrol', district: 'brick', title: 'Courtyard Tenement Drill', enemyName: 'Brick Ward Runner', enemyRole: 'Rooftop Lookout', summary: 'Counter quick alleyway feints and talk down the courtyard watch.' },
  { id: 'canal-patrol', district: 'canal', title: 'Lockhouse Night Drill', enemyName: 'Sluice Keeper', enemyRole: 'Canal Guard', summary: 'Navigate tight lockhouse catwalks with disciplined guard and counters.' },
  { id: 'cathedral-patrol', district: 'cathedral', title: 'Cloister Bell-Tower Drill', enemyName: 'Vestry Steward', enemyRole: 'Cathedral Warden', summary: 'Match wits and poise beneath the stone arches without breaking silence.' },
]);

const DISTRICT_CONTACTS = Object.freeze([
  { id: 'contact-docks', district: 'docks', name: 'Irene Bell', role: 'Harbor Registry Clerk', graphId: 'district-docks-story' },
  { id: 'contact-neon', district: 'neon', name: 'Nico Bellini', role: 'Neon Mile Fixer', graphId: 'district-neon-story' },
  { id: 'contact-foundry', district: 'foundry', name: 'Marco Ferri', role: 'Foundry Toolmaker', graphId: 'district-foundry-story' },
  { id: 'contact-brick', district: 'brick', name: 'Sal Romano', role: 'Brick Ward Super', graphId: 'district-brick-story' },
  { id: 'contact-canal', district: 'canal', name: 'Clara Voss', role: 'Canal Lockhouse Keeper', graphId: 'district-canal-story' },
  { id: 'contact-cathedral', district: 'cathedral', name: 'Father Anselm', role: 'Cathedral Archivist', graphId: 'district-cathedral-story' },
]);

const ENEMY_INTENTS = Object.freeze(['heavy_swing', 'guard_stance', 'feint_jab', 'press_advantage'] as const);
const DRILL_MOVES = Object.freeze(['strike', 'guard', 'feint', 'negotiate', 'retreat'] as const);

function nextDrillIntent(drillId: string, turn: number): string {
  const hash = crypto.createHash('sha256').update(`${drillId}:${turn}`).digest()[0];
  return ENEMY_INTENTS[hash % ENEMY_INTENTS.length];
}

function intentTelegraph(intent: string): string {
  switch (intent) {
    case 'heavy_swing': return 'Winding up a heavy swing (Guard counters and staggers)';
    case 'guard_stance': return 'Bracing behind a tight guard (Feint breaks stance)';
    case 'feint_jab': return 'Setting up a quick feint (Strike punishes the opening)';
    default: return 'Pressing forward aggressively (Strike or Guard holds the line)';
  }
}

function parseEncounterModel(raw: DomainValue) {
  let m: DomainValue = {};
  try { m = JSON.parse(String(raw || '{}')); } catch { m = {}; }
  return {
    playerHp: Number(m.playerHp ?? 30),
    playerMaxHp: Number(m.playerMaxHp ?? 30),
    playerStamina: Number(m.playerStamina ?? 12),
    playerMaxStamina: Number(m.playerMaxStamina ?? 12),
    enemyHp: Number(m.enemyHp ?? 28),
    enemyMaxHp: Number(m.enemyMaxHp ?? 28),
    enemyIntent: String(m.enemyIntent || 'heavy_swing'),
    turn: Number(m.turn ?? 1),
    log: Array.isArray(m.log) ? m.log : [],
  };
}

function formatEncounterRow(row: DomainValue) {
  const drill = DISTRICT_DRILLS.find((d) => d.id === row.scenario_id) || DISTRICT_DRILLS[0];
  const m = parseEncounterModel(row.model_json);
  const active = row.status === 'active';
  const moves = active
    ? DRILL_MOVES.map((move) => issuedAction(
        `drill:${row.id}:${move}`,
        move === 'strike' ? 'Strike' : move === 'guard' ? 'Guard' : move === 'feint' ? 'Feint' : move === 'negotiate' ? 'Negotiate' : 'Retreat',
        `/v1/city/encounters/${seg(row.id)}/act`,
        { move },
        move === 'feint' && m.playerStamina < 3 ? [{ code: 'stamina', required: 3, current: m.playerStamina }] : [],
        move === 'retreat' ? 'Exit the tactical drill safely (no core health change).' : 'Spend drill turn; core character health and cash are unaffected.',
      ))
    : [];
  return {
    id: row.id,
    drillId: row.scenario_id,
    scenarioId: row.scenario_id,
    district: row.district,
    title: drill.title,
    enemyName: drill.enemyName,
    enemyRole: drill.enemyRole,
    status: row.status,
    revision: Number(row.revision || 1),
    turn: m.turn,
    player: { hp: m.playerHp, maxHp: m.playerMaxHp, stamina: m.playerStamina, maxStamina: m.playerMaxStamina },
    enemy: { hp: m.enemyHp, maxHp: m.enemyMaxHp, intent: m.enemyIntent, telegraph: intentTelegraph(m.enemyIntent) },
    log: m.log.slice(-8),
    actions: moves,
  };
}

export async function cityEncountersBoard(db: Queryable, ch: CharacterRecord) {
  const gen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const activeRow = (await db.query(
    `SELECT * FROM city_encounters WHERE owner_character_id=$1 AND owner_generation=$2 AND status='active' ORDER BY created_at DESC LIMIT 1`,
    [ch.id, gen],
  )).rows[0] || null;
  const completedRows = (await db.query(
    `SELECT DISTINCT scenario_id FROM city_encounters WHERE owner_character_id=$1 AND owner_generation=$2 AND status='won'`,
    [ch.id, gen],
  )).rows;
  const completedIds = completedRows.map((r: DomainValue) => String(r.scenario_id));
  const drills = DISTRICT_DRILLS.map((d) => {
    const blockedBy: DomainValue[] = [];
    if (ch.loc !== d.district) blockedBy.push({ code: 'location', required: d.district });
    if (activeRow) blockedBy.push({ code: 'encounter_active', encounterId: activeRow.id });
    return {
      ...d,
      completed: completedIds.includes(d.id),
      actions: [issuedAction(
        `start:${d.id}`,
        completedIds.includes(d.id) ? 'Replay district drill' : 'Start district drill',
        '/v1/city/encounters/start',
        { drillId: d.id },
        blockedBy,
        'Uses separate drill health and stamina; never modifies core HP, cash, or heat.',
      )],
    };
  });
  return {
    district: ch.loc,
    active: activeRow ? formatEncounterRow(activeRow) : null,
    drills,
    completedIds,
  };
}

export async function startCityEncounter(client: PoolClientLike, ch: CharacterRecord, body: DomainValue) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'Cannot run district drills from lockup.',
      hosp: 'Recover from the hospital before starting a tactical drill.',
    },
  });
  const gen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const rawDrillId = body?.drillId !== undefined ? body.drillId : body?.scenarioId;
  if (rawDrillId !== undefined && rawDrillId !== null && typeof rawDrillId !== 'string') {
    throw new GameError('bad_drill', 'Unknown district drill.');
  }
  const drillId = typeof rawDrillId === 'string' ? rawDrillId.trim() : '';
  const drill = DISTRICT_DRILLS.find((d) => d.id === drillId)
    || (!drillId ? DISTRICT_DRILLS.find((d) => d.district === ch.loc) : null);
  if (!drill) throw new GameError('bad_drill', 'Unknown district drill.');
  if (ch.loc !== drill.district) throw new GameError('location', `Travel to ${drill.district} to run ${drill.title}.`, { district: drill.district });
  const existing = (await client.query(
    `SELECT * FROM city_encounters WHERE owner_character_id=$1 AND owner_generation=$2 AND status='active' FOR UPDATE`,
    [ch.id, gen],
  )).rows[0];
  if (existing) {
    return { ok: true, encounter: formatEncounterRow(existing) };
  }
  const id = crypto.randomUUID();
  const intent = nextDrillIntent(drill.id, 1);
  const model = {
    playerHp: 30,
    playerMaxHp: 30,
    playerStamina: 12,
    playerMaxStamina: 12,
    enemyHp: 28,
    enemyMaxHp: 28,
    enemyIntent: intent,
    turn: 1,
    log: [{ turn: 0, text: `${drill.enemyName} squares up in ${drill.district}. ${intentTelegraph(intent)}.` }],
  };
  await client.query(
    `INSERT INTO city_encounters
       (id, owner_character_id, owner_generation, scenario_id, district, revision, status, model_json, completed_at)
     VALUES ($1,$2,$3,$4,$5,1,'active',$6,NULL)`,
    [id, ch.id, gen, drill.id, drill.district, JSON.stringify(model)],
  );
  const row = (await client.query('SELECT * FROM city_encounters WHERE id=$1', [id])).rows[0];
  return { ok: true, encounter: formatEncounterRow(row) };
}

export async function actCityEncounter(client: PoolClientLike, ch: CharacterRecord, encounterId: DomainValue, body: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot run a street tactical drill from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', 'Recover from the hospital before continuing a street drill.');
  const move = safeStr(body?.move);
  if (!DRILL_MOVES.includes(move as typeof DRILL_MOVES[number])) {
    throw new GameError('bad_move', 'Choose strike, guard, feint, negotiate, or retreat.');
  }
  if (move !== 'retreat') {
    assertStreetActor(ch, {
      msgs: {
        jailed: 'Cannot run a street tactical drill from lockup.',
        hosp: 'Recover from the hospital before continuing a street drill.',
      },
    });
  }
  const gen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const row = (await client.query(
    'SELECT * FROM city_encounters WHERE id=$1 AND owner_character_id=$2 AND owner_generation=$3 FOR UPDATE',
    [safeStr(encounterId), ch.id, gen],
  )).rows[0];
  if (!row || row.status !== 'active') throw new GameError('encounter_closed', 'That tactical drill is no longer active.');
  if (move !== 'retreat' && ch.loc !== row.district) {
    throw new GameError('location', `Return to ${row.district} to finish this tactical drill (or retreat).`, { district: row.district });
  }
  const m = parseEncounterModel(row.model_json);
  let pHp = m.playerHp;
  let pStam = m.playerStamina;
  let eHp = m.enemyHp;
  const turn = m.turn;
  const intent = m.enemyIntent;
  const log = [...m.log];
  let status = 'active';
  let note = '';

  if (move === 'retreat') {
    status = 'retreated';
    note = 'You stepped out of the drill cleanly. Core health and cash are untouched.';
  } else if (move === 'feint') {
    if (pStam < 3) throw new GameError('stamina', 'Feint requires 3 drill stamina — Guard to recover stamina.');
    pStam -= 3;
    const dmg = intent === 'guard_stance' ? 12 : 7;
    const incoming = intent === 'heavy_swing' ? 6 : 3;
    eHp = Math.max(0, eHp - dmg);
    pHp = Math.max(0, pHp - incoming);
    note = intent === 'guard_stance'
      ? `Your feint cracked their guard for ${dmg} drill damage (took ${incoming}).`
      : `Quick feint landed for ${dmg} drill damage (took ${incoming}).`;
  } else if (move === 'guard') {
    pStam = Math.min(m.playerMaxStamina, pStam + 4);
    const counter = intent === 'heavy_swing' ? 9 : 3;
    const incoming = intent === 'heavy_swing' ? 1 : 2;
    eHp = Math.max(0, eHp - counter);
    pHp = Math.max(0, pHp - incoming);
    note = intent === 'heavy_swing'
      ? `Clean parry off the heavy swing — countered for ${counter} drill damage and recovered stamina.`
      : `Held guard (+4 stamina), chipped ${counter} drill damage (took ${incoming}).`;
  } else if (move === 'negotiate') {
    pStam = Math.min(m.playerMaxStamina, pStam + 2);
    if (eHp <= 10) {
      eHp = 0;
      note = 'You talked them down once they were on the back foot — drill settled cleanly.';
    } else {
      const wear = 5;
      const incoming = intent === 'guard_stance' ? 1 : 4;
      eHp = Math.max(0, eHp - wear);
      pHp = Math.max(0, pHp - incoming);
      note = `Measured words wore down their resolve (−${wear} enemy composure, took ${incoming}).`;
    }
  } else {
    pStam = Math.max(0, pStam - 2);
    const dmg = intent === 'feint_jab' || intent === 'press_advantage' ? 10 : intent === 'guard_stance' ? 4 : 8;
    const incoming = intent === 'heavy_swing' ? 8 : intent === 'guard_stance' ? 3 : 4;
    eHp = Math.max(0, eHp - dmg);
    pHp = Math.max(0, pHp - incoming);
    note = intent === 'guard_stance'
      ? `Struck into their guard for ${dmg} drill damage (took ${incoming}).`
      : `Solid strike landed for ${dmg} drill damage (took ${incoming}).`;
  }

  if (status === 'active') {
    if (eHp <= 0) {
      status = 'won';
      note += ' Drill won — district intel record filed.';
    } else if (pHp <= 0) {
      status = 'lost';
      note += ' Drill ended — shake it off and retry anytime (core health unchanged).';
    }
  }

  const nextTurn = turn + 1;
  const nextIntent = nextDrillIntent(String(row.scenario_id), nextTurn);
  log.push({ turn, move, intent, text: note });
  const nextModel = {
    playerHp: pHp,
    playerMaxHp: m.playerMaxHp,
    playerStamina: pStam,
    playerMaxStamina: m.playerMaxStamina,
    enemyHp: eHp,
    enemyMaxHp: m.enemyMaxHp,
    enemyIntent: nextIntent,
    turn: nextTurn,
    log: log.slice(-10),
  };

  await client.query(
    `UPDATE city_encounters
        SET revision=revision+1, status=$2, model_json=$3, completed_at=CASE WHEN $2='active' THEN NULL ELSE now() END
      WHERE id=$1`,
    [row.id, status, JSON.stringify(nextModel)],
  );

  let drillRewards: DomainValue = null;
  if (status === 'won') {
    const firstDailyWin = await takeAccountDailyClaim(
      client,
      String(ch.account_id),
      dayOf(),
      'drill_favor',
      String(row.scenario_id || row.district || 'drill'),
    );
    if (firstDailyWin) {
      const localNpc = await findDistrictResidentNpc(client, ch, row.district);
      await grantDistrictResidentFavor(client, ch, row.district, localNpc);
      const sharpUntil = new Date(Math.max(ch.drill_sharp_until ? new Date(ch.drill_sharp_until).getTime() : 0, Date.now() + 2 * 3600 * 1000));
      ch.drill_sharp_until = sharpUntil;
      await client.query('UPDATE characters SET drill_sharp_until=$2 WHERE id=$1', [ch.id, sharpUntil]);
      let hotLootPity: DomainValue = null;
      try { hotLootPity = await addHotLootPity(client, ch.id, 2); } catch { /* non-blocking */ }
      drillRewards = {
        residentFavor: 1,
        drillSharpUntil: sharpUntil.toISOString(),
        ...(hotLootPity ? { hotLootPity } : {}),
      };
    }
  }

  const updated = (await client.query('SELECT * FROM city_encounters WHERE id=$1', [row.id])).rows[0];
  return { ok: true, encounter: formatEncounterRow(updated), ...(drillRewards ? { rewards: drillRewards } : {}) };
}

async function listDistrictContacts(db: Queryable, ch: CharacterRecord) {
  const favors = await districtFavorsOf(db, String(ch.id), Math.max(1, Math.floor(Number(ch.generation || 1))));
  return DISTRICT_CONTACTS.map((c) => ({
    id: c.id,
    name: c.name,
    role: c.role,
    district: c.district,
    graphRef: c.graphId,
    favor: favors[c.district] || 0,
    inDistrict: ch.loc === c.district,
  }));
}

export async function cityNpcGraphDetail(db: Queryable, accountId: DomainValue, ch: CharacterRecord, npcId: DomainValue, graphRef: DomainValue) {
  const idStr = safeStr(npcId);
  const refStr = safeStr(graphRef);
  const contact = DISTRICT_CONTACTS.find((c) => c.id === idStr);
  let npc: DomainValue = contact ? { id: contact.id, name: contact.name, role: contact.role, district: contact.district } : null;
  if (!npc) {
    const live = (await db.query('SELECT id, name, loc, generation FROM characters WHERE id=$1 AND alive AND is_npc', [idStr])).rows[0];
    if (!live) throw new GameError('no_npc', 'That district contact could not be found.');
    npc = { id: live.id, name: live.name, role: 'District Resident', district: live.loc };
  }
  const nowMs = Date.now();
  const graph = resolveMysteryGraph(refStr, nowMs, { allowHistoricalTimed: true });
  if (!graph) throw new GameError('mystery_graph', 'No such district case file.');
  const entryNode = (graph.nodes || []).find((n: DomainValue) => n.visibility === 'public') || graph.nodes?.[0] || null;
  const graphDistrict = graph.district || entryNode?.district || null;
  const boundToNpc = contact
    ? (graph.id === contact.graphId || (graph.season === 'timed' && graphDistrict === contact.district))
    : ((graph.id === `district-${npc.district}-story` || graph.season === 'timed') && graphDistrict === npc.district);
  if (!boundToNpc) {
    throw new GameError('mystery_graph', 'That case file does not belong to this district contact.');
  }
  const existing = (await db.query(
    `SELECT id, status FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4`,
    [ch.id, accountId, graph.id, graph.version],
  )).rows[0] || null;
  const expiredTimed = graph.season === 'timed' && Boolean(graph.endsAt) && Date.parse(graph.endsAt) <= nowMs;
  if (expiredTimed && !existing) {
    throw new GameError('mystery_graph', 'That timed case window has closed.');
  }
  const projection = existing ? await loadMysteryProjection(db, accountId, ch, graph.id) : null;
  const startBlocked: DomainValue[] = [];
  if (expiredTimed) startBlocked.push({ code: 'expired', endsAt: graph.endsAt });
  if (graphDistrict && ch.loc !== graphDistrict) startBlocked.push({ code: 'location', required: graphDistrict });
  if (entryNode?.minLevel && levelOf(Number(ch.respect || 0)) < entryNode.minLevel) {
    startBlocked.push({ code: 'level', required: entryNode.minLevel });
  }
  return {
    npc,
    graph: { id: graph.id, version: graph.version, title: graph.title, description: graph.description },
    started: Boolean(existing && existing.status !== 'canceled'),
    projection,
    actions: !existing || existing.status === 'canceled'
      ? [issuedAction(`start:${graph.id}`, `Open ${graph.title}`, `/v1/worldgraph/mysteries/${seg(graph.id)}/start`, {}, startBlocked, 'Opens this district case file in your journal.')]
      : (projection?.actions || []),
  };
}

export async function listCityHomes(db: Queryable, ch: CharacterRecord, rawDistrict?: DomainValue) {
  const district = typeof rawDistrict === 'string' && rawDistrict.trim() ? rawDistrict.trim().toLowerCase() : String(ch.loc || 'docks');
  const rows = (await db.query(
    `SELECT sd.name, sd.name_lc, sd.district, sd.account_id, sd.home_authority_token,
            (r.home_key IS NOT NULL) AS activated,
            (SELECT c.name FROM characters c WHERE c.account_id=sd.account_id AND c.alive LIMIT 1) AS owner_name
       FROM street_deeds sd
       LEFT JOIN city_home_rooms r ON r.home_key = sd.name_lc AND r.authority_token = sd.home_authority_token
      WHERE sd.onchain_token_id IS NULL AND (sd.district = $1 OR sd.account_id = $2)
      ORDER BY (sd.account_id = $2) DESC, sd.claimed_at ASC
      LIMIT 40`,
    [district, ch.account_id],
  )).rows;
  const homes = rows.map((r: DomainValue) => ({
    key: r.name_lc,
    name: r.name,
    district: r.district,
    activated: Boolean(r.activated),
    mine: r.account_id === ch.account_id,
    ownerName: r.owner_name || 'Deed Holder',
  }));
  const myHome = homes.find((h: DomainValue) => h.mine) || null;
  return { district, myHome, homes: homes.filter((h: DomainValue) => h.district === district || h.mine), total: homes.length };
}

export async function getHomeInvitations(db: Queryable, ch: CharacterRecord, rawHomeKey?: DomainValue) {
  const wantedKey = typeof rawHomeKey === 'string' && rawHomeKey.trim() ? rawHomeKey.trim().toLowerCase() : null;
  const ownDeed = wantedKey
    ? (await db.query(
        'SELECT name_lc, home_authority_token FROM street_deeds WHERE account_id=$1 AND name_lc=$2 AND onchain_token_id IS NULL LIMIT 1',
        [ch.account_id, wantedKey],
      )).rows[0] || null
    : (await db.query(
        'SELECT name_lc, home_authority_token FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1',
        [ch.account_id],
      )).rows[0] || null;
  const incoming = (await db.query(
    `SELECT i.*, sd.name AS street_name, sd.district,
            (SELECT c.name FROM characters c WHERE c.account_id=i.owner_account_id AND c.alive LIMIT 1) AS host_name
       FROM city_home_invitations i
       JOIN street_deeds sd ON sd.name_lc = i.home_key AND sd.home_authority_token = i.authority_token AND sd.onchain_token_id IS NULL
      WHERE i.guest_account_id=$1
      ORDER BY i.created_at DESC LIMIT 20`,
    [ch.account_id],
  )).rows;
  const outgoing = ownDeed?.home_authority_token
    ? (await db.query(
        `SELECT * FROM city_home_invitations
          WHERE owner_account_id=$1 AND home_key=$2 AND authority_token=$3
          ORDER BY created_at DESC LIMIT 20`,
        [ch.account_id, ownDeed.name_lc, ownDeed.home_authority_token],
      )).rows
    : [];
  return {
    myHomeKey: ownDeed?.name_lc || null,
    incoming: incoming.map((r: DomainValue) => ({
      id: r.id,
      homeKey: r.home_key,
      streetName: r.street_name,
      district: r.district,
      hostName: r.host_name || 'Deed Holder',
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
    })),
    outgoing: outgoing.map((r: DomainValue) => ({
      id: r.id,
      homeKey: r.home_key,
      guestCharacterId: r.guest_character_id,
      guestName: r.guest_name,
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function createHomeInvitation(client: PoolClientLike, ch: CharacterRecord, body: DomainValue) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot issue deed room invitations from lockup.' } });
  const wantedKey = parseOptionalHomeKey(body?.homeKey);
  const deed = wantedKey
    ? (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND name_lc=$2 AND onchain_token_id IS NULL FOR UPDATE',
        [ch.account_id, wantedKey],
      )).rows[0]
    : (await client.query(
        'SELECT * FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL ORDER BY claimed_at LIMIT 1 FOR UPDATE',
        [ch.account_id],
      )).rows[0];
  if (!deed) throw new GameError('no_deed', 'Claim an in-game street deed first.');
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior before inviting guests.');
  const room = (await client.query(
    'SELECT 1 FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior before inviting guests.');
  if ((body?.guestCharacterId != null && typeof body.guestCharacterId !== 'string')
    || (body?.guestName != null && typeof body.guestName !== 'string')) {
    throw new GameError('bad_guest', 'Choose a living street player to invite.');
  }
  const targetId = safeStr(body?.guestCharacterId);
  const targetName = safeStr(body?.guestName);
  if (!targetId && !targetName) throw new GameError('bad_guest', 'Choose a living street player to invite.');
  const guest = targetId
    ? (await client.query('SELECT id, account_id, name FROM characters WHERE id=$1 AND alive AND NOT is_npc', [targetId])).rows[0]
    : (await client.query('SELECT id, account_id, name FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND NOT is_npc LIMIT 1', [targetName])).rows[0];
  if (!guest) throw new GameError('no_target', 'No living player with that name was found.');
  if (guest.account_id === ch.account_id) throw new GameError('self_invite', 'You already own this deed room.');
  const existing = (await client.query(
    `SELECT id, status FROM city_home_invitations
      WHERE home_key=$1 AND authority_token=$2 AND guest_account_id=$3 AND guest_character_id=$4 AND status IN ('pending','accepted')
      LIMIT 1`,
    [deed.name_lc, deed.home_authority_token, guest.account_id, guest.id],
  )).rows[0];
  if (existing) return { ok: true, id: existing.id, status: existing.status, guestName: guest.name };
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO city_home_invitations
       (id, home_key, authority_token, owner_account_id, guest_account_id, guest_character_id, guest_name, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`,
    [id, deed.name_lc, deed.home_authority_token, ch.account_id, guest.account_id, guest.id, guest.name],
  );
  return { ok: true, id, homeKey: deed.name_lc, guestCharacterId: guest.id, guestName: guest.name, status: 'pending' };
}

export async function respondHomeInvitation(client: PoolClientLike, ch: CharacterRecord, invitationId: DomainValue, body: DomainValue) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot respond to deed room invitations from lockup.' } });
  const inv = (await client.query(
    `SELECT i.*, sd.home_authority_token AS current_token
       FROM city_home_invitations i
       LEFT JOIN street_deeds sd ON sd.name_lc = i.home_key AND sd.onchain_token_id IS NULL
      WHERE i.id=$1 FOR UPDATE OF i`,
    [safeStr(invitationId)],
  )).rows[0];
  if (!inv) throw new GameError('no_invitation', 'That home invitation does not exist.');
  if (!inv.current_token || String(inv.current_token) !== String(inv.authority_token)) {
    throw new GameError('invitation_closed', 'That deed room authority changed — the invitation is no longer valid.');
  }
  const isOwner = inv.owner_account_id === ch.account_id;
  const isGuest = inv.guest_account_id === ch.account_id && inv.guest_character_id === ch.id;
  if (!isOwner && !isGuest) throw new GameError('forbidden', 'You cannot modify that home invitation.');
  let nextStatus = inv.status;
  if (isOwner && body?.revoke) {
    nextStatus = 'revoked';
  } else if (isGuest && typeof body?.accept === 'boolean') {
    if (inv.status !== 'pending' && inv.status !== 'accepted') throw new GameError('invitation_closed', 'That invitation is already closed.');
    if (body.accept) {
      const room = (await client.query(
        'SELECT 1 FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2',
        [inv.home_key, inv.authority_token],
      )).rows[0];
      if (!room) throw new GameError('home_not_activated', 'That deed room interior is no longer active.');
    }
    nextStatus = body.accept ? 'accepted' : 'declined';
  } else {
    throw new GameError('bad_action', 'Specify accept: true/false (guest) or revoke: true (owner).');
  }
  await client.query('UPDATE city_home_invitations SET status=$2, updated_at=now() WHERE id=$1', [inv.id, nextStatus]);
  return { ok: true, id: inv.id, status: nextStatus };
}

export async function getHomeRecovery(db: Queryable, ch: CharacterRecord) {
  const archived = (await db.query(
    `SELECT id, template_id, state, owner_scope, created_at
       FROM item_instances
      WHERE owner_scope='account' AND owner_id=$1 AND state='stored'
      ORDER BY created_at DESC LIMIT 30`,
    [ch.account_id],
  )).rows;
  const canceledMysteries = (await db.query(
    `SELECT id, graph_id, status, canceled_at
       FROM mystery_instances
      WHERE authority_account_id=$1 AND status='canceled'
      ORDER BY canceled_at DESC LIMIT 10`,
    [ch.account_id],
  )).rows;
  return {
    items: archived.map((r: DomainValue) => ({
      id: r.id,
      templateId: r.template_id,
      title: (Object.hasOwn(ITEM_TEMPLATES, r.template_id) ? ITEM_TEMPLATES[r.template_id]?.title : null) || r.template_id,
      state: r.state,
      createdAt: new Date(r.created_at).toISOString(),
    })),
    recoverableCases: canceledMysteries.map((m: DomainValue) => ({
      instanceId: m.id,
      graphId: m.graph_id,
      title: resolveMysteryGraph(m.graph_id, Date.now(), { allowHistoricalTimed: true })?.title || m.graph_id,
      canceledAt: m.canceled_at ? new Date(m.canceled_at).toISOString() : null,
    })),
    archivedCount: archived.length,
    message: archived.length
      ? `${archived.length} archived custody record(s) found for your account.`
      : 'No archived room items require custody recovery.',
  };
}

export async function getHomeActivityHistory(db: Queryable, ch: CharacterRecord) {
  const hosted = (await db.query(
    `SELECT id, home_key, puzzle_id, status, close_reason, created_at, closed_at
       FROM city_home_activities
      WHERE host_account_id=$1
      ORDER BY created_at DESC LIMIT 20`,
    [ch.account_id],
  )).rows;
  const solved = (await db.query(
    `SELECT c.activity_id, c.completed_at, a.home_key, a.puzzle_id, sd.name AS street_name, sd.district
       FROM city_home_activity_completions c
       JOIN city_home_activities a ON a.id = c.activity_id
       LEFT JOIN street_deeds sd ON sd.name_lc = a.home_key
      WHERE c.character_id=$1
      ORDER BY c.completed_at DESC LIMIT 20`,
    [ch.id],
  )).rows;
  return {
    hosted: hosted.map((r: DomainValue) => ({
      id: r.id,
      homeKey: r.home_key,
      puzzleId: r.puzzle_id,
      status: r.status,
      closeReason: r.close_reason || null,
      createdAt: new Date(r.created_at).toISOString(),
      closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
    })),
    solved: solved.map((r: DomainValue) => ({
      activityId: r.activity_id,
      homeKey: r.home_key,
      streetName: r.street_name || r.home_key,
      district: r.district || null,
      puzzleId: r.puzzle_id,
      completedAt: new Date(r.completed_at).toISOString(),
    })),
  };
}
