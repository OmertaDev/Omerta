import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// Compact data-driven World Graph: conserved crafting recipes, branching mystery journals,
// Crew operations, Deed Home interior/storage, and City 1.5 PvE drills.
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bumpMastery, characterStatPerks, effectiveStat, gainRespect, notify } from './game.ts';
import { compoundSynergyOf } from './estate.ts';
import {
  DISTRICTS,
  MASTERY,
  assetEnergyCap,
  dayOf,
  districtName,
  energyCapOf,
  hospitalized,
  jailed,
  ladderFx,
  levelOf,
  masteryLvlOf,
  masteryRankOf,
  nerveCapOf,
  safeHoused,
  witproActive,
} from './rules.ts';
import {
  consumeMaterial,
  consumeSteelMaterial,
  grantMaterial,
  inventoryBoard,
  isSteelMaterialTemplate,
  mintItem,
  repairItemDurability,
  retrieveStoredAccountItem,
  storeAccountItem,
} from './items.ts';
import { activeDistrictRacketAura } from './territory.ts';
import { unclaimedCityIntelCountOf } from './syndicate.ts';
import { takeAccountDailyClaim, takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { addHotLootPity, rollActivityHotLoot } from './hotloot.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { isCarInOpenGrandPrix } from './races.ts';

const safeStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export interface MysterySkillCheck {
  readonly skill: 'bruiser' | 'pack_mule' | 'fast_talker';
  readonly alias: 'bruiser' | 'mule' | 'talker';
  readonly label: string;
  readonly effect: string;
}

export const SKILL_GRID_ALTERNATIVES: Record<'bruiser' | 'pack_mule' | 'fast_talker', {
  readonly tracks: readonly string[];
  readonly minLvl: number;
  readonly label: string;
}> = Object.freeze({
  bruiser: Object.freeze({
    tracks: Object.freeze(['muscle', 'fists', 'wetwork']),
    minLvl: 5,
    label: 'Protection, Fisticuffs, or Wet Work L5+',
  }),
  pack_mule: Object.freeze({
    tracks: Object.freeze(['wheels', 'seamanship', 'craft']),
    minLvl: 5,
    label: 'Wheels, Seamanship, or Artisan L5+',
  }),
  fast_talker: Object.freeze({
    tracks: Object.freeze(['commerce', 'espionage', 'hospitality']),
    minLvl: 5,
    label: 'Commerce, Tradecraft, or Nightlife L5+',
  }),
});

export function satisfiesMysterySkill(
  ownedSkills: ReadonlySet<string>,
  masteryXpByTrack: Readonly<Record<string, number>>,
  requiredSkill: 'bruiser' | 'pack_mule' | 'fast_talker',
): { ok: boolean; via: 'talent' | 'trade' | null; matchedTrack?: string; matchedLevel?: number } {
  if (ownedSkills.has(requiredSkill)) return { ok: true, via: 'talent' };
  const alt = SKILL_GRID_ALTERNATIVES[requiredSkill];
  if (alt) {
    for (const tr of alt.tracks) {
      const lvl = masteryLvlOf(Number(masteryXpByTrack[tr] || 0));
      if (lvl >= alt.minLvl) {
        return { ok: true, via: 'trade', matchedTrack: tr, matchedLevel: lvl };
      }
    }
  }
  return { ok: false, via: null };
}

export interface MysteryChoiceOption {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly consequence?: string;
  readonly heatDelta?: number;
  readonly maxHeat?: number;
  readonly requiredSkill?: 'bruiser' | 'pack_mule' | 'fast_talker';
  readonly skillCheck?: MysterySkillCheck;
  readonly excludes?: readonly string[];
  readonly discovers?: readonly string[];
  readonly grantsEvidence?: readonly string[];
}

export interface MysteryNodeDef {
  readonly id: string;
  readonly type: 'mystery_step' | 'evidence' | 'choice';
  readonly visibility: 'public' | 'discovered';
  readonly district?: string;
  readonly venueId?: string;
  readonly minLevel?: number;
  readonly interactionId?: string;
  readonly requiredItem?: string;
  readonly terminal?: boolean;
  readonly title: string;
  readonly description: string;
  readonly dialogue?: string | readonly { readonly speaker?: string; readonly text: string }[];
  readonly prompt?: string;
  readonly privateEvidence?: readonly string[];
  readonly skillCheck?: MysterySkillCheck;
  readonly requires: readonly string[];
  readonly requiresAny?: readonly (readonly string[])[];
  readonly excludes?: readonly string[];
  readonly discovers: readonly string[];
  readonly grantsEvidence?: readonly string[];
  readonly options?: readonly MysteryChoiceOption[];
}

export interface MysteryGraphDef {
  readonly id: string;
  readonly version: number;
  readonly season: string;
  readonly district?: string;
  readonly timedSlot?: number;
  readonly startsAt?: string;
  readonly endsAt?: string;
  readonly title: string;
  readonly description: string;
  readonly nodes: readonly MysteryNodeDef[];
}

export interface WorldGraphKeepsakeBonuses {
  readonly hasBelladonnaArtifact: boolean;
  readonly hasNeighborhoodNotebook: boolean;
  readonly respectMult: number;
  readonly travelFareMult: number;
  readonly hustleMult: number;
  readonly extraHotLootPity: number;
}

interface RecipeIO {
  readonly templateId: string;
  readonly title: string;
  readonly quantity: number;
  readonly initialDurability?: number;
}

interface RecipeDef {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly kind: 'salvage' | 'craft';
  readonly district: string;
  readonly cashCost: number;
  readonly inputs: readonly RecipeIO[];
  readonly outputs: readonly RecipeIO[];
}

function parseOptionalHomeKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new GameError('no_deed', 'Invalid deed home key.');
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

export const ITEM_TEMPLATES: DomainValue = Object.freeze({
  'material:salvaged_steel': {
    title: 'Salvaged Steel',
    description: 'Recovered chassis steel from stripped iron. Interchangeable with Scrap Steel on any workbench.',
    sources: ['Foundry Car Salvage', 'Material Black Market'],
    uses: ['Refine Hardened Steel', 'Precision Lock Tool', 'Hot Gear Tempering', 'Tuner Rig'],
  },
  'material:hardened_steel': {
    title: 'Hardened Steel',
    description: 'Heat-treated steel stock from the Foundry furnace or salvaged Epic Hot Loot.',
    sources: ['Foundry Refining', 'Epic Hot Loot Salvage', 'Casino Front Workshop', 'Material Black Market'],
    uses: ['Reinforced Lock Tool', 'Signal Jammer', 'Rare/Epic/Immortal Hot Gear Tempering'],
  },
  'mat:scrap_steel': {
    title: 'Scrap Steel',
    description: 'Salvaged structural steel plates from waterfront yards, stripped cars, and weapon/vehicle Hot Loot. Interchangeable with Salvaged Steel.',
    sources: ['Garage Car Salvage', 'District Drills', 'Front Workshop', 'Weapon/Vehicle Hot Loot Salvage'],
    uses: ['Refine Hardened Steel', 'Lock Tools', 'Chassis Armor Kit', 'Tuner Rig', 'Salvage Gear', 'Hot Gear Tempering'],
  },
  'mat:wire': {
    title: 'Copper Wire',
    description: 'Insulated copper wiring stripped from switchboards, cargo rigs, Port runs, Cartel routs, and tech/watch Hot Loot.',
    sources: ['Garage Car Salvage', 'District Drills', 'Port Runs (L15+)', 'Cartel Routs', 'Front Workshop', 'Tech/Watch Hot Loot Salvage'],
    uses: ['Wire Bypass Rig', 'Lock Tools', 'Quiet Pier Manifest', 'Signal Jammer', 'Cornerman Kit', 'Tool Repairs', 'Hot Gear Tempering'],
  },
  'mat:salvage_parts': {
    title: 'Salvage Parts',
    description: 'Machined gears, linkages, and fittings recovered from industrial scrap, Port runs, Cartel raids, and Hot Loot.',
    sources: ['Garage Car Salvage', 'District Drills', 'Timed Cases', 'Port Runs', 'Cartel Raids', 'Front Workshop', 'Hot Loot Salvage'],
    uses: ['Chassis Armor Kit', 'Quiet Pier Manifest', 'Tuner Rig', 'Cornerman Kit', 'Kitchen Catalyst', 'Tool Repairs', 'Hot Gear Tempering'],
  },
  'item:precision_lock_tool': {
    title: 'Precision Lock Tool',
    description: 'Balanced tension wrench and feeler picks for sealed lockboxes, high-tier crimes, and Heists.',
    characterAssignable: true,
    sources: ['Foundry Workbench', 'Front Workshop'],
    uses: ['High-Tier Crimes (-20 dur)', 'Crew Heists (-25 dur)', 'Belladonna Mystery'],
  },
  'item:quiet_pier_manifest': {
    title: 'Quiet Pier Manifest',
    description: 'Forged dockmaster clearance sheet that cuts Port smuggling interdiction by 15%.',
    characterAssignable: true,
    sources: ['Docks Workbench', 'Hotel / Front Workshop', 'Quiet Pier Crew Op'],
    uses: ['The Port Runs (-15% interdiction, -20 dur)'],
  },
  'item:chassis_armor_kit': {
    title: 'Chassis Armor Kit',
    description: 'Reinforced steel plating kit to restore a damaged garage car to 0% damage.',
    characterAssignable: false,
    sources: ['Foundry Workbench'],
    uses: ['Garage Armor Repair (instant 0% dmg)'],
  },
  'item:signal_jammer': {
    title: 'Signal Jammer',
    description: 'Wired interference rig that adds +18 Convoy ambush defense and halves Business Bureau raid odds.',
    characterAssignable: true,
    sources: ['Foundry Workbench', 'Casino Front Workshop'],
    uses: ['Convoy Ambush Defense (+18 def, -25 dur)', 'Business Raid Suppression (0.5x raid roll, -25 dur)'],
  },
  'item:tuner_rig': {
    title: 'Street Tuner Rig',
    description: 'Precision timing gauge and manifolds for +8 Street Race power and guaranteed half-price Garage repairs.',
    characterAssignable: true,
    sources: ['Foundry Workbench'],
    uses: ['Street Races (+8 power, -20 dur)', 'Garage Repairs (100% fix / -50% cash, -20 dur)'],
  },
  'item:cornerman_kit': {
    title: "Cornerman's Kit",
    description: 'Taped wraps, salts, and stopwatch boosting Boxing training (+20%), bouts (+6 score), and Stable training (+15%).',
    characterAssignable: true,
    sources: ['Docks Workbench'],
    uses: ['Boxing Training & Bouts (-20 dur)', 'Stable Racer Training (-20 dur)'],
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

export const SMELT_SWISS_STEEL_DAILY_CAP = 2;

export const RECIPES: readonly RecipeDef[] = Object.freeze([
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
    id: 'recipe:refine_hardened_steel',
    title: 'Refine Hardened Steel',
    description: 'Heat-treat salvaged steel stock in the Foundry furnace into hardened steel.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 250,
    inputs: [{ templateId: 'material:salvaged_steel', title: 'Salvaged Steel', quantity: 2 }],
    outputs: [{ templateId: 'material:hardened_steel', title: 'Hardened Steel', quantity: 1 }],
  },
  {
    id: 'recipe:smelt_swiss_steel',
    title: 'Smelt Cut Swiss Steel',
    description: 'Smelt 3 hardened steel ingots and $50,000 in the Foundry crucible into 1 Cut Swiss Steel for Apex Workshop combat mods & bespoke builds (max 2/day).',
    kind: 'craft',
    district: 'foundry',
    cashCost: 50_000,
    inputs: [{ templateId: 'material:hardened_steel', title: 'Hardened Steel', quantity: 3 }],
    outputs: [{ templateId: 'character:shipment', title: 'Cut Swiss Steel', quantity: 1 }],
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
    id: 'recipe:reinforced_precision_lock_tool',
    title: 'Forge Reinforced Precision Lock Tool',
    description: 'Mill hardened steel and copper wire into a reinforced precision lock tool (125 durability vs 100 standard).',
    kind: 'craft',
    district: 'foundry',
    cashCost: 450,
    inputs: [
      { templateId: 'material:hardened_steel', title: 'Hardened Steel', quantity: 1 },
      { templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:precision_lock_tool', title: 'Precision Lock Tool', quantity: 1, initialDurability: 125 }],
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
  {
    id: 'recipe:signal_jammer',
    title: 'Build Signal Jammer',
    description: 'Wire hardened steel shielding and copper coils into a portable interference rig for Convoys and Business fronts.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 600,
    inputs: [
      { templateId: 'mat:wire', title: 'Copper Wire', quantity: 2 },
      { templateId: 'material:hardened_steel', title: 'Hardened Steel', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:signal_jammer', title: 'Signal Jammer', quantity: 1 }],
  },
  {
    id: 'recipe:tuner_rig',
    title: 'Assemble Street Tuner Rig',
    description: 'Machine scrap steel manifolds and salvage fittings into a reusable Street Race & Garage tuning rig.',
    kind: 'craft',
    district: 'foundry',
    cashCost: 550,
    inputs: [
      { templateId: 'mat:scrap_steel', title: 'Scrap Steel', quantity: 2 },
      { templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 2 },
    ],
    outputs: [{ templateId: 'item:tuner_rig', title: 'Street Tuner Rig', quantity: 1 }],
  },
  {
    id: 'recipe:cornerman_kit',
    title: "Pack Cornerman's Kit",
    description: 'Assemble salvage fittings and timer wire into a reusable Boxing & Stable training kit.',
    kind: 'craft',
    district: 'docks',
    cashCost: 500,
    inputs: [
      { templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 2 },
      { templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 },
    ],
    outputs: [{ templateId: 'item:cornerman_kit', title: "Cornerman's Kit", quantity: 1 }],
  },
]);

interface DistrictStoryConfig {
  readonly district: string;
  readonly venueId: string;
  readonly speaker: string;
  readonly title: string;
  readonly leadTitle: string;
  readonly closeTitle: string;
  readonly leadDialogue: string;
  readonly clueTitle: string;
  readonly clueText: string;
  readonly skillCheck: MysterySkillCheck;
  readonly skillOptionTitle: string;
  readonly skillOptionDesc: string;
}

function districtStoryGraph(cfg: DistrictStoryConfig): MysteryGraphDef {
  const { district, venueId, speaker, title, leadTitle, closeTitle, leadDialogue, clueTitle, clueText, skillCheck } = cfg;
  const leadId = `mystery:district-${district}-lead`;
  const choiceId = `choice:district-${district}-approach`;
  const evidenceId = `evidence:district-${district}-clue`;
  const closeId = `mystery:district-${district}-close`;
  return {
    id: `district-${district}-story`,
    version: 1,
    season: 'core',
    district,
    title,
    description: `Investigate the ${district} district case file, choose your approach, corroborate the local evidence, and preserve a keepsake.`,
    nodes: [
      {
        id: leadId,
        type: 'mystery_step',
        visibility: 'public',
        district,
        venueId,
        minLevel: 10,
        interactionId: `district_${district}_lead`,
        title: leadTitle,
        description: `Open the ${district} street inquiry with ${speaker} and gather first-hand witness notes.`,
        dialogue: [{ speaker, text: leadDialogue }],
        prompt: `Speak with ${speaker} at ${venueId} to open the ${district} case file.`,
        requires: [],
        discovers: [choiceId],
      },
      {
        id: choiceId,
        type: 'choice',
        visibility: 'discovered',
        district,
        venueId,
        minLevel: 10,
        interactionId: `district_${district}_approach`,
        title: `Choose Your ${district.charAt(0).toUpperCase() + district.slice(1)} Angle`,
        description: `Decide whether to work the ${district} lead quietly, press it loudly (+6 heat), or use your ${skillCheck.label} skill.`,
        dialogue: [{ speaker, text: 'Quiet takes steady nerves; loud gets answers fast and brings heat with it.' }],
        prompt: 'Commit one approach. Your choice is permanent for this case file.',
        skillCheck,
        requires: [leadId],
        discovers: [evidenceId, closeId],
        options: [
          {
            id: 'quiet',
            title: 'Work the quiet ledger',
            description: 'Trace the local paperwork without drawing street eyes.',
            consequence: 'Requires street heat below 80. Adds 0 heat and uncovers the district evidence.',
            maxHeat: 79,
            grantsEvidence: [evidenceId],
            discovers: [evidenceId, closeId],
          },
          {
            id: 'loud',
            title: 'Lean on the room loudly',
            description: 'Force the witness to hand over the full sheet on the spot.',
            consequence: 'Permanent consequence: adds +6 street heat immediately, closing future high-heat quiet angles.',
            heatDelta: 6,
            grantsEvidence: [evidenceId],
            discovers: [evidenceId, closeId],
          },
          {
            id: skillCheck.alias,
            title: cfg.skillOptionTitle,
            description: cfg.skillOptionDesc,
            consequence: `Skill challenge (${skillCheck.label}): ${skillCheck.effect}`,
            requiredSkill: skillCheck.skill,
            skillCheck,
            grantsEvidence: [evidenceId],
            discovers: [evidenceId, closeId],
          },
        ],
      },
      {
        id: evidenceId,
        type: 'evidence',
        visibility: 'discovered',
        district,
        venueId,
        title: clueTitle,
        description: clueText,
        dialogue: [{ speaker, text: clueText }],
        privateEvidence: [clueText],
        requires: [choiceId],
        discovers: [],
      },
      {
        id: closeId,
        type: 'mystery_step',
        visibility: 'discovered',
        district,
        venueId,
        minLevel: 10,
        interactionId: `district_${district}_close`,
        terminal: true,
        title: closeTitle,
        description: `Corroborate the ${district} evidence with ${speaker} and seal the district case record.`,
        dialogue: [{ speaker, text: 'That settles the ink on the margin. Take the keepsake — you earned the district record.' }],
        prompt: `Seal the ${district} inquiry and preserve your district keepsake.`,
        requires: [leadId, choiceId],
        discovers: [],
      },
    ],
  };
}

export const MYSTERY_GRAPHS: Readonly<Record<string, MysteryGraphDef>> = Object.freeze({
  'belladonna-demo': {
    id: 'belladonna-demo',
    version: 1,
    season: 'core',
    district: 'foundry',
    title: 'Trace the Belladonna Stamp',
    description: 'Follow the Belladonna maker mark in the Foundry and seal the lockbox record.',
    nodes: [
      {
        id: 'mystery:belladonna-trace',
        type: 'mystery_step',
        visibility: 'public',
        district: 'foundry',
        venueId: 'workshop',
        interactionId: 'inspect_belladonna_stamp',
        title: 'Trace the Belladonna Stamp',
        description: 'Inspect the stamped casing on the Foundry workbench to uncover the lock specification.',
        dialogue: [{ speaker: 'Marco Ferri', text: 'Look under the oil sheen — a Belladonna four-pin mark. Regular picks will shear the brass.' }],
        prompt: 'Inspect the stamped casing on the Foundry workbench.',
        privateEvidence: ['The maker die matches Belladonna bench #4; only a carried Precision Lock Tool aligns its brass pins.'],
        requires: [],
        discovers: ['mystery:belladonna-lock'],
      },
      {
        id: 'mystery:belladonna-lock',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        venueId: 'workshop',
        interactionId: 'set_precision_tumblers',
        requiredItem: 'item:precision_lock_tool',
        title: 'Set the Precision Tumblers',
        description: 'Use a carried Precision Lock Tool to align the lockbox tumblers.',
        dialogue: [{ speaker: 'Marco Ferri', text: 'Keep the tension bar light — once the fourth pin sets, the ledger plate slides free.' }],
        prompt: 'Carry a Precision Lock Tool on your character and align the tumblers.',
        privateEvidence: ['Inside the casing rests an intact Belladonna archival seal stamped for the Foundry bench.'],
        requires: ['mystery:belladonna-trace'],
        discovers: ['mystery:belladonna-file-closed'],
      },
      {
        id: 'mystery:belladonna-file-closed',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        venueId: 'workshop',
        interactionId: 'seal_belladonna_file',
        terminal: true,
        title: 'Seal the Belladonna File',
        description: 'Record the maker mark and close the Belladonna inquiry.',
        dialogue: [{ speaker: 'Marco Ferri', text: 'File closed. Keep the Belladonna keepsake — every bench in the city respects that mark.' }],
        prompt: 'Seal the Belladonna record to claim the Belladonna Keepsake.',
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
        venueId: 'registry',
        minLevel: 15,
        interactionId: 'property_briefing',
        title: 'A House With a Past',
        description: 'Meet registry clerk Irene Bell at the Docks to open the title inquiry.',
        dialogue: [{ speaker: 'Irene Bell', text: 'Three deeds claim the same corner wall. Start at the Docks ledger before you cross into Neon Mile.' }],
        prompt: 'Speak with Irene Bell at the Docks registry.',
        requires: [],
        discovers: ['mystery:property-ledger'],
      },
      {
        id: 'mystery:property-ledger',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'docks',
        venueId: 'registry',
        minLevel: 15,
        interactionId: 'property_inspect_ledger',
        title: 'Inspect the Docks Registry Ledger',
        description: 'Compare the original harbor folio against the altered street number.',
        dialogue: [{ speaker: 'Irene Bell', text: 'Two transfers were signed in Neon Mile, and the boundary survey was milled in the Foundry.' }],
        prompt: 'Review the folio entries at the Docks registry.',
        requires: ['mystery:property-briefing'],
        discovers: ['choice:property-approach'],
      },
      {
        id: 'choice:property-approach',
        type: 'choice',
        visibility: 'discovered',
        district: 'docks',
        venueId: 'registry',
        minLevel: 15,
        interactionId: 'property_choose_approach',
        title: 'Choose Your Neon Mile Lead',
        description: 'Decide whether to interview the tenant witness or audit the back-office rent ledger in Neon Mile.',
        dialogue: [{ speaker: 'Irene Bell', text: 'Once you pick your angle in Neon Mile, the other door closes.' }],
        prompt: 'Choose how to verify occupancy in Neon Mile.',
        requires: ['mystery:property-ledger'],
        discovers: ['mystery:property-witness', 'mystery:property-records'],
        options: [
          {
            id: 'witness',
            title: 'Interview the Neon Mile witness',
            description: 'Speak directly with the fixer and former tenant in Neon Mile.',
            consequence: 'Opens the witness lead in Neon Mile and closes the back-office audit branch.',
            excludes: ['mystery:property-records'],
            discovers: ['mystery:property-witness'],
          },
          {
            id: 'records',
            title: 'Audit the Neon Mile back-office records',
            description: 'Pull the rent receipts and clerk transfers stored behind Neon Mile.',
            consequence: 'Opens the records audit in Neon Mile and closes the witness interview branch.',
            excludes: ['mystery:property-witness'],
            discovers: ['mystery:property-records'],
          },
        ],
      },
      {
        id: 'mystery:property-witness',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'fixer',
        interactionId: 'property_interview_witness',
        title: 'Question the Neon Mile Witness',
        description: 'Hear the former tenant describe who paid the rent and moved the fence line.',
        dialogue: [{ speaker: 'Nico Bellini', text: 'The tenant paid every month on the north door — the south stair belonged to the alley easement.' }],
        prompt: 'Visit Neon Mile to interview the occupancy witness.',
        requires: ['choice:property-approach'],
        excludes: ['mystery:property-records'],
        grantsEvidence: ['evidence:property-occupancy'],
        discovers: ['evidence:property-occupancy', 'mystery:property-address'],
      },
      {
        id: 'mystery:property-records',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'fixer',
        interactionId: 'property_check_records',
        title: 'Cross-Check Neon Mile Rent Records',
        description: 'Match the signed rent stubs against the Neon Mile street directory.',
        dialogue: [{ speaker: 'Nico Bellini', text: 'Every stub lists the north frontage; the south stair was never part of the lease.' }],
        prompt: 'Visit Neon Mile to cross-check the rent receipts.',
        requires: ['choice:property-approach'],
        excludes: ['mystery:property-witness'],
        grantsEvidence: ['evidence:property-occupancy'],
        discovers: ['evidence:property-occupancy', 'mystery:property-address'],
      },
      {
        id: 'evidence:property-occupancy',
        type: 'evidence',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'fixer',
        title: 'Neon Mile Occupancy Record',
        description: 'Verified occupancy places the household strictly on the north frontage, separate from the alley easement.',
        privateEvidence: ['Verified Neon Mile occupancy places the parcel boundary at the north frontage wall.'],
        requires: ['choice:property-approach'],
        requiresAny: [['mystery:property-witness', 'mystery:property-records']],
        discovers: [],
      },
      {
        id: 'mystery:property-address',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'fixer',
        interactionId: 'property_confirm_address',
        title: 'Reconcile the Neon Mile Address',
        description: 'Record the confirmed street number and forward the parcel coordinates to the Foundry.',
        dialogue: [{ speaker: 'Nico Bellini', text: 'Take the parcel number to the Foundry workshop — they cast the iron survey pins.' }],
        prompt: 'Confirm the reconciled address in Neon Mile before heading to the Foundry.',
        requires: ['choice:property-approach'],
        requiresAny: [['mystery:property-witness', 'mystery:property-records']],
        discovers: ['mystery:property-survey'],
      },
      {
        id: 'mystery:property-survey',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        venueId: 'workshop',
        interactionId: 'property_inspect_survey',
        title: 'Inspect the Foundry Survey Plate',
        description: 'Check the stamped iron survey plate kept at the Foundry workshop.',
        dialogue: [{ speaker: 'Marco Ferri', text: 'Our survey die never lies — the iron pin sits three feet inside the shared brick wall.' }],
        prompt: 'Travel to the Foundry workshop to inspect the survey plate.',
        requires: ['mystery:property-address'],
        grantsEvidence: ['evidence:property-boundary'],
        discovers: ['evidence:property-boundary', 'mystery:property-boundary'],
      },
      {
        id: 'evidence:property-boundary',
        type: 'evidence',
        visibility: 'discovered',
        district: 'foundry',
        venueId: 'workshop',
        title: 'Foundry Iron Survey Plate',
        description: 'Stamped survey measurements prove the original lot line stops cleanly at the alley easement.',
        privateEvidence: ['Foundry iron survey plate #19 confirms the recorded parcel stops at the public alley easement.'],
        requires: ['mystery:property-survey'],
        discovers: [],
      },
      {
        id: 'mystery:property-boundary',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'foundry',
        venueId: 'workshop',
        interactionId: 'property_mark_boundary',
        title: 'Certify the Foundry Boundary Sketch',
        description: 'Stamp the reconciled boundary rubbing for the Docks title registry.',
        dialogue: [{ speaker: 'Marco Ferri', text: 'Bring this rubbing back to Irene Bell at the Docks and the title file is airtight.' }],
        prompt: 'Certify the boundary rubbing at the Foundry workshop.',
        requires: ['mystery:property-survey'],
        discovers: ['mystery:property-verify-title'],
      },
      {
        id: 'mystery:property-verify-title',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'docks',
        venueId: 'registry',
        interactionId: 'property_verify_title',
        terminal: true,
        title: 'Verify the Title File',
        description: 'Confirm the reconciled Docks, Neon Mile, and Foundry boundary record at the Docks registry.',
        dialogue: [{ speaker: 'Irene Bell', text: 'Three districts, one clean chain of title. Your record is stamped.' }],
        prompt: 'Return to the Docks registry to seal the verified property title file.',
        requires: ['mystery:property-boundary'],
        discovers: [],
      },
    ],
  },
  'neighborhood-initiation': {
    id: 'neighborhood-initiation',
    version: 1,
    season: 'core',
    district: 'neon',
    title: 'A Name Worth Remembering',
    description: 'Meet Nico Bellini in Neon Mile, choose how to inspect Ada Ferri’s workshop delivery, and give Elena Serra a verified account.',
    nodes: [
      {
        id: 'mystery:neighborhood-fixer',
        type: 'mystery_step',
        visibility: 'public',
        district: 'neon',
        venueId: 'fixer',
        interactionId: 'meet_neighborhood_fixer',
        title: 'A Name Worth Remembering',
        description: 'Speak with Nico Bellini in Neon Mile to accept his neighborhood introduction.',
        dialogue: [{ speaker: 'Nico Bellini', text: 'Before I trust a newcomer with an address, I want to know how they read a street. Ada at the workshop has a delivery that never arrived.' }],
        prompt: 'Meet Nico Bellini in Neon Mile to open your introduction.',
        requires: [],
        discovers: ['choice:neighborhood-approach'],
      },
      {
        id: 'choice:neighborhood-approach',
        type: 'choice',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'fixer',
        interactionId: 'choose_neighborhood_approach',
        title: 'Choose Your First Approach',
        description: 'Tell Nico whether you will listen to what the workshop leaves unsaid, or ask Ada directly what went wrong.',
        dialogue: [{ speaker: 'Nico Bellini', text: 'You can listen to what a room leaves unsaid, or ask someone directly what they need. Both get an answer — pick yours.' }],
        prompt: 'Commit your workshop approach. It cannot be changed within this introduction.',
        requires: ['mystery:neighborhood-fixer'],
        discovers: ['mystery:neighborhood-listen', 'mystery:neighborhood-ask'],
        options: [
          {
            id: 'listen',
            title: 'Listen before you act',
            description: 'Observe Ada Ferri’s workshop quietly and inspect the stopped clock and receipt.',
            consequence: 'Opens the observation lead and permanently closes the direct-questioning branch.',
            excludes: ['mystery:neighborhood-ask', 'evidence:neighborhood-route'],
            discovers: ['mystery:neighborhood-listen'],
          },
          {
            id: 'ask',
            title: 'Ask who needs help',
            description: 'Ask Ada Ferri directly about the missing parcel and check her delivery book.',
            consequence: 'Opens the direct-questioning lead and permanently closes the observation branch.',
            excludes: ['mystery:neighborhood-listen', 'evidence:neighborhood-timing'],
            discovers: ['mystery:neighborhood-ask'],
          },
        ],
      },
      {
        id: 'mystery:neighborhood-listen',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'workshop',
        interactionId: 'inspect_neighborhood_watch',
        title: 'Listen at the Workshop',
        description: "Inspect Ada Ferri's stopped workshop clock and delivery receipt.",
        dialogue: [{ speaker: 'Ada Ferri', text: 'Hear that clock? It stops whenever the ferry horn blows. Everyone swears the delivery was late, but they all read the same broken clock.' }],
        prompt: "Inspect Ada's stopped clock and pinned receipt at the workshop.",
        requires: ['choice:neighborhood-approach'],
        excludes: ['mystery:neighborhood-ask'],
        grantsEvidence: ['evidence:neighborhood-timing'],
        discovers: ['evidence:neighborhood-timing', 'mystery:neighborhood-newsroom'],
      },
      {
        id: 'mystery:neighborhood-ask',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'workshop',
        interactionId: 'inspect_neighborhood_delivery',
        title: 'Ask at the Workshop',
        description: "Inspect the crossed-out address in Ada Ferri's delivery book.",
        dialogue: [{ speaker: 'Ada Ferri', text: 'Finally, someone asks. The courier took the parcel to the old workshop entrance; we moved it last winter.' }],
        prompt: "Inspect Ada's delivery book at the workshop.",
        requires: ['choice:neighborhood-approach'],
        excludes: ['mystery:neighborhood-listen'],
        grantsEvidence: ['evidence:neighborhood-route'],
        discovers: ['evidence:neighborhood-route', 'mystery:neighborhood-newsroom'],
      },
      {
        id: 'evidence:neighborhood-timing',
        type: 'evidence',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'workshop',
        title: 'The Stopped Workshop Clock',
        description: "The receipt predates the ferry horn; the clock's stuck hand made an on-time delivery look late.",
        privateEvidence: ["The receipt predates the ferry horn; the clock's stuck hand made an on-time delivery look late."],
        requires: ['mystery:neighborhood-listen'],
        discovers: [],
      },
      {
        id: 'evidence:neighborhood-route',
        type: 'evidence',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'workshop',
        title: 'The Old Workshop Entrance',
        description: "Ada's delivery book still sends couriers to the old entrance. The parcel went to the wrong door.",
        privateEvidence: ["Ada's delivery book still sends couriers to the old entrance. The parcel went to the wrong door."],
        requires: ['mystery:neighborhood-ask'],
        discovers: [],
      },
      {
        id: 'mystery:neighborhood-newsroom',
        type: 'mystery_step',
        visibility: 'discovered',
        district: 'neon',
        venueId: 'newsroom',
        interactionId: 'publish_neighborhood_note',
        terminal: true,
        title: 'Set the Record Straight',
        description: "Put Ada's account beside your evidence at Elena Serra's newsroom.",
        dialogue: [{ speaker: 'Elena Serra', text: 'Nico sent word that a newcomer was doing the legwork. Put Ada’s account beside your evidence and we can print a fair correction.' }],
        prompt: "Bring your verified workshop evidence to Elena Serra's newsroom.",
        requires: ['mystery:neighborhood-fixer', 'choice:neighborhood-approach'],
        requiresAny: [
          ['mystery:neighborhood-listen', 'mystery:neighborhood-ask'],
          ['evidence:neighborhood-timing', 'evidence:neighborhood-route'],
        ],
        discovers: [],
      },
    ],
  },
  'district-docks-story': districtStoryGraph({
    district: 'docks',
    venueId: 'pier_office',
    speaker: 'Irene Bell',
    title: 'Tidewater Ledger',
    leadTitle: 'Canvas the Pier Sheds',
    closeTitle: 'Seal the Harbor Ledger',
    leadDialogue: 'Two manifests went out on Pier Nine under the same cargo stamp. Someone swapped the ballast weights before dawn.',
    clueTitle: 'Double-Stamped Berth Tally',
    clueText: 'Berth Four tally sheets show an unlogged midnight crane lift matching the missing customs wax.',
    skillCheck: { skill: 'pack_mule', alias: 'mule', label: 'Pack Mule', effect: 'Haul the sealed ballast crates aside to reveal the hidden berth stamp with zero heat.' },
    skillOptionTitle: 'Shift the ballast crates (Pack Mule)',
    skillOptionDesc: 'Use your Pack Mule hauling knack to clear the pier bulkhead and copy the concealed crate stamp.',
  }),
  'district-neon-story': districtStoryGraph({
    district: 'neon',
    venueId: 'marquee_lounge',
    speaker: 'Nico Bellini',
    title: 'After-Hours Marquee',
    leadTitle: 'Check the Backstage Coatroom',
    closeTitle: 'Archive the Marquee Token',
    leadDialogue: 'A brass checkroom token changed hands twice during the midnight set. The house book wants to know who swapped the coat.',
    clueTitle: 'Backstage Coatroom Stub',
    clueText: 'Ticket #74 was reissued after the headliner finished, proving the courier left through the alley fire door.',
    skillCheck: { skill: 'fast_talker', alias: 'talker', label: 'Fast Talker', effect: 'Talk the stage manager into opening the checkroom book quietly with zero heat.' },
    skillOptionTitle: 'Talk past the stage manager (Fast Talker)',
    skillOptionDesc: 'Use your Fast Talker charm to inspect the backstage checkroom log without alerting the house.',
  }),
  'district-foundry-story': districtStoryGraph({
    district: 'foundry',
    venueId: 'mill_three',
    speaker: 'Marco Ferri',
    title: 'Cold Pour at Mill Three',
    leadTitle: 'Inspect the Slag Pit Moulds',
    closeTitle: 'Recover the Assay Stamp',
    leadDialogue: 'Someone ran an off-shift pour in Mill Three and filed the assay stamp off six ingots.',
    clueTitle: 'Slag Pit Pour Sample',
    clueText: 'Fresh cooling slag beside mould #3 carries the recessed impression of the missing Foundry assay die.',
    skillCheck: { skill: 'pack_mule', alias: 'mule', label: 'Pack Mule', effect: 'Hoist the cooled iron mould frame cleanly to recover the untouched assay print.' },
    skillOptionTitle: 'Lift the slag mould frame (Pack Mule)',
    skillOptionDesc: 'Use your Pack Mule strength to pull the slag plate clear without waking the shift guards.',
  }),
  'district-brick-story': districtStoryGraph({
    district: 'brick',
    venueId: 'courtyard_hall',
    speaker: 'Sal Romano',
    title: 'The Fourth-Floor Latch',
    leadTitle: 'Question the Courtyard Super',
    closeTitle: 'Preserve the Tenement Key',
    leadDialogue: 'The fourth-floor skylight was unlatched from inside ten minutes before the rent collector vanished.',
    clueTitle: 'Courtyard Key-Board Rubbing',
    clueText: 'Fresh brass filings on the fourth-floor skeleton hook prove a duplicate key was cut in the basement.',
    skillCheck: { skill: 'bruiser', alias: 'bruiser', label: 'Bruiser', effect: 'Stare down the stairwell lookout and force the basement hatch open with zero added heat.' },
    skillOptionTitle: 'Back down the stairwell lookout (Bruiser)',
    skillOptionDesc: 'Use your Bruiser presence to clear the landing without turning the tenement into a brawl.',
  }),
  'district-canal-story': districtStoryGraph({
    district: 'canal',
    venueId: 'lockhouse_seven',
    speaker: 'Clara Voss',
    title: 'Low Water at Lock Seven',
    leadTitle: 'Read the Night Sluice Log',
    closeTitle: 'Claim the Lockhouse Seal',
    leadDialogue: 'Lock Seven drained two feet out of schedule last night so a flat-bottom barge could slip under the bridge.',
    clueTitle: 'Night Sluice Gate Log',
    clueText: 'A penciled override at 02:10 matches the wax seal stamped on the smuggler barge rope.',
    skillCheck: { skill: 'bruiser', alias: 'bruiser', label: 'Bruiser', effect: 'Crack the rusted winch housing cleanly to inspect the gate teeth with zero added heat.' },
    skillOptionTitle: 'Force the jammed winch housing (Bruiser)',
    skillOptionDesc: 'Use your Bruiser leverage to pop the sluice gate cover and verify the midnight turn.',
  }),
  'district-cathedral-story': districtStoryGraph({
    district: 'cathedral',
    venueId: 'vestry_cloister',
    speaker: 'Father Anselm',
    title: 'Bells Before Matins',
    leadTitle: 'Examine the Vestry Register',
    closeTitle: 'Secure the Vestry Medallion',
    leadDialogue: 'The north bell tolled three minutes early before dawn — a signal to someone waiting outside the stone wall.',
    clueTitle: 'Vestry Bell-Rope Tally',
    clueText: 'Chalk dust on the third bell rope ties the early toll directly to an unsigned donation slip in the vestry.',
    skillCheck: { skill: 'fast_talker', alias: 'talker', label: 'Fast Talker', effect: 'Reassure the sacristan into sharing the unsigned vestry ledger with zero heat.' },
    skillOptionTitle: 'Reassure the vestry sacristan (Fast Talker)',
    skillOptionDesc: 'Use your Fast Talker composure to read the private donation register without scandal.',
  }),
});

const TIMED_CASE_WINDOW_MS = 6 * 3600 * 1000;
const MAX_TIMED_SLOT = Math.floor(8_640_000_000_000_000 / TIMED_CASE_WINDOW_MS) - 1;
export const TIMED_CASE_ROTATION = Object.freeze([
  {
    district: 'docks',
    venueId: 'pier_nine',
    speaker: 'Irene Bell',
    title: 'Night Watch at Pier Nine',
    leadTitle: 'Check the Night Pier Manifest',
    closeTitle: 'File the Harbor Watch Dispatch',
    clue: 'A late tug manifest logged two unnumbered crates bound for the Foundry siding.',
  },
  {
    district: 'neon',
    venueId: 'marquee_booth',
    speaker: 'Nico Bellini',
    title: 'Midnight Wire on Neon Mile',
    leadTitle: 'Tap the Marquee Payphone',
    closeTitle: 'Seal the Midnight Wire Note',
    clue: 'A reversed toll call from the marquee booth named the courier drop window.',
  },
  {
    district: 'foundry',
    venueId: 'furnace_bay',
    speaker: 'Marco Ferri',
    title: 'Graveyard Shift Assay',
    leadTitle: 'Sample the Late Furnace Pour',
    closeTitle: 'Log the Shift Assay Slip',
    clue: 'An unmarked alloy billet cooled ahead of the morning inventory count.',
  },
  {
    district: 'brick',
    venueId: 'tenement_stoop',
    speaker: 'Sal Romano',
    title: 'Tenement Ledger Sweep',
    leadTitle: 'Check the Rooftop Pigeon Coop',
    closeTitle: 'File the Brick Ward Sweep Note',
    clue: 'A ciphered rent tag tied to the rooftop coop lists tonight’s alley drop.',
  },
  {
    district: 'canal',
    venueId: 'sluice_bridge',
    speaker: 'Clara Voss',
    title: 'Lockhouse Sluice Dispatch',
    leadTitle: 'Inspect the Bridge Lantern Hook',
    closeTitle: 'Seal the Canal Sluice Dispatch',
    clue: 'A green wick lantern hung beneath Lock Seven signals a clear midnight barge run.',
  },
  {
    district: 'cathedral',
    venueId: 'cloister_alcove',
    speaker: 'Father Anselm',
    title: 'Bell-Tower Dead Drop',
    leadTitle: 'Inspect the Cloister Alcove',
    closeTitle: 'Archive the Dead-Drop Cipher',
    clue: 'A folded parish leaflet beneath the third stone arch carries a fresh courier cipher.',
  },
]);

function timedWorldGraphForSlot(slot: number): MysteryGraphDef {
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
        venueId: tpl.venueId,
        minLevel: 5,
        interactionId: `timed_lead_${slot}`,
        title: tpl.leadTitle,
        description: `Open the active six-hour ${tpl.district} watch inquiry before the shift rotates.`,
        dialogue: [{ speaker: tpl.speaker, text: `The ${tpl.district} shift rotates in a few hours — check ${tpl.venueId} while the trail is warm.` }],
        prompt: `Investigate ${tpl.venueId} in ${tpl.district} before the six-hour window closes.`,
        requires: [],
        discovers: [closeId],
      },
      {
        id: closeId,
        type: 'mystery_step',
        visibility: 'discovered',
        district: tpl.district,
        venueId: tpl.venueId,
        minLevel: 5,
        interactionId: `timed_close_${slot}`,
        terminal: true,
        title: tpl.closeTitle,
        description: `Verify the ${tpl.district} watch findings with ${tpl.speaker} and close the timed dispatch.`,
        dialogue: [{ speaker: tpl.speaker, text: tpl.clue }],
        prompt: `File the confirmed ${tpl.district} dispatch with ${tpl.speaker}.`,
        privateEvidence: [tpl.clue],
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
  const rows = (await db.query<{ district: string; favor: number }>(
    `SELECT district, favor FROM city_district_favors
      WHERE owner_character_id=$1 AND owner_generation=$2 AND favor > 0
     UNION ALL
     SELECT c.loc AS district, f.favor
       FROM city_npc_favors f
       JOIN characters c ON c.id = f.npc_character_id AND c.alive AND c.is_npc AND c.generation = f.npc_generation
      WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor > 0`,
    [charId, ownerGen],
  )).rows;
  for (const r of rows) bump(r.district, r.favor);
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
    stacks: board.stacks.map((s: DomainValue) => {
      const tpl = Object.hasOwn(ITEM_TEMPLATES, s.templateId) ? ITEM_TEMPLATES[s.templateId] : null;
      return {
        ...s,
        title: tpl?.title || s.templateId,
        ...(tpl?.sources ? { sources: tpl.sources } : {}),
        ...(tpl?.uses ? { uses: tpl.uses } : {}),
      };
    }),
    items: board.items.map((item: DomainValue) => {
      const tpl = Object.hasOwn(ITEM_TEMPLATES, item.templateId) ? ITEM_TEMPLATES[item.templateId] : null;
      return {
        ...item,
        title: tpl?.title || item.templateId,
        description: tpl?.description || '',
        ...(tpl?.sources ? { sources: tpl.sources } : {}),
        ...(tpl?.uses ? { uses: tpl.uses } : {}),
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

export async function loadWorkbenchAndCarLocks(
  db: Queryable,
  accountId: string,
  ownedCars: ReadonlyArray<{ id?: unknown }> = [],
): Promise<{
  heirloomCarId: string | null;
  homeWorkbenchDistrict: string | null;
  homeBonuses: Awaited<ReturnType<typeof homeFurnishingBonusesOf>>;
  lockedCarIds: Set<string>;
}> {
  const lockedCarIds = new Set<string>();
  const carIds = ownedCars.map((c) => String(c?.id || '')).filter(Boolean);
  const hlRow = accountId
    ? (await db.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [accountId])).rows[0]
    : null;
  const heirloomCarId = hlRow?.heirloom_car_id ? String(hlRow.heirloom_car_id) : null;
  if (heirloomCarId) lockedCarIds.add(heirloomCarId);
  const homeBonuses = await homeFurnishingBonusesOf(db, accountId);
  const homeWorkbenchDistrict = homeBonuses.homeWorkbenchUnlocked ? homeBonuses.homeDistrict : null;
  if (carIds.length > 0) {
    const convoyRows = (await db.query(
      `SELECT cc.lead_car_id
         FROM convoy_contracts cc
         JOIN convoys c ON c.id = cc.convoy_id
        WHERE cc.lead_car_id = ANY($1::text[]) AND c.status IN ('loading', 'transit')`,
      [carIds],
    )).rows;
    for (const r of convoyRows) {
      if (r.lead_car_id) lockedCarIds.add(String(r.lead_car_id));
    }
    const gpState = (await db.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
    if (gpState?.current) {
      const gp = (await db.query("SELECT id FROM grand_prix WHERE id=$1 AND status='open'", [gpState.current])).rows[0];
      if (gp?.id) {
        const gpKeys = carIds.map((cid) => `gp_car:${gp.id}:${cid}`);
        const gpRows = (await db.query('SELECT id FROM telemetry WHERE id = ANY($1::text[])', [gpKeys])).rows;
        const prefix = `gp_car:${gp.id}:`;
        for (const r of gpRows) {
          const idStr = String(r.id || '');
          if (idStr.startsWith(prefix)) lockedCarIds.add(idStr.slice(prefix.length));
        }
      }
    }
  }
  return { heirloomCarId, homeWorkbenchDistrict, homeBonuses, lockedCarIds };
}

export function recipeCatalogView(
  ch: CharacterRecord,
  owned: OwnedState,
  accountInventory: { stacks: ReadonlyArray<{ templateId: string; qty?: number }> },
  heirloomCarId: unknown = null,
  opts?: { homeWorkbenchDistrict?: string | null; lockedCarIds?: ReadonlySet<string> | ReadonlyArray<string> },
) {
  const stackMap = new Map(accountInventory.stacks.map((s) => [s.templateId, Number(s.qty || 0)]));
  const lockedHeirloomId = heirloomCarId ?? owned?.heirloomCarId ?? owned?.heirloom_car_id ?? null;
  const lockedSet = opts?.lockedCarIds
    ? new Set(Array.from(opts.lockedCarIds, String))
    : new Set<string>();
  const eligibleCars = (owned?.cars || []).filter((c: Record<string, unknown>) =>
    !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip
    && (!lockedHeirloomId || String(c.id) !== String(lockedHeirloomId))
    && !lockedSet.has(String(c.id)));
  const homeWorkbenchDistrict = opts?.homeWorkbenchDistrict || null;

  return RECIPES.map((r) => {
    const blockedBy: Array<{ code: string; [key: string]: unknown }> = [];
    const atHomeWorkbench = r.kind === 'craft' && Boolean(homeWorkbenchDistrict && ch.loc === homeWorkbenchDistrict);
    if (r.district && ch.loc !== r.district && !atHomeWorkbench) blockedBy.push({ code: 'location', required: r.district });
    if (r.cashCost > 0 && Number(ch.cash) < r.cashCost) blockedBy.push({ code: 'cash', required: r.cashCost, current: Number(ch.cash) });
    for (const inp of r.inputs) {
      const cur = isSteelMaterialTemplate(inp.templateId)
        ? (stackMap.get('material:salvaged_steel') || 0) + (stackMap.get('mat:scrap_steel') || 0)
        : (stackMap.get(inp.templateId) || 0);
      if (cur < inp.quantity) blockedBy.push({ code: 'material_quantity', templateId: inp.templateId, required: inp.quantity, current: cur });
    }
    if (r.kind === 'salvage' && eligibleCars.length === 0) blockedBy.push({ code: 'owns_car' });
    const actions = r.kind === 'salvage'
      ? (eligibleCars[0]
          ? [issuedAction(`salvage:${r.id}`, 'Salvage car', `/v1/worldgraph/recipes/${seg(r.id)}/salvage/${seg(String((eligibleCars[0] as Record<string, unknown>).id))}`, {}, blockedBy, 'Permanently strips the selected garage car into salvaged steel.')]
          : [])
      : [issuedAction(`craft:${r.id}`, `Craft ${r.title}`, `/v1/worldgraph/recipes/${seg(r.id)}/craft`, {}, blockedBy, r.cashCost ? `Spends $${r.cashCost} and required materials.` : 'Consumes required materials.')];
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      cashCost: r.cashCost,
      inputs: r.inputs.map((inp) => ({ templateId: inp.templateId, quantity: inp.quantity })),
      outputs: r.outputs.map((out) => ({
        templateId: out.templateId,
        quantity: out.quantity,
        ...(out.initialDurability != null ? { initialDurability: out.initialDurability } : {}),
      })),
      ...(atHomeWorkbench ? { homeWorkbench: true } : {}),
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

export function keepsakeBonusesFromTemplateIds(templateIds: Iterable<string>): WorldGraphKeepsakeBonuses {
  const held = new Set<string>();
  for (const id of templateIds) held.add(String(id));
  const hasBelladonnaArtifact = held.has('item:belladonna_artifact');
  const hasNeighborhoodNotebook = held.has('item:neighborhood_notebook');
  const respectMult = Math.round((1 + (hasBelladonnaArtifact ? 0.03 : 0) + (hasNeighborhoodNotebook ? 0.02 : 0)) * 100) / 100;
  return {
    hasBelladonnaArtifact,
    hasNeighborhoodNotebook,
    respectMult,
    travelFareMult: hasNeighborhoodNotebook ? 0.9 : 1,
    hustleMult: hasNeighborhoodNotebook ? 1.05 : 1,
    extraHotLootPity: hasBelladonnaArtifact ? 1 : 0,
  };
}

export async function worldGraphKeepsakeBonusesOf(
  db: DbPool | PoolClientLike,
  accountId: string,
): Promise<WorldGraphKeepsakeBonuses> {
  const acc = safeStr(accountId);
  if (!acc) return keepsakeBonusesFromTemplateIds([]);
  const rows = (await db.query<{ template_id: string }>(
    `SELECT DISTINCT template_id
       FROM item_instances
      WHERE owner_scope='account' AND owner_id=$1
        AND state IN ('active', 'stored')
        AND template_id IN ('item:belladonna_artifact', 'item:neighborhood_notebook')`,
    [acc],
  )).rows;
  return keepsakeBonusesFromTemplateIds(rows.map((r) => String(r.template_id)));
}

interface MysteryNodeStateRow {
  node_id: string;
  state: string;
  completed_at: string | Date | null;
}

interface MysteryChoiceRow {
  node_id: string;
  choice_id: string;
  committed_at: string | Date;
}

export async function loadMysteryProjection(q: Queryable, accountId: unknown, ch: CharacterRecord, graphId: unknown) {
  const nowMs = Date.now();
  const graph = resolveMysteryGraph(graphId, nowMs, { allowHistoricalTimed: true }) as MysteryGraphDef | null;
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const expiredTimed = graph.season === 'timed' && Boolean(graph.endsAt) && Date.parse(graph.endsAt || '') <= nowMs;
  const inst = (await q.query<{
    id: string;
    status: string;
    owner_generation: number | string | null;
    npc_character_id: string | null;
    npc_generation: number | string | null;
  }>(
    `SELECT id, status, owner_generation, npc_character_id, npc_generation FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4`,
    [ch.id, String(accountId), graph.id, graph.version],
  )).rows[0];
  if (!inst) throw new GameError('mystery_not_started', 'Start this quest before reading its journal.');

  let boundNpcGone = false;
  if (inst.npc_character_id) {
    const npcRow = (await q.query<{ alive: boolean; generation: number | string }>(
      'SELECT alive, generation FROM characters WHERE id=$1',
      [inst.npc_character_id],
    )).rows[0];
    if (!npcRow || !npcRow.alive || (inst.npc_generation != null && Number(npcRow.generation) !== Number(inst.npc_generation))) {
      boundNpcGone = true;
    }
  }

  const states = (await q.query<MysteryNodeStateRow>(
    'SELECT node_id, state, completed_at FROM mystery_node_state WHERE instance_id=$1',
    [inst.id],
  )).rows;
  const stateMap = new Map<string, MysteryNodeStateRow>(states.map((s) => [String(s.node_id), s]));
  const choiceRows = (await q.query<MysteryChoiceRow>(
    'SELECT node_id, choice_id, committed_at FROM mystery_choices WHERE instance_id=$1 ORDER BY committed_at ASC, node_id ASC',
    [inst.id],
  )).rows;
  const choiceMap = new Map<string, MysteryChoiceRow>(choiceRows.map((c) => [String(c.node_id), c]));
  const skillRows = (await q.query<{ skill_id: string }>(
    'SELECT skill_id FROM character_skills WHERE character_id=$1',
    [ch.id],
  )).rows;
  const ownedSkills = new Set(skillRows.map((r) => String(r.skill_id)));
  const masteryRows = (await q.query<{ track_id: string; xp: string | number }>(
    'SELECT track_id, xp FROM masteries WHERE character_id=$1',
    [ch.id],
  )).rows;
  const masteryXpByTrack: Record<string, number> = {};
  for (const mr of masteryRows) masteryXpByTrack[String(mr.track_id)] = Number(mr.xp || 0);
  const charInv = await inventoryBoard(q, { scope: 'character', id: ch.id });
  const heldTemplates = new Set(charInv.items.filter((i) => i.state === 'active').map((i) => i.templateId));
  const curHeat = Number(ch.heat || 0);

  const visibleNodes: Array<{
    id: string;
    type: string;
    title: string;
    description: string;
    district?: string;
    venueId?: string;
    dialogue?: MysteryNodeDef['dialogue'];
    prompt?: string;
    privateEvidence?: MysteryNodeDef['privateEvidence'];
    skillCheck?: MysterySkillCheck;
    options?: Array<Record<string, unknown>>;
    status: string;
    available: boolean;
    blockedBy: Array<{ code: string; [key: string]: unknown }>;
    actions: Array<Record<string, unknown>>;
    uiActions: Array<Record<string, unknown>>;
    completedAt?: string;
  }> = [];
  for (const node of graph.nodes) {
    const st = stateMap.get(node.id);
    if (node.visibility !== 'public' && !st) continue;
    const isExcluded = st?.state === 'excluded';
    const isCompleted = st?.state === 'completed';
    const status = isExcluded
      ? 'excluded'
      : isCompleted
        ? 'completed'
        : node.type === 'evidence'
          ? 'discovered'
          : (inst.status === 'active' ? 'available' : inst.status);
    const blockedBy: Array<{ code: string; [key: string]: unknown }> = [];
    if (isExcluded) {
      blockedBy.push({ code: 'excluded' });
    } else if (inst.status === 'active' && status !== 'completed' && node.type !== 'evidence') {
      if (expiredTimed) blockedBy.push({ code: 'expired', endsAt: graph.endsAt });
      if (boundNpcGone) blockedBy.push({ code: 'npc_gone', npcCharacterId: inst.npc_character_id });
      for (const reqId of node.requires) {
        if (stateMap.get(reqId)?.state !== 'completed') blockedBy.push({ code: 'graph_dependency', required: reqId });
      }
      if (node.requiresAny) {
        for (const group of node.requiresAny) {
          if (!group.some((reqId) => stateMap.get(reqId)?.state === 'completed')) {
            blockedBy.push({ code: 'graph_dependency_any', requiredAny: group });
          }
        }
      }
      if (node.district && ch.loc !== node.district) blockedBy.push({ code: 'location', required: node.district });
      if (node.minLevel && levelOf(Number(ch.respect || 0)) < node.minLevel) blockedBy.push({ code: 'level', required: node.minLevel });
      if (node.requiredItem && !heldTemplates.has(node.requiredItem)) {
        blockedBy.push({ code: 'material_quantity', templateId: node.requiredItem, required: 1, current: 0 });
      }
    }
    const base = `/v1/worldgraph/mysteries/${seg(graph.id)}`;
    let actions: Array<Record<string, unknown>> = [];
    if (inst.status === 'active' && !isExcluded && !isCompleted) {
      if (node.type === 'choice' && Array.isArray(node.options) && node.options.length > 0) {
        actions = node.options.map((opt) => {
          const optBlocked: Array<Record<string, unknown>> = [...blockedBy];
          if (opt.requiredSkill) {
            const check = satisfiesMysterySkill(ownedSkills, masteryXpByTrack, opt.requiredSkill);
            if (!check.ok) {
              const alt = SKILL_GRID_ALTERNATIVES[opt.requiredSkill as keyof typeof SKILL_GRID_ALTERNATIVES];
              optBlocked.push({
                code: 'skill',
                skillId: opt.requiredSkill,
                required: opt.requiredSkill,
                ...(alt ? { skillGridAlternative: alt } : {}),
              });
            }
          }
          if (opt.maxHeat != null && curHeat > opt.maxHeat) {
            optBlocked.push({ code: 'heat', maxHeat: opt.maxHeat, current: Math.round(curHeat), message: `Requires street heat ≤ ${opt.maxHeat}.` });
          }
          const body: Record<string, string> = {
            optionId: opt.id,
            ...(node.interactionId ? { interactionId: node.interactionId } : {}),
          };
          return issuedAction(
            `${graph.id}:choice:${node.id}:${opt.id}`,
            opt.title,
            `${base}/choices/${seg(node.id)}`,
            body,
            optBlocked,
            opt.consequence || 'Commits this branch permanently for this case.',
          );
        });
      } else if (node.type === 'mystery_step') {
        const body = node.interactionId ? { interactionId: node.interactionId } : {};
        actions = [issuedAction(`${graph.id}:complete:${node.id}`, 'Complete this step', `${base}/nodes/${seg(node.id)}/complete`, body, blockedBy)];
      }
    }
    const committedChoice = choiceMap.get(node.id) || null;
    const nodeAvailable = node.type === 'choice'
      ? actions.some((a) => Boolean(a.available))
      : (inst.status === 'active' && blockedBy.length === 0 && !isCompleted && !isExcluded && node.type !== 'evidence');
    visibleNodes.push({
      id: node.id,
      type: node.type,
      title: node.title,
      description: node.description,
      ...(node.district ? { district: node.district } : {}),
      ...(node.venueId ? { venueId: node.venueId } : {}),
      ...(node.dialogue ? { dialogue: node.dialogue } : {}),
      ...(node.prompt ? { prompt: node.prompt } : {}),
      ...(node.privateEvidence ? { privateEvidence: node.privateEvidence } : {}),
      ...(node.skillCheck ? { skillCheck: node.skillCheck } : {}),
      ...(node.options ? {
        options: node.options.map((o) => ({
          id: o.id,
          title: o.title,
          ...(o.description ? { description: o.description } : {}),
          ...(o.consequence ? { consequence: o.consequence } : {}),
          ...(o.heatDelta ? { heatDelta: o.heatDelta } : {}),
          ...(o.maxHeat != null ? { maxHeat: o.maxHeat } : {}),
          ...(o.skillCheck ? {
            skillCheck: {
              ...o.skillCheck,
              skillGridAlternative: SKILL_GRID_ALTERNATIVES[o.skillCheck.skill as keyof typeof SKILL_GRID_ALTERNATIVES] || null,
            },
          } : {}),
          chosen: committedChoice?.choice_id === o.id,
        })),
      } : {}),
      status,
      available: nodeAvailable,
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
    ? visibleNodes.find((n) => n.status !== 'completed' && n.status !== 'excluded' && n.type !== 'evidence')
    : null;
  const actionableNodes = graph.nodes.filter((n) => n.type !== 'evidence' && stateMap.get(n.id)?.state !== 'excluded');
  const completedSteps = actionableNodes.filter((n) => stateMap.get(n.id)?.state === 'completed').length;
  return {
    graph: { id: graph.id, version: graph.version, title: graph.title },
    instanceId: inst.id,
    status: inst.status,
    nodes: visibleNodes,
    choices: choiceRows.map((c) => ({
      nodeId: String(c.node_id),
      choiceId: String(c.choice_id),
      committedAt: new Date(c.committed_at).toISOString(),
    })),
    ...(nextIncomplete ? { nextLeadNodeId: nextIncomplete.id } : {}),
    actions: topActions,
    uiActions: topActions,
    progress: {
      completed: completedSteps,
      total: actionableNodes.length,
    },
  };
}

export async function startMysteryInstance(client: PoolClientLike, accountId: unknown, ch: CharacterRecord, graphId: unknown) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot investigate mysteries from lockup.' } });
  const graph = resolveMysteryGraph(graphId) as MysteryGraphDef | null;
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const isDistrictOrTimed = (typeof graph.id === 'string' && graph.id.startsWith('district-') && graph.id.endsWith('-story'))
    || graph.season === 'timed';
  const entryNode = (graph.nodes || []).find((n) => n.visibility === 'public') || graph.nodes?.[0] || null;
  const entryDistrict = graph.district || entryNode?.district || null;
  if (isDistrictOrTimed) {
    if (entryDistrict && ch.loc !== entryDistrict) {
      throw new GameError('location', `Visit ${entryDistrict} first.`, { district: entryDistrict });
    }
    if (entryNode?.minLevel && levelOf(Number(ch.respect || 0)) < entryNode.minLevel) {
      throw new GameError('level', `Requires level ${entryNode.minLevel}.`);
    }
  }
  const existing = (await client.query<{ id: string; status: string }>(
    `SELECT id, status FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
    [ch.id, String(accountId), graph.id, graph.version],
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
      [id, graph.id, graph.version, ch.id, String(accountId), crypto.createHash('sha256').update(`v${graph.version}:${graph.id}`).digest('hex'), ownerGen, npcCharId, npcGen],
    );
    for (const node of graph.nodes.filter((n) => n.visibility === 'public')) {
      await client.query(
        `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
         VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
        [id, node.id],
      );
    }
  } else if (existing.status === 'canceled') {
    // D3-004: Preserve committed mystery_choices & mystery_node_state across cancel/restart so
    // permanent branch choices cannot be undone and completed steps cannot be re-farmed.
    await client.query(
      `UPDATE mystery_instances
          SET status='active', canceled_at=NULL, completed_at=NULL, failed_at=NULL,
              owner_generation=$2, npc_character_id=$3, npc_generation=$4, updated_at=now()
        WHERE id=$1`,
      [existing.id, ownerGen, npcCharId, npcGen],
    );
    for (const node of graph.nodes.filter((n) => n.visibility === 'public')) {
      await client.query(
        `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
         VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
        [existing.id, node.id],
      );
    }
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

async function assertMysteryActorBindingAlive(
  client: Queryable,
  inst: { owner_generation?: number | string | null; npc_character_id?: string | null; npc_generation?: number | string | null },
  ch: CharacterRecord,
): Promise<void> {
  if (inst.owner_generation != null && Number(inst.owner_generation) !== Math.max(1, Math.floor(Number(ch.generation || 1)))) {
    throw new GameError('mystery_binding_stale', 'Your bloodline generation changed — cancel and reopen this case.');
  }
  if (inst.npc_character_id) {
    const npcRow = (await client.query<{ alive: boolean; generation: number | string }>(
      'SELECT alive, generation FROM characters WHERE id=$1',
      [inst.npc_character_id],
    )).rows[0];
    if (!npcRow || !npcRow.alive || (inst.npc_generation != null && Number(npcRow.generation) !== Number(inst.npc_generation))) {
      throw new GameError('npc_gone', 'The resident contact bound to this case is no longer living — cancel and reopen the case.');
    }
  }
}

async function assertMysteryNodeDependencies(
  client: PoolClientLike,
  instanceId: string,
  node: MysteryNodeDef,
): Promise<void> {
  for (const reqId of node.requires) {
    const req = (await client.query<{ state: string }>(
      'SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
      [instanceId, reqId],
    )).rows[0];
    if (req?.state !== 'completed') throw new GameError('mystery_node_unavailable', 'Complete preceding steps first.');
  }
  if (node.requiresAny) {
    for (const group of node.requiresAny) {
      let satisfied = false;
      for (const reqId of group) {
        const req = (await client.query<{ state: string }>(
          'SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
          [instanceId, reqId],
        )).rows[0];
        if (req?.state === 'completed') {
          satisfied = true;
          break;
        }
      }
      if (!satisfied) throw new GameError('mystery_node_unavailable', 'Gather the required branch evidence first.');
    }
  }
}

export async function completeMysteryNode(
  client: PoolClientLike,
  accountId: unknown,
  ch: CharacterRecord,
  graphId: unknown,
  nodeId: unknown,
  interactionId: unknown,
  h?: ActionContext,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot work a mystery lead from lockup.' } });
  const graph = resolveMysteryGraph(graphId) as MysteryGraphDef | null;
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node || node.type !== 'mystery_step') throw new GameError('mystery_node_unavailable', 'That mystery action is unavailable.');
  if (node.interactionId && interactionId !== node.interactionId) {
    throw new GameError('explicit_interaction', 'Use the issued interaction for this step.');
  }
  const inst = (await client.query<{
    id: string;
    status: string;
    owner_generation: number | string | null;
    npc_character_id: string | null;
    npc_generation: number | string | null;
  }>(
    `SELECT id, status, owner_generation, npc_character_id, npc_generation FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
    [ch.id, String(accountId), graph.id, graph.version],
  )).rows[0];
  if (!inst || inst.status !== 'active') throw new GameError('mystery_unavailable', 'That mystery instance is unavailable.');
  await assertMysteryActorBindingAlive(client, inst, ch);

  const st = (await client.query<{ state: string }>(
    'SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
    [inst.id, node.id],
  )).rows[0];
  if (node.visibility !== 'public' && !st) throw new GameError('mystery_node_unavailable', 'That mystery action is unavailable.');
  if (st?.state === 'excluded') throw new GameError('mystery_node_unavailable', 'That branch was closed by an earlier choice.');
  if (st?.state === 'completed') return loadMysteryProjection(client, accountId, ch, graphId);

  await assertMysteryNodeDependencies(client, inst.id, node);
  if (node.district && ch.loc !== node.district) throw new GameError('location', `Visit ${node.district} first.`, { district: node.district });
  if (node.minLevel && levelOf(Number(ch.respect || 0)) < node.minLevel) throw new GameError('level', `Requires level ${node.minLevel}.`);
  if (node.requiredItem) {
    const item = (await client.query<{ id: string }>(
      `SELECT id FROM item_instances WHERE owner_scope='character' AND owner_id=$1 AND template_id=$2 AND state='active' LIMIT 1`,
      [ch.id, node.requiredItem],
    )).rows[0];
    if (!item) throw new GameError('material_quantity', 'Required tool is not carried by this character.');
  }

  await client.query(
    `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, completed_at)
     VALUES ($1, $2, 'completed', now(), now())
     ON CONFLICT (instance_id, node_id) DO UPDATE SET state='completed', completed_at=now(), failed_at=NULL, updated_at=now()`,
    [inst.id, node.id],
  );
  for (const evId of node.grantsEvidence || []) {
    await client.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, completed_at)
       VALUES ($1, $2, 'completed', now(), now())
       ON CONFLICT (instance_id, node_id) DO UPDATE SET state='completed', completed_at=COALESCE(mystery_node_state.completed_at, now()), failed_at=NULL, updated_at=now()`,
      [inst.id, evId],
    );
  }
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
      await grantDistrictResidentFavor(client, ch, dist);
    } else if (typeof graph.id === 'string' && graph.id.startsWith('timed-case-')) {
      await grantMaterial(client, owner, 'mat:salvage_parts', 1);
      await grantDistrictResidentFavor(client, ch, node.district || graph.district || ch.loc);
    }
  } else {
    await client.query(`UPDATE mystery_instances SET updated_at=now() WHERE id=$1`, [inst.id]);
  }
  if (h) {
    await client.query('SAVEPOINT wg_myst_complete_xp');
    try {
      const firstXp = await takeAccountDailyClaim(client, String(accountId), 0, 'wg_mystery_xp', `${graph.id}:${node.id}`);
      if (firstXp) await bumpMastery(client, h, ch, 'espionage', 'worldgraph_mystery');
      await client.query('RELEASE SAVEPOINT wg_myst_complete_xp');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT wg_myst_complete_xp').catch(() => {});
    }
  }
  return loadMysteryProjection(client, accountId, ch, graphId);
}

export async function chooseMysteryOption(
  client: PoolClientLike,
  accountId: unknown,
  ch: CharacterRecord,
  graphId: unknown,
  nodeId: unknown,
  optionId: unknown,
  interactionId?: unknown,
  h?: ActionContext,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot commit a mystery choice from lockup.' } });
  const graph = resolveMysteryGraph(graphId) as MysteryGraphDef | null;
  if (!graph) throw new GameError('mystery_graph', 'No such mystery graph package.');
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node || node.type !== 'choice' || !node.options?.length) {
    throw new GameError('mystery_node_unavailable', 'That choice step is unavailable.');
  }
  if (node.interactionId && interactionId !== node.interactionId) {
    throw new GameError('explicit_interaction', 'Use the issued interaction for this choice.');
  }
  const optKey = safeStr(optionId);
  const option = node.options.find((o) => o.id === optKey);
  if (!option) throw new GameError('bad_choice', 'Select one of the offered choices.');

  const inst = (await client.query<{
    id: string;
    status: string;
    owner_generation: number | string | null;
    npc_character_id: string | null;
    npc_generation: number | string | null;
  }>(
    `SELECT id, status, owner_generation, npc_character_id, npc_generation FROM mystery_instances
      WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND graph_id=$3 AND graph_version=$4 FOR UPDATE`,
    [ch.id, String(accountId), graph.id, graph.version],
  )).rows[0];
  if (!inst || inst.status !== 'active') throw new GameError('mystery_unavailable', 'That mystery instance is unavailable.');
  await assertMysteryActorBindingAlive(client, inst, ch);

  const st = (await client.query<{ state: string }>(
    'SELECT state FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
    [inst.id, node.id],
  )).rows[0];
  if (node.visibility !== 'public' && !st) throw new GameError('mystery_node_unavailable', 'That choice step has not been discovered yet.');
  if (st?.state === 'excluded') throw new GameError('mystery_node_unavailable', 'That branch was closed by an earlier choice.');

  const prevChoice = (await client.query<{ choice_id: string }>(
    'SELECT choice_id FROM mystery_choices WHERE instance_id=$1 AND node_id=$2',
    [inst.id, node.id],
  )).rows[0];
  if (prevChoice) {
    if (String(prevChoice.choice_id) === option.id) {
      return { ...(await loadMysteryProjection(client, accountId, ch, graphId)), op: 'worldgraph_mystery_choice', choiceId: option.id };
    }
    throw new GameError('choice_locked', 'Your choice on this branch is permanently committed.');
  }

  await assertMysteryNodeDependencies(client, inst.id, node);
  if (node.district && ch.loc !== node.district) throw new GameError('location', `Visit ${node.district} first.`, { district: node.district });
  if (node.minLevel && levelOf(Number(ch.respect || 0)) < node.minLevel) throw new GameError('level', `Requires level ${node.minLevel}.`);
  if (option.requiredSkill) {
    const hasSkillRow = (await client.query(
      'SELECT 1 FROM character_skills WHERE character_id=$1 AND skill_id=$2 LIMIT 1',
      [ch.id, option.requiredSkill],
    )).rows[0];
    let satisfied = Boolean(hasSkillRow);
    if (!satisfied) {
      const mRows = (await client.query<{ track_id: string; xp: string | number }>(
        'SELECT track_id, xp FROM masteries WHERE character_id=$1',
        [ch.id],
      )).rows;
      const mMap: Record<string, number> = {};
      for (const mr of mRows) mMap[String(mr.track_id)] = Number(mr.xp || 0);
      satisfied = satisfiesMysterySkill(new Set<string>(), mMap, option.requiredSkill).ok;
    }
    if (!satisfied) {
      const alt = SKILL_GRID_ALTERNATIVES[option.requiredSkill];
      throw new GameError(
        'skill',
        `Requires ${option.skillCheck?.label || option.requiredSkill}${alt ? ` (or ${alt.label})` : ''}.`,
      );
    }
  }
  const curHeat = Number(ch.heat || 0);
  if (option.maxHeat != null && curHeat > option.maxHeat) {
    throw new GameError('heat', `Your street heat is too high for a quiet angle (requires ≤ ${option.maxHeat}).`);
  }

  let heatAdded = 0;
  if (option.heatDelta && option.heatDelta > 0) {
    heatAdded = Math.min(6, Math.floor(option.heatDelta));
    ch.heat = Math.min(100, curHeat + heatAdded);
  }

  await client.query(
    `INSERT INTO mystery_choices (instance_id, node_id, choice_id, result_json)
     VALUES ($1, $2, $3, $4)`,
    [inst.id, node.id, option.id, JSON.stringify({ optionId: option.id, heatAdded })],
  );
  await client.query(
    `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, completed_at)
     VALUES ($1, $2, 'completed', now(), now())
     ON CONFLICT (instance_id, node_id) DO UPDATE SET state='completed', completed_at=now(), failed_at=NULL, updated_at=now()`,
    [inst.id, node.id],
  );
  for (const exclId of option.excludes || []) {
    await client.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, failed_at)
       VALUES ($1, $2, 'excluded', now())
       ON CONFLICT (instance_id, node_id) DO UPDATE SET state='excluded', completed_at=NULL, failed_at=now(), updated_at=now()`,
      [inst.id, exclId],
    );
  }
  for (const evId of option.grantsEvidence || []) {
    await client.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, completed_at)
       VALUES ($1, $2, 'completed', now(), now())
       ON CONFLICT (instance_id, node_id) DO UPDATE SET state='completed', completed_at=COALESCE(mystery_node_state.completed_at, now()), failed_at=NULL, updated_at=now()`,
      [inst.id, evId],
    );
  }
  for (const nextId of option.discovers || []) {
    await client.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at)
       VALUES ($1, $2, 'discovered', now()) ON CONFLICT DO NOTHING`,
      [inst.id, nextId],
    );
  }
  await client.query(`UPDATE mystery_instances SET updated_at=now() WHERE id=$1`, [inst.id]);
  if (h) {
    await client.query('SAVEPOINT wg_myst_choice_xp');
    try {
      const firstXp = await takeAccountDailyClaim(client, String(accountId), 0, 'wg_mystery_xp', `${graph.id}:${node.id}`);
      if (firstXp) await bumpMastery(client, h, ch, 'espionage', 'worldgraph_mystery');
      await client.query('RELEASE SAVEPOINT wg_myst_choice_xp');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT wg_myst_choice_xp').catch(() => {});
    }
  }
  const proj = await loadMysteryProjection(client, accountId, ch, graphId);
  return { ...proj, op: 'worldgraph_mystery_choice', choiceId: option.id, heatAdded };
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
  const inConvoy = (await client.query(
    "SELECT 1 FROM convoy_contracts cc JOIN convoys c ON c.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND c.status IN ('loading','transit') LIMIT 1",
    [carId],
  )).rows[0];
  if (inConvoy) {
    throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
  }
  if (await isCarInOpenGrandPrix(client, carId)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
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

export interface DurableToolSpec {
  readonly templateId: string;
  readonly maxDurability: number;
  readonly wearCost: number;
  readonly cashCost: number;
  readonly repairInputs: readonly { readonly templateId: string; readonly title: string; readonly quantity: number }[];
}

export const DURABLE_TOOL_SPECS: Readonly<Record<string, DurableToolSpec>> = Object.freeze({
  'item:precision_lock_tool': {
    templateId: 'item:precision_lock_tool',
    maxDurability: 100,
    wearCost: 25,
    cashCost: 150,
    repairInputs: [{ templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 }],
  },
  'item:quiet_pier_manifest': {
    templateId: 'item:quiet_pier_manifest',
    maxDurability: 100,
    wearCost: 20,
    cashCost: 150,
    repairInputs: [{ templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 1 }],
  },
  'item:signal_jammer': {
    templateId: 'item:signal_jammer',
    maxDurability: 100,
    wearCost: 25,
    cashCost: 250,
    repairInputs: [{ templateId: 'mat:wire', title: 'Copper Wire', quantity: 1 }],
  },
  'item:tuner_rig': {
    templateId: 'item:tuner_rig',
    maxDurability: 100,
    wearCost: 20,
    cashCost: 225,
    repairInputs: [{ templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 1 }],
  },
  'item:cornerman_kit': {
    templateId: 'item:cornerman_kit',
    maxDurability: 100,
    wearCost: 20,
    cashCost: 200,
    repairInputs: [{ templateId: 'mat:salvage_parts', title: 'Salvage Parts', quantity: 1 }],
  },
});

export function durableToolSpecOf(templateId: string): DurableToolSpec | null {
  return Object.hasOwn(DURABLE_TOOL_SPECS, templateId) ? DURABLE_TOOL_SPECS[templateId] : null;
}

export async function repairDurableTool(
  client: PoolClientLike,
  accountId: unknown,
  ch: CharacterRecord,
  h: ActionContext,
  itemOrTemplateId: unknown,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot repair workshop tools from lockup.' } });
  const target = String(itemOrTemplateId || '').trim();
  if (!target) throw new GameError('item_unavailable', 'Select a durable workshop tool to repair.');
  const atWorkshopDistrict = ch.loc === 'foundry' || ch.loc === 'docks';
  if (!atWorkshopDistrict) {
    const homeBonuses = await homeFurnishingBonusesOf(client, String(accountId));
    if (!(homeBonuses.homeWorkbenchUnlocked && homeBonuses.homeDistrict === ch.loc)) {
      throw new GameError('location', 'Visit the Foundry or Docks workshop — or use your Deed Home workbench — to repair durable tools.');
    }
  }
  const owners = [
    { scope: 'account' as const, id: String(accountId) },
    { scope: 'character' as const, id: String(ch.id) },
  ];
  const candidates = (await client.query<{ id: string; template_id: string; remaining: string | number | null }>(
    `SELECT i.id, i.template_id, s.remaining
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE ((i.owner_scope='account' AND i.owner_id=$1) OR (i.owner_scope='character' AND i.owner_id=$2))
        AND (i.id=$3 OR i.template_id=$3)
        AND i.state='active'
        AND NOT EXISTS (SELECT 1 FROM operation_escrow e WHERE e.item_id = i.id)
      ORDER BY i.created_at ASC, i.id ASC
      LIMIT 50
      FOR UPDATE OF i`,
    [String(accountId), String(ch.id), target],
  )).rows;
  if (!candidates.length) throw new GameError('item_unavailable', 'No active repairable workshop tool found.');
  const metaIds = candidates.map((c) => `item_max_dur:${c.id}`);
  const metaRows = (await client.query<{ id: string; props: unknown }>(
    'SELECT id, props FROM telemetry WHERE id = ANY($1::text[])',
    [metaIds],
  )).rows;
  const maxDurByItem = new Map<string, number>();
  for (const mr of metaRows) {
    try {
      const parsed = Number(JSON.parse(String(mr.props || '{}'))?.maxDurability || 0);
      if (Number.isFinite(parsed) && parsed > 0) {
        maxDurByItem.set(String(mr.id), Math.min(150, Math.floor(parsed)));
      }
    } catch { /* ignore */ }
  }
  const specMatches: Array<{
    row: { id: string; template_id: string; remaining: string | number | null };
    tplId: string;
    spec: NonNullable<ReturnType<typeof durableToolSpecOf>>;
    effectiveMaxDur: number;
    curDur: number;
    missing: number;
    ratio: number;
  }> = [];
  for (const c of candidates) {
    const tplId = String(c.template_id);
    const spec = durableToolSpecOf(tplId);
    if (!spec) continue;
    let effectiveMaxDur = spec.maxDurability;
    const metaMax = maxDurByItem.get(`item_max_dur:${c.id}`);
    if (metaMax != null && metaMax > effectiveMaxDur) {
      effectiveMaxDur = metaMax;
    }
    if (c.remaining != null && Number(c.remaining) > effectiveMaxDur) {
      effectiveMaxDur = Math.min(150, Math.max(125, Math.floor(Number(c.remaining))));
    }
    const curDur = c.remaining == null ? effectiveMaxDur : Number(c.remaining);
    const missing = Math.max(0, effectiveMaxDur - curDur);
    specMatches.push({
      row: c,
      tplId,
      spec,
      effectiveMaxDur,
      curDur,
      missing,
      ratio: effectiveMaxDur > 0 ? curDur / effectiveMaxDur : 1,
    });
  }
  if (!specMatches.length) throw new GameError('not_repairable', 'That item does not use workshop tool durability.');
  const wornMatches = specMatches.filter((m) => m.curDur < m.effectiveMaxDur);
  if (!wornMatches.length) {
    const first = specMatches[0];
    throw new GameError('tool_full', `${ITEM_TEMPLATES[first.tplId]?.title || first.tplId} is already at full durability.`);
  }
  wornMatches.sort((a, b) => a.ratio - b.ratio || b.missing - a.missing);
  const chosen = wornMatches[0];
  const probe = chosen.row;
  const tplId = chosen.tplId;
  const spec = chosen.spec;
  const effectiveMaxDur = chosen.effectiveMaxDur;
  const aura = h?.owned?.gangId && ch.loc
    ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc)
    : null;
  const discountMult = aura?.active && aura.workshopDiscountMult ? Number(aura.workshopDiscountMult) : 1;
  const effectiveCash = Math.max(1, Math.floor(spec.cashCost * discountMult));
  if (Number(ch.cash) < effectiveCash) {
    throw new GameError('cash', `Tool repair requires $${effectiveCash}.`);
  }
  const matOwner = { scope: 'account' as const, id: String(accountId) };
  for (const inp of spec.repairInputs) {
    if (isSteelMaterialTemplate(inp.templateId)) {
      await consumeSteelMaterial(client, matOwner, inp.templateId, inp.quantity);
    } else {
      await consumeMaterial(client, matOwner, inp.templateId, inp.quantity);
    }
  }
  ch.cash = Number(ch.cash) - effectiveCash;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -effectiveCash, reason: 'craft:tool_repair' });
  const repaired = await repairItemDurability(client, owners, String(probe.id), effectiveMaxDur);
  if (!repaired) throw new GameError('item_unavailable', 'Tool could not be repaired.');
  const title = ITEM_TEMPLATES[tplId]?.title || tplId;
  return {
    ok: true,
    op: 'tool_repair',
    cashCost: effectiveCash,
    inputsConsumed: spec.repairInputs.map((i) => ({ templateId: i.templateId, title: i.title, quantity: i.quantity })),
    receipt: {
      tool: {
        id: repaired.itemId,
        templateId: tplId,
        title,
        durabilityBefore: repaired.durabilityBefore,
        durabilityAfter: repaired.durabilityAfter,
        maxDurability: effectiveMaxDur,
      },
    },
  };
}

export async function executeCraftRecipe(client: PoolClientLike, accountId: unknown, ch: CharacterRecord, h: ActionContext, recipeId: unknown) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot craft items from lockup.' } });
  const recipe = RECIPES.find((r) => r.id === recipeId && r.kind === 'craft');
  if (!recipe) throw new GameError('bad_recipe', 'No such crafting recipe.');
  let craftedAtHomeWorkbench = false;
  const aura = h?.owned?.gangId && ch.loc
    ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc)
    : null;
  const chopShopRefine = Boolean(
    (recipe.id === 'recipe:refine_hardened_steel' || recipe.id === 'recipe:smelt_swiss_steel')
    && aura?.active && aura.kind === 'chop_shop',
  );
  if (recipe.district && ch.loc !== recipe.district && !chopShopRefine) {
    const homeBonuses = await homeFurnishingBonusesOf(client, String(accountId));
    if (homeBonuses.homeWorkbenchUnlocked && homeBonuses.homeDistrict === ch.loc) {
      craftedAtHomeWorkbench = true;
    } else {
      throw new GameError('location', `Visit ${recipe.district} first.`);
    }
  }
  const cunningDiscountMult = characterStatPerks(ch, h.owned).workshopDiscountMult;
  const discountMult = (aura?.active && aura.workshopDiscountMult ? Number(aura.workshopDiscountMult) : 1) * cunningDiscountMult;
  const effectiveCashCost = recipe.cashCost > 0 ? Math.max(1, Math.floor(recipe.cashCost * discountMult)) : 0;
  if (effectiveCashCost > 0 && Number(ch.cash) < effectiveCashCost) {
    throw new GameError('cash', `Crafting requires $${effectiveCashCost}.`);
  }
  if (recipe.id === 'recipe:smelt_swiss_steel') {
    let claimedSmeltSlot = false;
    for (let s = 1; s <= SMELT_SWISS_STEEL_DAILY_CAP; s++) {
      if (await takeAccountDailyClaim(client, String(accountId), dayOf(), 'wg_smelt_steel', `slot:${s}`)) {
        claimedSmeltSlot = true;
        break;
      }
    }
    if (!claimedSmeltSlot) {
      throw new GameError('daily_cap', `The Foundry crucible can smelt at most ${SMELT_SWISS_STEEL_DAILY_CAP} Cut Swiss Steel units per day.`);
    }
  }
  const owner = { scope: 'account' as const, id: String(accountId) };
  for (const inp of recipe.inputs) {
    if (isSteelMaterialTemplate(inp.templateId)) {
      await consumeSteelMaterial(client, owner, inp.templateId, inp.quantity);
    } else {
      await consumeMaterial(client, owner, inp.templateId, inp.quantity);
    }
  }
  if (effectiveCashCost > 0) {
    ch.cash = Number(ch.cash) - effectiveCashCost;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -effectiveCashCost, reason: `craft:${recipe.id}` });
  }
  const created: Array<Record<string, unknown>> = [];
  let shipmentGained = 0;
  for (const out of recipe.outputs) {
    if (out.templateId === 'character:shipment') {
      ch.shipment = Number(ch.shipment || 0) + out.quantity;
      shipmentGained += out.quantity;
    } else if (out.templateId.startsWith('material:') || out.templateId.startsWith('mat:')) {
      await grantMaterial(client, owner, out.templateId, out.quantity);
    } else {
      for (let i = 0; i < out.quantity; i++) {
        const minted = await mintItem(
          client,
          owner,
          out.templateId,
          out.initialDurability != null ? { initialDurability: out.initialDurability } : {},
        );
        if (out.initialDurability != null && out.initialDurability > 100) {
          await client.query(
            `INSERT INTO telemetry (id, account_id, event, props, at)
             VALUES ($1, $2, 'item_max_durability', $3, now())
             ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
            [`item_max_dur:${minted.id}`, String(accountId), JSON.stringify({ maxDurability: Math.floor(out.initialDurability) })],
          );
        }
        created.push({
          ...minted,
          ...(out.initialDurability != null ? { durability: out.initialDurability } : {}),
        });
      }
    }
  }
  return {
    ok: true,
    op: 'worldgraph_craft',
    recipeId: recipe.id,
    items: created,
    ...(shipmentGained > 0 ? { shipmentGained, shipmentTotal: Number(ch.shipment || 0), dailyCap: SMELT_SWISS_STEEL_DAILY_CAP } : {}),
    ...(craftedAtHomeWorkbench ? { craftedAtHomeWorkbench: true } : {}),
  };
}

// ── LIVE WORLDGRAPH CREW OPERATIONS ("The Quiet Pier Run") ──────────────────────────────────────
interface OperationRoleDef {
  readonly roleId: string;
  readonly title: string;
  readonly summary: string;
  readonly privateEvidence: readonly string[];
}

interface OperationStepDef {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly preferredRole: string;
  readonly requires: readonly string[];
}

interface OperationGraphDef {
  readonly graphId: string;
  readonly version: number;
  readonly operationNodeId: string;
  readonly title: string;
  readonly description: string;
  readonly district: string;
  readonly minimumDistinctAccounts: number;
  readonly roles: readonly OperationRoleDef[];
  readonly steps: readonly OperationStepDef[];
}

export const OPERATION_GRAPHS: Readonly<Record<string, OperationGraphDef>> = Object.freeze({
  'quiet-pier-run': {
    graphId: 'quiet-pier-run',
    version: 1,
    operationNodeId: 'op:quiet-pier-run',
    title: 'The Quiet Pier Run',
    description: 'Coordinate lookout, dockhand, and wheelman roles to plan, watch, execute, and slip off Pier Nine under cover of fog.',
    district: 'docks',
    minimumDistinctAccounts: 3,
    roles: [
      {
        roleId: 'lookout',
        title: 'Pier Lookout',
        summary: 'Time the north gantry patrol sweeps and signal clear berth windows.',
        privateEvidence: [
          'Harbor patrol sweeps Pier Nine every 18 minutes from the north gantry.',
          'A red lantern on berth four signals a customs launch approaching.',
        ],
      },
      {
        roleId: 'dockhand',
        title: 'Manifest Dockhand',
        summary: 'Pull the double-stamped crate behind the salt barrels and swap the tally.',
        privateEvidence: [
          'Crate #14B sits behind the salt barrels with a double-stamped customs wax seal.',
          'The night clerk leaves the winch brake key inside the berth tally box.',
        ],
      },
      {
        roleId: 'wheelman',
        title: 'Harbor Wheelman',
        summary: 'Stage the van on the Foundry service ramp and cut lights past the silos.',
        privateEvidence: [
          'Low tide exposes the service ramp beneath the Foundry bridge until 03:15.',
          'Running dark past the coal silos avoids the Brick Ward patrol car.',
        ],
      },
    ],
    steps: [
      {
        id: 'plan',
        title: 'Plan the Pier Window',
        description: 'Synchronize shift timings, berth numbers, and rally points before stepping onto the timber.',
        preferredRole: 'lookout',
        requires: [],
      },
      {
        id: 'watch',
        title: 'Hold the Gantry Watch',
        description: 'Confirm the harbor patrol passes berth four and flash the green signal.',
        preferredRole: 'lookout',
        requires: ['plan'],
      },
      {
        id: 'execute',
        title: 'Pull Crate #14B',
        description: 'Release the winch brake, haul crate #14B clear, and stamp the forged manifest.',
        preferredRole: 'dockhand',
        requires: ['watch'],
      },
      {
        id: 'escape',
        title: 'Run the Low-Tide Ramp',
        description: 'Load the rig, kill the headlamps, and clear the Foundry bridge before the shift turns.',
        preferredRole: 'wheelman',
        requires: ['execute'],
      },
    ],
  },
});

interface OperationGroupContext {
  readonly crewId: string;
  readonly scope: 'crew' | 'family' | 'solo';
  readonly name: string;
}

async function resolveOperationGroup(
  db: Queryable,
  ch: CharacterRecord,
  requestedScope?: unknown,
): Promise<OperationGroupContext> {
  const scopeChoice = safeStr(requestedScope).toLowerCase();
  if (scopeChoice && scopeChoice !== 'crew' && scopeChoice !== 'family') {
    throw new GameError('bad_scope', "Operation scope must be 'crew' or 'family'.");
  }
  if (!scopeChoice || scopeChoice === 'crew') {
    const crewRow = (await db.query<{ id: string; name: string }>(
      `SELECT c.id, c.name
         FROM crew_members m
         JOIN crews c ON c.id = m.crew_id
        WHERE m.account_id=$1
        LIMIT 1`,
      [ch.account_id],
    )).rows[0];
    if (crewRow) return { crewId: String(crewRow.id), scope: 'crew', name: String(crewRow.name) };
    if (scopeChoice === 'crew') throw new GameError('no_crew', 'Join a crew before opening a crew-scoped operation.');
  }
  if (!scopeChoice || scopeChoice === 'family') {
    const gangRow = (await db.query<{ id: string; name: string }>(
      `SELECT g.id, g.name
         FROM gang_members gm
         JOIN gangs g ON g.id = gm.gang_id
        WHERE gm.character_id=$1
        LIMIT 1`,
      [ch.id],
    )).rows[0];
    if (gangRow) return { crewId: `family:${gangRow.id}`, scope: 'family', name: String(gangRow.name) };
    if (scopeChoice === 'family') throw new GameError('no_family', 'Join a family before opening a family-scoped operation.');
  }
  return { crewId: `solo:${ch.account_id}`, scope: 'solo', name: ch.name };
}

async function isAccountInOperationGroup(db: Queryable, opCrewId: string, accountId: string): Promise<boolean> {
  if (opCrewId === `solo:${accountId}`) return true;
  if (opCrewId.startsWith('solo:')) return false;
  if (opCrewId.startsWith('family:')) {
    const gangId = opCrewId.slice('family:'.length);
    return Boolean((await db.query(
      `SELECT 1 FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1 AND c.account_id=$2
        LIMIT 1`,
      [gangId, accountId],
    )).rows[0]);
  }
  return Boolean((await db.query(
    'SELECT 1 FROM crew_members WHERE crew_id=$1 AND account_id=$2 LIMIT 1',
    [opCrewId, accountId],
  )).rows[0]);
}

async function isAccountBanned(db: Queryable, accountId: string): Promise<boolean> {
  return Boolean((await db.query(
    `SELECT 1 FROM bans WHERE account_id=$1 AND (until IS NULL OR until > now()) LIMIT 1`,
    [accountId],
  )).rows[0]);
}

async function isOpenerActiveInOperationGroup(db: Queryable, opCrewId: string, openerAccountId: string): Promise<boolean> {
  if (await isAccountBanned(db, openerAccountId)) return false;
  if (!await isAccountInOperationGroup(db, opCrewId, openerAccountId)) return false;
  if (!opCrewId.startsWith('family:') && !opCrewId.startsWith('solo:')) {
    // For crew operations, verify the opener still has a living character.
    const alive = (await db.query(
      'SELECT 1 FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [openerAccountId],
    )).rows[0];
    if (!alive) return false;
  }
  return true;
}

async function isAccountOperationGroupLeader(db: Queryable, opCrewId: string, accountId: string, ch: CharacterRecord | null = null): Promise<boolean> {
  if (opCrewId === `solo:${accountId}`) return true;
  if (opCrewId.startsWith('solo:')) return false;
  if (opCrewId.startsWith('family:')) {
    const gangId = opCrewId.slice('family:'.length);
    const row = ch
      ? (await db.query<{ role: string }>(
          'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2 LIMIT 1',
          [gangId, ch.id],
        )).rows[0]
      : (await db.query<{ role: string }>(
          `SELECT gm.role FROM gang_members gm
             JOIN characters c ON c.id = gm.character_id AND c.alive
            WHERE gm.gang_id=$1 AND c.account_id=$2
            LIMIT 1`,
          [gangId, accountId],
        )).rows[0];
    return row?.role === 'boss' || row?.role === 'underboss';
  }
  return Boolean((await db.query(
    'SELECT 1 FROM crews WHERE id=$1 AND leader_account=$2 LIMIT 1',
    [opCrewId, accountId],
  )).rows[0]);
}

async function operationGroupHasLivingMembers(db: Queryable, opCrewId: string): Promise<boolean> {
  if (opCrewId.startsWith('solo:')) {
    const soloAcct = opCrewId.slice('solo:'.length);
    return Boolean((await db.query(
      'SELECT 1 FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [soloAcct],
    )).rows[0]);
  }
  if (opCrewId.startsWith('family:')) {
    const gangId = opCrewId.slice('family:'.length);
    return Boolean((await db.query(
      `SELECT 1 FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
        WHERE gm.gang_id=$1
        LIMIT 1`,
      [gangId],
    )).rows[0]);
  }
  return Boolean((await db.query(
    `SELECT 1 FROM crew_members cm
       JOIN characters c ON c.account_id = cm.account_id AND c.alive
      WHERE cm.crew_id=$1
      LIMIT 1`,
    [opCrewId],
  )).rows[0]);
}

export const WORLDGRAPH_OP_STALE_MS = 24 * 60 * 60 * 1000;

async function memberCrewIdsOf(db: Queryable, ch: CharacterRecord): Promise<Set<string>> {
  const ids = new Set<string>([`solo:${ch.account_id}`]);
  const crewRows = (await db.query<{ crew_id: string }>('SELECT crew_id FROM crew_members WHERE account_id=$1', [ch.account_id])).rows;
  for (const r of crewRows) ids.add(String(r.crew_id));
  const gangRows = (await db.query<{ gang_id: string }>('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows;
  for (const r of gangRows) ids.add(`family:${r.gang_id}`);
  return ids;
}

interface WorldOpRow {
  id: string;
  graph_id: string;
  graph_version: number;
  operation_node_id: string;
  crew_id: string;
  opened_by_account_id: string;
  status: string;
  close_reason: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  activated_at: string | Date | null;
  completed_at: string | Date | null;
  canceled_at: string | Date | null;
}

interface WorldOpRoleRow {
  role_id: string;
  account_id: string;
  character_id: string;
  character_name?: string | null;
  assigned_at: string | Date;
}

interface WorldOpNodeStateRow {
  node_id: string;
  state: string;
  completed_at: string | Date | null;
}

interface WorldOpContribRow {
  node_id: string;
  role_id: string;
  account_id: string;
  character_id: string;
  contributed_at: string | Date;
}

function resolveOperationDef(graphId: unknown): OperationGraphDef | null {
  const key = safeStr(graphId);
  return Object.hasOwn(OPERATION_GRAPHS, key) ? OPERATION_GRAPHS[key] : null;
}

async function buildOperationSharedBoard(
  db: Queryable,
  op: WorldOpRow,
  accountId: string,
  canActInGroup: boolean,
) {
  const def = resolveOperationDef(op.graph_id);
  const roleRows = (await db.query<WorldOpRoleRow>(
    `SELECT r.role_id, r.account_id, r.character_id, r.assigned_at, c.name AS character_name
       FROM world_operation_roles r
       LEFT JOIN characters c ON c.id = r.character_id
      WHERE r.operation_id=$1
      ORDER BY r.assigned_at ASC`,
    [op.id],
  )).rows;
  const nodeRows = (await db.query<WorldOpNodeStateRow>(
    'SELECT node_id, state, completed_at FROM world_operation_node_state WHERE operation_id=$1',
    [op.id],
  )).rows;
  const contribRows = (await db.query<WorldOpContribRow>(
    'SELECT node_id, role_id, account_id, character_id, contributed_at FROM world_operation_contributions WHERE operation_id=$1 ORDER BY contributed_at ASC',
    [op.id],
  )).rows;

  const roleById = new Map<string, WorldOpRoleRow>(roleRows.map((r) => [String(r.role_id), r]));
  const myRole = roleRows.find((r) => String(r.account_id) === accountId) || null;
  const nodeStateMap = new Map<string, WorldOpNodeStateRow>(nodeRows.map((n) => [String(n.node_id), n]));
  const contribByNode = new Map<string, WorldOpContribRow>(contribRows.map((c) => [String(c.node_id), c]));
  const contribCountByRole = new Map<string, number>();
  for (const c of contribRows) {
    const rid = String(c.role_id);
    contribCountByRole.set(rid, (contribCountByRole.get(rid) || 0) + 1);
  }

  const isLive = op.status === 'forming' || op.status === 'active';
  const isOpener = String(op.opened_by_account_id) === accountId;
  const base = `/v1/worldgraph/operations/${seg(op.id)}`;

  const roles = (def?.roles || []).map((rd) => {
    const assigned = roleById.get(rd.roleId) || null;
    const claimBlocked: Array<Record<string, unknown>> = [];
    if (!isLive) claimBlocked.push({ code: 'operation_closed' });
    if (!canActInGroup) claimBlocked.push({ code: 'no_crew' });
    if (assigned) claimBlocked.push({ code: 'role_filled' });
    if (myRole && myRole.role_id !== rd.roleId) claimBlocked.push({ code: 'role_already_claimed', roleId: myRole.role_id });
    const actions = isLive && !assigned && !myRole && canActInGroup
      ? [issuedAction(
          `op:${op.id}:claim:${rd.roleId}`,
          `Claim ${rd.title}`,
          `${base}/roles/${seg(rd.roleId)}/claim`,
          {},
          claimBlocked,
          `Assigns your account to ${rd.title} for this operation.`,
        )]
      : [];
    return {
      roleId: rd.roleId,
      title: rd.title,
      summary: rd.summary,
      filled: Boolean(assigned),
      mine: assigned ? String(assigned.account_id) === accountId : false,
      holderName: assigned?.character_name || null,
      contributions: contribCountByRole.get(rd.roleId) || 0,
      actions,
      uiActions: actions,
    };
  });

  const nodes = (def?.steps || []).map((step) => {
    const st = nodeStateMap.get(step.id);
    const contrib = contribByNode.get(step.id);
    const done = st?.state === 'completed';
    const reqsMet = step.requires.every((reqId) => nodeStateMap.get(reqId)?.state === 'completed');
    return {
      id: step.id,
      type: 'operation_step',
      title: step.title,
      description: step.description,
      preferredRole: step.preferredRole,
      status: done ? 'completed' : (isLive && reqsMet ? 'available' : 'locked'),
      contributedByRole: contrib ? String(contrib.role_id) : null,
      ...(st?.completed_at ? { completedAt: new Date(st.completed_at).toISOString() } : {}),
    };
  });

  const allStepsDone = (def?.steps || []).length > 0 && (def?.steps || []).every((s) => nodeStateMap.get(s.id)?.state === 'completed');
  const activeRoleAccounts = new Set<string>();
  for (const r of roleRows) {
    if (await isAccountInOperationGroup(db, String(op.crew_id), String(r.account_id))) {
      activeRoleAccounts.add(String(r.account_id));
    }
  }
  const minAccounts = def?.minimumDistinctAccounts || 1;
  const actions: Array<Record<string, unknown>> = [];
  if (op.status === 'active' && allStepsDone && canActInGroup && (Boolean(myRole) || isOpener)) {
    const completeBlocked: Array<Record<string, unknown>> = [];
    if (activeRoleAccounts.size < minAccounts) {
      completeBlocked.push({ code: 'insufficient_crew', required: minAccounts, current: activeRoleAccounts.size });
    }
    actions.push(issuedAction(
      `op:${op.id}:complete`,
      'Complete operation & collect rewards',
      `${base}/complete`,
      {},
      completeBlocked,
      'Closes the completed operation and grants each participating role a Quiet Pier Manifest, +150 respect, and a Hot Loot roll.',
    ));
  }
  let canCancel = false;
  if (isLive) {
    if (canActInGroup) {
      if (isOpener) {
        canCancel = true;
      } else if (await isAccountOperationGroupLeader(db, String(op.crew_id), accountId)) {
        canCancel = true;
      } else if (!(await isOpenerActiveInOperationGroup(db, String(op.crew_id), String(op.opened_by_account_id)))) {
        canCancel = true;
      }
    } else if (isOpener) {
      const hasMembers = await operationGroupHasLivingMembers(db, String(op.crew_id));
      const otherActiveRoles = [...activeRoleAccounts].filter((a) => a !== accountId);
      if (!hasMembers || (op.status === 'forming' && otherActiveRoles.length === 0)) {
        canCancel = true;
      }
    }
  }
  if (canCancel) {
    actions.push(issuedAction(
      `op:${op.id}:cancel`,
      'Cancel operation & release escrow',
      `${base}/cancel`,
      {},
      [],
      'Cancels this operation and returns any escrowed items to their recorded depositors.',
    ));
  }

  return {
    operationId: String(op.id),
    graphId: String(op.graph_id),
    version: Number(op.graph_version || 1),
    operationNodeId: String(op.operation_node_id),
    crewId: String(op.crew_id),
    title: def?.title || String(op.graph_id),
    description: def?.description || '',
    district: def?.district || 'docks',
    status: String(op.status),
    closeReason: op.close_reason || null,
    isOpener,
    myRoleId: myRole ? String(myRole.role_id) : null,
    filledRoleCount: roleRows.length,
    requiredRoleCount: def?.roles.length || 3,
    minimumDistinctAccounts: def?.minimumDistinctAccounts || 1,
    roles,
    nodes,
    progress: {
      completed: nodes.filter((n) => n.status === 'completed').length,
      total: nodes.length,
    },
    actions,
    uiActions: actions,
    createdAt: new Date(op.created_at).toISOString(),
    ...(op.activated_at ? { activatedAt: new Date(op.activated_at).toISOString() } : {}),
    ...(op.completed_at ? { completedAt: new Date(op.completed_at).toISOString() } : {}),
    ...(op.canceled_at ? { canceledAt: new Date(op.canceled_at).toISOString() } : {}),
  };
}

export async function worldGraphOperationsBoard(db: Queryable, accountId: string, ch: CharacterRecord) {
  const group = await resolveOperationGroup(db, ch);
  const memberIds = [...await memberCrewIdsOf(db, ch)];
  const opRows = (await db.query<WorldOpRow>(
    `SELECT DISTINCT o.*
       FROM world_operations o
       LEFT JOIN world_operation_roles r ON r.operation_id = o.id
      WHERE o.crew_id = ANY($1) OR o.opened_by_account_id = $2 OR r.account_id = $2
      ORDER BY o.updated_at DESC
      LIMIT 30`,
    [memberIds, accountId],
  )).rows;

  const memberSet = new Set(memberIds);
  const operations: Array<Record<string, unknown>> = [];
  const recoverableOperations: Array<Record<string, unknown>> = [];

  for (const op of opRows) {
    const inCurrentGroup = memberSet.has(String(op.crew_id));
    const board = await buildOperationSharedBoard(db, op, accountId, inCurrentGroup);
    if (inCurrentGroup) {
      operations.push(board);
    } else if (String(op.opened_by_account_id) === accountId && (op.status === 'forming' || op.status === 'active')) {
      recoverableOperations.push(board);
    } else {
      operations.push(board);
    }
  }

  const catalog = Object.values(OPERATION_GRAPHS).map((def) => {
    const liveRun = operations.find((o) => o.graphId === def.graphId && (o.status === 'forming' || o.status === 'active')) || null;
    const openAction = issuedAction(
      `op:open:${def.graphId}`,
      `Open ${def.title}`,
      `/v1/worldgraph/operations/${seg(def.graphId)}/open`,
      {},
      liveRun ? [{ code: 'operation_active', operationId: liveRun.operationId }] : [],
      `Opens ${def.title} for ${group.name} (${group.scope}).`,
    );
    return {
      graphId: def.graphId,
      version: def.version,
      operationNodeId: def.operationNodeId,
      title: def.title,
      description: def.description,
      district: def.district,
      minimumDistinctAccounts: def.minimumDistinctAccounts,
      roles: def.roles.map((r) => ({ roleId: r.roleId, title: r.title, summary: r.summary })),
      steps: def.steps.map((s) => ({ id: s.id, title: s.title, preferredRole: s.preferredRole, requires: s.requires })),
      activeOperationId: liveRun ? liveRun.operationId : null,
      available: !liveRun,
      actions: liveRun ? [] : [openAction],
      uiActions: liveRun ? [] : [openAction],
    };
  });

  return {
    group,
    catalog,
    operations,
    recoverableOperations,
  };
}

export async function openWorldGraphOperation(
  client: PoolClientLike,
  accountId: string,
  ch: CharacterRecord,
  graphId: unknown,
  opts: Record<string, unknown> = {},
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot open a crew operation from lockup.' } });
  const def = resolveOperationDef(graphId);
  if (!def) throw new GameError('operation_unavailable', 'No such crew operation package.');
  const requestedRoleId = safeStr(opts?.roleId);
  if (requestedRoleId && !def.roles.some((r) => r.roleId === requestedRoleId)) {
    throw new GameError('bad_role', `Choose one of: ${def.roles.map((r) => r.roleId).join(', ')}.`);
  }
  const group = await resolveOperationGroup(client, ch, opts?.scope);
  if (def.minimumDistinctAccounts > 1 && group.scope === 'solo') {
    throw new GameError('no_crew', `Join a crew or family before opening ${def.title} (requires ${def.minimumDistinctAccounts} consenting accounts).`);
  }
  if (def.district && ch.loc !== def.district) {
    throw new GameError('location', `Travel to ${districtName(def.district)} to open ${def.title}.`, { district: def.district });
  }

  // R3-H4-004: Serialize concurrent operation opens per group/graph to prevent 23505 HTTP 500s
  // on world_operation_identity when no live world_operations row exists yet.
  if (group.scope === 'crew') {
    await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [group.crewId]);
  } else if (group.scope === 'family' && group.crewId.startsWith('family:')) {
    await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [group.crewId.slice('family:'.length)]);
  }
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('wg_op:' || $1::text || ':' || $2::text))",
    [group.crewId, def.graphId],
  );

  const existingLive = (await client.query<WorldOpRow>(
    `SELECT * FROM world_operations
      WHERE crew_id=$1 AND graph_id=$2 AND graph_version=$3 AND status IN ('forming','active')
      ORDER BY created_at DESC LIMIT 1
      FOR UPDATE`,
    [group.crewId, def.graphId, def.version],
  )).rows[0];
  if (existingLive) {
    const board = await buildOperationSharedBoard(client, existingLive, accountId, true);
    return { ok: true, op: 'worldgraph_op_open', operation: board, operationId: board.operationId };
  }

  const prevCount = Number((await client.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM world_operations WHERE crew_id=$1 AND graph_id=$2 AND graph_version=$3`,
    [group.crewId, def.graphId, def.version],
  )).rows[0]?.n || 0);
  const opNodeId = prevCount === 0 ? def.operationNodeId : `${def.operationNodeId}:${prevCount + 1}`;
  const id = crypto.randomUUID();
  let insertedId: string | null = null;
  try {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO world_operations
         (id, graph_id, graph_version, operation_node_id, crew_id, opened_by_account_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'forming')
       ON CONFLICT (crew_id, graph_id, graph_version, operation_node_id) DO NOTHING
       RETURNING id`,
      [id, def.graphId, def.version, opNodeId, group.crewId, accountId],
    );
    insertedId = ins.rows[0]?.id ? String(ins.rows[0].id) : null;
  } catch (err: unknown) {
    if (String((err as { code?: unknown })?.code || '') === '23505') {
      throw new GameError('operation_already_open', 'Another member just opened this crew operation — refresh and try again.');
    }
    throw err;
  }
  if (!insertedId) {
    const winner = (await client.query<WorldOpRow>(
      `SELECT * FROM world_operations
        WHERE crew_id=$1 AND graph_id=$2 AND graph_version=$3 AND status IN ('forming','active')
        ORDER BY created_at DESC LIMIT 1`,
      [group.crewId, def.graphId, def.version],
    )).rows[0];
    if (winner) {
      const board = await buildOperationSharedBoard(client, winner, accountId, true);
      return { ok: true, op: 'worldgraph_op_open', operation: board, operationId: board.operationId };
    }
    throw new GameError('operation_already_open', 'Another member just opened this crew operation — refresh and try again.');
  }
  if (requestedRoleId) {
    await client.query(
      `INSERT INTO world_operation_roles (operation_id, role_id, account_id, character_id)
       VALUES ($1, $2, $3, $4)`,
      [insertedId, requestedRoleId, accountId, ch.id],
    );
  }
  const created = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [insertedId])).rows[0];
  const board = await buildOperationSharedBoard(client, created, accountId, true);
  return { ok: true, op: 'worldgraph_op_open', operation: board, operationId: board.operationId };
}

export async function getWorldGraphOperationBoard(
  db: Queryable,
  accountId: string,
  ch: CharacterRecord,
  operationId: unknown,
) {
  const id = safeStr(operationId);
  if (!id) return null;
  const op = (await db.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [id])).rows[0];
  if (!op) return null;
  const memberIds = await memberCrewIdsOf(db, ch);
  const inGroup = memberIds.has(String(op.crew_id));
  const isOpener = String(op.opened_by_account_id) === accountId;
  const hasRole = Boolean((await db.query(
    'SELECT 1 FROM world_operation_roles WHERE operation_id=$1 AND account_id=$2 LIMIT 1',
    [op.id, accountId],
  )).rows[0]);
  if (!inGroup && !isOpener && !hasRole) return null;
  return buildOperationSharedBoard(db, op, accountId, inGroup);
}

export async function getWorldGraphOperationRoleView(
  db: Queryable,
  accountId: string,
  operationId: unknown,
  ch: CharacterRecord | null = null,
) {
  const id = safeStr(operationId);
  if (!id) return null;
  const op = (await db.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [id])).rows[0];
  if (!op) return null;
  const inGroup = ch
    ? (await memberCrewIdsOf(db, ch)).has(String(op.crew_id))
    : await isAccountInOperationGroup(db, String(op.crew_id), accountId);
  if (!inGroup) return null;
  const roleRow = (await db.query<WorldOpRoleRow>(
    'SELECT role_id, account_id, character_id, assigned_at FROM world_operation_roles WHERE operation_id=$1 AND account_id=$2',
    [op.id, accountId],
  )).rows[0];
  if (!roleRow) return null;
  const def = resolveOperationDef(op.graph_id);
  if (!def) return null;
  const roleDef = def.roles.find((r) => r.roleId === roleRow.role_id);
  if (!roleDef) return null;

  const allRoles = (await db.query<{ role_id: string; account_id: string }>(
    'SELECT role_id, account_id FROM world_operation_roles WHERE operation_id=$1',
    [op.id],
  )).rows;
  const claimedRoles = new Set(allRoles.map((r) => String(r.role_id)));
  const nodeRows = (await db.query<WorldOpNodeStateRow>(
    'SELECT node_id, state, completed_at FROM world_operation_node_state WHERE operation_id=$1',
    [op.id],
  )).rows;
  const nodeStateMap = new Map<string, WorldOpNodeStateRow>(nodeRows.map((n) => [String(n.node_id), n]));
  const isLive = op.status === 'forming' || op.status === 'active';
  const base = `/v1/worldgraph/operations/${seg(op.id)}`;

  const nodes = def.steps.map((step) => {
    const st = nodeStateMap.get(step.id);
    const done = st?.state === 'completed';
    const blockedBy: Array<Record<string, unknown>> = [];
    if (!isLive) blockedBy.push({ code: 'operation_closed' });
    for (const reqId of step.requires) {
      if (nodeStateMap.get(reqId)?.state !== 'completed') {
        blockedBy.push({ code: 'graph_dependency', required: reqId });
      }
    }
    const preferredTakenByOther = step.preferredRole !== roleDef.roleId && claimedRoles.has(step.preferredRole);
    if (preferredTakenByOther) {
      blockedBy.push({ code: 'role_required', required: step.preferredRole });
    }
    const canContribute = isLive && !done && blockedBy.length === 0;
    const actions = isLive && !done
      ? [issuedAction(
          `op:${op.id}:step:${step.id}`,
          `Contribute: ${step.title}`,
          `${base}/steps/${seg(step.id)}/contribute`,
          {},
          blockedBy,
          `Advances ${def.title} step "${step.title}" under your ${roleDef.title} role.`,
        )]
      : [];
    const showPrivate = step.preferredRole === roleDef.roleId || !claimedRoles.has(step.preferredRole);
    return {
      id: step.id,
      type: 'operation_step',
      title: step.title,
      description: step.description,
      preferredRole: step.preferredRole,
      status: done ? 'completed' : (canContribute ? 'available' : 'locked'),
      available: canContribute,
      ...(showPrivate ? { privateEvidence: roleDef.privateEvidence } : {}),
      blockedBy,
      actions,
      uiActions: actions,
      ...(st?.completed_at ? { completedAt: new Date(st.completed_at).toISOString() } : {}),
    };
  });

  return {
    operationId: String(op.id),
    graphId: def.graphId,
    title: def.title,
    status: String(op.status),
    role: {
      roleId: roleDef.roleId,
      title: roleDef.title,
      summary: roleDef.summary,
      privateEvidence: [...roleDef.privateEvidence],
      assignedAt: new Date(roleRow.assigned_at).toISOString(),
    },
    privateEvidence: [...roleDef.privateEvidence],
    nodes,
    steps: nodes,
  };
}

export async function claimWorldGraphOperationRole(
  client: PoolClientLike,
  accountId: string,
  ch: CharacterRecord,
  operationId: unknown,
  roleId: unknown,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot claim a crew operation role from lockup.' } });
  const opId = safeStr(operationId);
  const rId = safeStr(roleId);
  const op = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1 FOR UPDATE', [opId])).rows[0];
  if (!op || (op.status !== 'forming' && op.status !== 'active')) {
    throw new GameError('operation_unavailable', 'That crew operation is not accepting role assignments.');
  }
  const memberIds = await memberCrewIdsOf(client, ch);
  if (!memberIds.has(String(op.crew_id))) {
    throw new GameError('operation_unavailable', 'Join the owning crew or family to claim a role on this operation.');
  }
  const def = resolveOperationDef(op.graph_id);
  const roleDef = def?.roles.find((r) => r.roleId === rId) || null;
  if (!def || !roleDef) throw new GameError('bad_role', 'That role does not exist on this operation.');
  if (def.district && ch.loc !== def.district) {
    throw new GameError('location', `Travel to ${districtName(def.district)} to claim a role on ${def.title}.`, { district: def.district });
  }

  const existingAccountRole = (await client.query<{ role_id: string }>(
    'SELECT role_id FROM world_operation_roles WHERE operation_id=$1 AND account_id=$2',
    [op.id, accountId],
  )).rows[0];
  if (existingAccountRole) {
    if (String(existingAccountRole.role_id) === roleDef.roleId) {
      return {
        ok: true,
        op: 'worldgraph_op_claim_role',
        operationId: op.id,
        roleId: roleDef.roleId,
        operation: await buildOperationSharedBoard(client, op, accountId, true),
        roleView: await getWorldGraphOperationRoleView(client, accountId, op.id, ch),
      };
    }
    throw new GameError('role_already_claimed', 'Your account already holds another role in this operation.');
  }

  const taken = (await client.query<{ account_id: string }>(
    'SELECT account_id FROM world_operation_roles WHERE operation_id=$1 AND role_id=$2',
    [op.id, roleDef.roleId],
  )).rows[0];
  if (taken) {
    const holderStillInGroup = await isAccountInOperationGroup(client, String(op.crew_id), String(taken.account_id));
    if (holderStillInGroup) throw new GameError('role_filled', 'That operation role has already been claimed.');
    // Reassign in-place to preserve (operation_id, role_id) FK referenced by world_operation_contributions.
    await client.query(
      `UPDATE world_operation_roles
          SET account_id=$3, character_id=$4, assigned_at=now()
        WHERE operation_id=$1 AND role_id=$2`,
      [op.id, roleDef.roleId, accountId, ch.id],
    );
  } else {
    await client.query(
      `INSERT INTO world_operation_roles (operation_id, role_id, account_id, character_id)
       VALUES ($1, $2, $3, $4)`,
      [op.id, roleDef.roleId, accountId, ch.id],
    );
  }
  await client.query('UPDATE world_operations SET updated_at=now() WHERE id=$1', [op.id]);
  return {
    ok: true,
    op: 'worldgraph_op_claim_role',
    operationId: op.id,
    roleId: roleDef.roleId,
    operation: await buildOperationSharedBoard(client, op, accountId, true),
    roleView: await getWorldGraphOperationRoleView(client, accountId, op.id, ch),
  };
}

const WORLDGRAPH_OP_STEP_ENERGY = 5;

export async function contributeWorldGraphOperationStep(
  client: PoolClientLike,
  accountId: string,
  ch: CharacterRecord,
  operationId: unknown,
  nodeId: unknown,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot contribute to a crew operation from lockup.' } });
  const opId = safeStr(operationId);
  const stepId = safeStr(nodeId);
  const op = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1 FOR UPDATE', [opId])).rows[0];
  if (!op || (op.status !== 'forming' && op.status !== 'active')) {
    throw new GameError('operation_unavailable', 'That crew operation is no longer active.');
  }
  const memberIds = await memberCrewIdsOf(client, ch);
  if (!memberIds.has(String(op.crew_id))) {
    throw new GameError('operation_unavailable', 'You are no longer a member of the crew or family running this operation.');
  }
  const def = resolveOperationDef(op.graph_id);
  const step = def?.steps.find((s) => s.id === stepId) || null;
  if (!def || !step) throw new GameError('operation_step_unavailable', 'No such step on this crew operation.');
  if (def.district && ch.loc !== def.district) {
    throw new GameError('location', `Travel to ${districtName(def.district)} to work ${def.title}.`, { district: def.district });
  }

  const myRole = (await client.query<WorldOpRoleRow>(
    'SELECT role_id, account_id, character_id, assigned_at FROM world_operation_roles WHERE operation_id=$1 AND account_id=$2',
    [op.id, accountId],
  )).rows[0];
  if (!myRole) throw new GameError('role_required', 'Claim an operation role before contributing a step.');

  const existing = (await client.query<{ state: string }>(
    'SELECT state FROM world_operation_node_state WHERE operation_id=$1 AND node_id=$2',
    [op.id, step.id],
  )).rows[0];
  if (existing?.state === 'completed') {
    const freshOp = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [op.id])).rows[0];
    return {
      ok: true,
      op: 'worldgraph_op_contribute',
      operationId: op.id,
      nodeId: step.id,
      roleId: myRole.role_id,
      operation: await buildOperationSharedBoard(client, freshOp, accountId, true),
    };
  }

  for (const reqId of step.requires) {
    const req = (await client.query<{ state: string }>(
      'SELECT state FROM world_operation_node_state WHERE operation_id=$1 AND node_id=$2',
      [op.id, reqId],
    )).rows[0];
    if (req?.state !== 'completed') {
      throw new GameError('operation_step_locked', `Complete "${reqId}" before contributing "${step.id}".`);
    }
  }

  if (step.preferredRole !== myRole.role_id) {
    const preferredHolder = (await client.query<{ account_id: string }>(
      'SELECT account_id FROM world_operation_roles WHERE operation_id=$1 AND role_id=$2',
      [op.id, step.preferredRole],
    )).rows[0];
    if (preferredHolder && await isAccountInOperationGroup(client, String(op.crew_id), String(preferredHolder.account_id))) {
      throw new GameError('role_required', `Only the assigned ${step.preferredRole} can contribute "${step.title}".`);
    }
  }

  if (Number(ch.energy || 0) < WORLDGRAPH_OP_STEP_ENERGY) {
    throw new GameError('energy', `Contributing to "${step.title}" requires ${WORLDGRAPH_OP_STEP_ENERGY} energy.`);
  }
  ch.energy = Number(ch.energy) - WORLDGRAPH_OP_STEP_ENERGY;

  if (op.status === 'forming') {
    await client.query(
      `UPDATE world_operations
          SET status='active', activated_at=COALESCE(activated_at, now()), updated_at=now()
        WHERE id=$1`,
      [op.id],
    );
  } else {
    await client.query('UPDATE world_operations SET updated_at=now() WHERE id=$1', [op.id]);
  }

  await client.query(
    `INSERT INTO world_operation_contributions (operation_id, node_id, role_id, account_id, character_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (operation_id, node_id) DO NOTHING`,
    [op.id, step.id, myRole.role_id, accountId, ch.id],
  );
  await client.query(
    `INSERT INTO world_operation_node_state (operation_id, node_id, state, completed_at, excluded_at)
     VALUES ($1, $2, 'completed', now(), NULL)
     ON CONFLICT (operation_id, node_id) DO UPDATE SET state='completed', completed_at=now(), excluded_at=NULL, updated_at=now()`,
    [op.id, step.id],
  );

  const freshOp = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [op.id])).rows[0];
  return {
    ok: true,
    op: 'worldgraph_op_contribute',
    operationId: op.id,
    nodeId: step.id,
    roleId: myRole.role_id,
    operation: await buildOperationSharedBoard(client, freshOp, accountId, true),
  };
}

export async function completeWorldGraphOperation(
  client: PoolClientLike,
  accountId: string,
  ch: CharacterRecord,
  h: ActionContext,
  operationId: unknown,
  opts: { prelockedCharIds?: ReadonlySet<string> | null } = {},
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot complete a crew operation from lockup.' } });
  const opId = safeStr(operationId);
  const op = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1 FOR UPDATE', [opId])).rows[0];
  if (!op || op.status !== 'active') {
    throw new GameError('operation_unavailable', 'That crew operation is not ready to complete.');
  }
  const memberIds = await memberCrewIdsOf(client, ch);
  if (!memberIds.has(String(op.crew_id))) {
    throw new GameError('operation_unavailable', 'You are no longer a member of the crew or family running this operation.');
  }
  const def = resolveOperationDef(op.graph_id);
  if (!def) throw new GameError('operation_unavailable', 'Unknown crew operation package.');
  if (def.district && ch.loc !== def.district) {
    throw new GameError('location', `Travel to ${districtName(def.district)} to complete ${def.title}.`, { district: def.district });
  }

  const allRoles = (await client.query<WorldOpRoleRow>(
    'SELECT role_id, account_id, character_id, assigned_at FROM world_operation_roles WHERE operation_id=$1 ORDER BY assigned_at ASC',
    [op.id],
  )).rows;
  const activeRoles: WorldOpRoleRow[] = [];
  for (const r of allRoles) {
    if (await isAccountInOperationGroup(client, String(op.crew_id), String(r.account_id))) {
      activeRoles.push(r);
    }
  }
  const isParticipant = activeRoles.some((r) => String(r.account_id) === accountId) || String(op.opened_by_account_id) === accountId;
  if (!isParticipant || activeRoles.length === 0) {
    throw new GameError('operation_unavailable', 'Only a participating role holder or opener can complete this operation.');
  }
  const distinctAccounts = new Set(activeRoles.map((r) => String(r.account_id)));
  if (distinctAccounts.size < def.minimumDistinctAccounts) {
    throw new GameError(
      'insufficient_crew',
      `${def.title} requires at least ${def.minimumDistinctAccounts} distinct consenting crewmates holding roles.`,
    );
  }

  const doneRows = (await client.query<{ node_id: string }>(
    `SELECT node_id FROM world_operation_node_state WHERE operation_id=$1 AND state='completed'`,
    [op.id],
  )).rows;
  const doneSet = new Set(doneRows.map((r) => String(r.node_id)));
  const missing = def.steps.filter((s) => !doneSet.has(s.id));
  if (missing.length > 0) {
    throw new GameError('operation_incomplete', `Complete all staged steps first (missing: ${missing.map((m) => m.id).join(', ')}).`);
  }

  // R2-H4-008: Verify every living participating role holder was pre-locked BEFORE world_operations to avoid AB-BA deadlocks.
  const participantChars = new Map<string, CharacterRecord>();
  for (const r of activeRoles) {
    const pAcctId = String(r.account_id);
    if (pAcctId === accountId) continue;
    const pRow = (await client.query<CharacterRecord>(
      'SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [pAcctId],
    )).rows[0];
    if (pRow) {
      if (opts?.prelockedCharIds && !opts.prelockedCharIds.has(String(pRow.id))) {
        throw new GameError('contention', 'The operation crew shifted while completing — try again.');
      }
      participantChars.set(pAcctId, pRow);
    }
  }

  const today = dayOf();
  const eligibleAccountIds = new Set<string>();
  for (const r of activeRoles) {
    const pAcctId = String(r.account_id);
    if (await takeAccountDailyClaim(client, pAcctId, today, 'worldgraph_op', def.graphId)) {
      eligibleAccountIds.add(pAcctId);
    }
  }
  if (eligibleAccountIds.size === 0) {
    throw new GameError('daily_cap', `All participating crewmates have already completed ${def.title} today — come back tomorrow.`);
  }

  await client.query(
    `UPDATE world_operations
        SET status='completed', completed_at=now(), close_reason='completed', updated_at=now()
      WHERE id=$1`,
    [op.id],
  );

  const rewards: Array<Record<string, unknown>> = [];
  let callerRespect = 0;
  for (const r of activeRoles) {
    const pAcctId = String(r.account_id);
    const eligible = eligibleAccountIds.has(pAcctId);
    let targetCharId = String(r.character_id);
    let grantedRespect = 0;
    let minted: Record<string, unknown> | null = null;
    let hotLootRoll: Record<string, unknown> | null = null;

    if (eligible) {
      minted = await mintItem(client, { scope: 'account', id: pAcctId }, 'item:quiet_pier_manifest') as unknown as Record<string, unknown>;
      if (pAcctId === accountId) {
        // D3-007: Match caller by accountId so an heir inheriting a dead/retired ancestor's role gets full rewards.
        targetCharId = String(ch.id);
        gainRespect(h, ch, 150);
        grantedRespect = 150;
        callerRespect = 150;
        try {
          hotLootRoll = await rollActivityHotLoot(client, h, ch, {
            source: 'worldgraph_op',
            dropChance: 0.45,
            pityDelta: 2,
            minTier: 'uncommon',
            isHuman: !h?.acct?.agent_flag,
          }) as Record<string, unknown>;
        } catch { /* non-blocking */ }
      } else {
        // D3-007: Resolve current living character (heir) for the participating account rather than stale role.character_id.
        const pRow = participantChars.get(pAcctId) || (await client.query<CharacterRecord>(
          'SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1',
          [pAcctId],
        )).rows[0];
        if (pRow) {
          if (opts?.prelockedCharIds && !opts.prelockedCharIds.has(String(pRow.id))) {
            throw new GameError('contention', 'The operation crew shifted while completing — try again.');
          }
          targetCharId = String(pRow.id);
          const updatedP = (await client.query<CharacterRecord>(
            'UPDATE characters SET respect = respect + 150 WHERE id=$1 AND alive RETURNING id, respect, alive',
            [pRow.id],
          )).rows[0];
          if (updatedP) await recordDeedBenefitEligibility(client, updatedP);
          grantedRespect = 150;
          const acctRow = (await client.query<{ agent_flag: boolean }>(
            'SELECT COALESCE(agent_flag, false) AS agent_flag FROM account_persistent WHERE account_id=$1',
            [pAcctId],
          )).rows[0];
          try {
            hotLootRoll = await rollActivityHotLoot(client, null, pRow, {
              source: 'worldgraph_op',
              dropChance: 0.45,
              pityDelta: 2,
              minTier: 'uncommon',
              isHuman: !acctRow?.agent_flag,
            }) as Record<string, unknown>;
          } catch { /* non-blocking */ }
          await notify(client, pRow.id, 'worldgraph_op_complete', {
            operationId: op.id,
            title: def.title,
            roleId: r.role_id,
            respect: 150,
            itemTemplateId: 'item:quiet_pier_manifest',
            itemId: minted.id,
          });
        }
      }
      if (targetCharId !== String(r.character_id)) {
        await client.query(
          'UPDATE world_operation_roles SET character_id=$3 WHERE operation_id=$1 AND role_id=$2',
          [op.id, r.role_id, targetCharId],
        );
      }
    }
    rewards.push({
      accountId: pAcctId,
      characterId: targetCharId,
      roleId: r.role_id,
      respect: grantedRespect,
      ...(minted ? { item: minted } : { dailyCapped: true }),
      ...(hotLootRoll ? { hotLoot: hotLootRoll } : {}),
    });
  }

  const freshOp = (await client.query<WorldOpRow>('SELECT * FROM world_operations WHERE id=$1', [op.id])).rows[0];
  return {
    ok: true,
    op: 'worldgraph_op_complete',
    operationId: op.id,
    title: def.title,
    respect: callerRespect,
    rewards,
    operation: await buildOperationSharedBoard(client, freshOp, accountId, true),
  };
}

async function releaseOperationEscrowOnCancel(
  client: PoolClientLike,
  opId: string,
  fallbackAccountId: string,
  prelockedCharIds: ReadonlySet<string> | null = null,
) {
  const escrows = (await client.query<{
    item_id: string;
    depositor_scope: string;
    depositor_id: string;
    template_id: string;
  }>(
    `SELECT e.item_id, e.depositor_scope, e.depositor_id, i.template_id
       FROM operation_escrow e
       JOIN item_instances i ON i.id = e.item_id
      WHERE e.operation_id=$1
      ORDER BY e.item_id ASC
      FOR UPDATE`,
    [opId],
  )).rows;
  if (prelockedCharIds) {
    for (const esc of escrows) {
      if (esc.depositor_scope === 'character' && !prelockedCharIds.has(String(esc.depositor_id))) {
        throw new GameError('contention', 'Operation escrow shifted while cancelling — try again.');
      }
    }
  }
  const releasedItems: Array<{ id: string; templateId: string; ownerScope: 'account' | 'character'; ownerId: string }> = [];
  for (const esc of escrows) {
    let toScope: 'account' | 'character' = esc.depositor_scope === 'character' ? 'character' : 'account';
    let toId = String(esc.depositor_id);
    if (toScope === 'character') {
      const depRow = (await client.query<{ account_id: string; alive: boolean }>(
        prelockedCharIds
          ? 'SELECT account_id, alive FROM characters WHERE id=$1'
          : 'SELECT account_id, alive FROM characters WHERE id=$1 FOR SHARE',
        [toId],
      )).rows[0];
      if (!depRow || !depRow.alive) {
        toScope = 'account';
        toId = String(depRow?.account_id || fallbackAccountId);
      }
    }
    await client.query('DELETE FROM operation_escrow WHERE item_id=$1 AND operation_id=$2', [esc.item_id, opId]);
    await client.query(
      `UPDATE item_instances
          SET owner_scope=$2, owner_id=$3, state='active', updated_at=now()
        WHERE id=$1 AND owner_scope='operation' AND owner_id=$4 AND state='escrowed'`,
      [esc.item_id, toScope, toId, opId],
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
       VALUES ($1, 'released:0', 'released', 'used_in_operation', $2, $3, 'standard',
               'operation', $4, $5, $6, 'cancel_operation_escrow', $7)`,
      [eventId, esc.item_id, esc.template_id, opId, toScope, toId, guardKey],
    );
    releasedItems.push({ id: String(esc.item_id), templateId: String(esc.template_id), ownerScope: toScope, ownerId: toId });
  }
  return releasedItems;
}

export async function cancelWorldGraphOperation(
  client: PoolClientLike,
  accountId: string,
  operationId: unknown,
  ch: CharacterRecord | null = null,
  opts: { prelockedCharIds?: ReadonlySet<string> | null; systemSweep?: boolean; closeReason?: string; hasDeadEscrow?: boolean } = {},
) {
  const opId = safeStr(operationId);
  const op = (await client.query<WorldOpRow>(
    `SELECT * FROM world_operations
      WHERE id=$1 AND status IN ('forming','active')
      FOR UPDATE`,
    [opId],
  )).rows[0];
  if (!op) {
    throw new GameError('operation_unavailable', 'That crew operation is no longer active or forming.');
  }
  const opCrewId = String(op.crew_id);
  const isOpener = String(op.opened_by_account_id) === accountId;
  let authorized = Boolean(opts?.systemSweep);
  if (!authorized) {
    if (ch) {
      const memberIds = await memberCrewIdsOf(client, ch);
      const inGroup = memberIds.has(opCrewId);
      if (inGroup) {
        if (isOpener) {
          authorized = true;
        } else if (await isAccountOperationGroupLeader(client, opCrewId, accountId, ch)) {
          authorized = true;
        } else if (!(await isOpenerActiveInOperationGroup(client, opCrewId, String(op.opened_by_account_id)))) {
          authorized = true;
        }
      } else if (isOpener) {
        const groupHasMembers = await operationGroupHasLivingMembers(client, opCrewId);
        const roleRows = (await client.query<{ account_id: string }>(
          'SELECT account_id FROM world_operation_roles WHERE operation_id=$1',
          [op.id],
        )).rows;
        let otherActiveRoles = 0;
        for (const r of roleRows) {
          const rAcct = String(r.account_id);
          if (rAcct !== accountId && await isAccountInOperationGroup(client, opCrewId, rAcct)) {
            otherActiveRoles++;
          }
        }
        const stale = Date.now() - new Date(op.updated_at).getTime() >= WORLDGRAPH_OP_STALE_MS;
        if (!groupHasMembers || stale || (op.status === 'forming' && otherActiveRoles === 0)) {
          authorized = true;
        }
      }
    }
    if (!authorized && (!ch || opts?.hasDeadEscrow)) {
      // Dead-character historical escrow recovery fallback: opener can always recover their dead
      // character's escrow; a non-opener dead-escrow depositor can recover once stale or opener departed.
      if (isOpener) {
        authorized = true;
      } else if (opts?.hasDeadEscrow) {
        const stale = Date.now() - new Date(op.updated_at).getTime() >= WORLDGRAPH_OP_STALE_MS;
        const openerActive = await isOpenerActiveInOperationGroup(client, opCrewId, String(op.opened_by_account_id));
        if (stale || !openerActive) {
          authorized = true;
        }
      }
    }
  }
  if (!authorized) {
    throw new GameError('operation_unavailable', 'Only the operation opener, crew/family leader, or a remaining member after the opener departs can cancel this operation.');
  }
  await client.query(
    `UPDATE world_operations
        SET status='canceled', canceled_at=now(), close_reason='canceled', updated_at=now()
      WHERE id=$1`,
    [opId],
  );
  const releasedItems = await releaseOperationEscrowOnCancel(
    client,
    opId,
    String(op.opened_by_account_id || accountId),
    opts?.prelockedCharIds || null,
  );
  return {
    ok: true,
    op: 'worldgraph_op_cancel',
    operationId: opId,
    status: 'canceled',
    ...(opts?.systemSweep ? { expired: true } : {}),
    ...(releasedItems.length ? { releasedItems } : {}),
  };
}

export async function sweepStaleWorldGraphOperations(
  pool: DbPool,
  ttlMs = WORLDGRAPH_OP_STALE_MS,
): Promise<{ swept: number; releasedItems: number }> {
  const cutoff = new Date(Date.now() - Math.max(60_000, Math.floor(ttlMs)));
  const staleOps = (await pool.query<{ id: string; opened_by_account_id: string }>(
    `SELECT id, opened_by_account_id
       FROM world_operations
      WHERE status IN ('forming','active') AND updated_at <= $1
      ORDER BY updated_at ASC
      LIMIT 50`,
    [cutoff],
  )).rows;
  let swept = 0;
  let releasedItems = 0;
  for (const row of staleOps) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const escChars = (await client.query<{ depositor_id: string }>(
        `SELECT DISTINCT depositor_id
           FROM operation_escrow
          WHERE operation_id=$1 AND depositor_scope='character'`,
        [row.id],
      )).rows;
      const charIds = [...new Set(escChars.map((r) => String(r.depositor_id)).filter(Boolean))].sort();
      for (const cid of charIds) {
        await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      }
      const prelockedCharIds = new Set(charIds);
      const stillStale = (await client.query<{ id: string }>(
        `SELECT id FROM world_operations WHERE id=$1 AND status IN ('forming','active') AND updated_at <= $2 FOR UPDATE`,
        [row.id, cutoff],
      )).rows[0];
      if (!stillStale) {
        await client.query('COMMIT');
        continue;
      }
      const res = await cancelWorldGraphOperation(client, String(row.opened_by_account_id), row.id, null, {
        prelockedCharIds,
        systemSweep: true,
      });
      await client.query('COMMIT');
      swept++;
      releasedItems += Array.isArray(res.releasedItems) ? res.releasedItems.length : 0;
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => {});
      if (!(e instanceof GameError && e.code === 'contention')) {
        console.error('[sweepStaleWorldGraphOperations]', row.id, (e as Error)?.message || e);
      }
    } finally {
      client.release();
    }
  }
  return { swept, releasedItems };
}

export async function cityOpportunitiesBoard(db: Queryable, ch: CharacterRecord, acct: Record<string, unknown> | null, owned: OwnedState) {
  const accountId = String(ch.account_id || acct?.account_id || '');
  const rawAccountInv = await inventoryBoard(db, { scope: 'account', id: accountId });
  const rawCharInv = await inventoryBoard(db, { scope: 'character', id: String(ch.id) });
  const mysteries = await mysteryCatalogForCharacter(db, accountId, ch);
  const { heirloomCarId, homeWorkbenchDistrict, homeBonuses, lockedCarIds } = await loadWorkbenchAndCarLocks(
    db,
    accountId,
    (owned?.cars || []) as ReadonlyArray<{ id?: unknown }>,
  );
  const recipes = recipeCatalogView(ch, owned, rawAccountInv, heirloomCarId, {
    homeWorkbenchDistrict,
    lockedCarIds,
  });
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
    homeBonuses,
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

export interface HomeFurnishingMeta {
  readonly id: string;
  readonly name: string;
  readonly bonusKey: string;
  readonly value: number;
  readonly summary: string;
}

export const HOME_FURNISHING_BONUSES: Readonly<Record<string, HomeFurnishingMeta>> = Object.freeze({
  cipher_desk: {
    id: 'cipher_desk',
    name: 'Cipher Desk',
    bonusKey: 'crimePuzzleClarity',
    value: 0.02,
    summary: '+2% crime puzzle clarity',
  },
  workbench: {
    id: 'workbench',
    name: 'Tool Workbench',
    bonusKey: 'homeCrafting',
    value: 1,
    summary: 'Unlocks home workbench crafting in your deed district',
  },
  wall_safe: {
    id: 'wall_safe',
    name: 'Recessed Wall Safe',
    bonusKey: 'storageSlots',
    value: 3,
    summary: '+3 stored item slots (6 total)',
  },
  liquor_cabinet: {
    id: 'liquor_cabinet',
    name: 'Liquor Cabinet',
    bonusKey: 'guestSolveEnergy',
    value: 4,
    summary: '+4 energy on guest puzzle solve',
  },
  map_table: {
    id: 'map_table',
    name: 'District Map Table',
    bonusKey: 'heistPrep',
    value: 0.01,
    summary: '+1% heist prep bonus',
  },
  trophy_case: {
    id: 'trophy_case',
    name: 'Trophy Case',
    bonusKey: 'solveRespect',
    value: 25,
    summary: '+25 respect for host & guest on puzzle solve',
  },
});

export interface HomeFurnishingBonuses {
  readonly crimePuzzleClarityBonus: number;
  readonly homeWorkbenchUnlocked: boolean;
  readonly homeDistrict: string | null;
  readonly storageCapacity: number;
  readonly extraStorageSlots: number;
  readonly heistPrepBonus: number;
  readonly guestSolveEnergyBonus: number;
  readonly solveRespectBonus: number;
  readonly activeFurnishings: readonly string[];
}

const BASE_HOME_STORAGE_SLOTS = 3;

export function computeHomeRoomBonuses(
  furnishings: readonly string[],
  homeDistrict: string | null = null,
): HomeFurnishingBonuses {
  const set = new Set(furnishings);
  const extraStorageSlots = set.has('wall_safe') ? 3 : 0;
  return {
    crimePuzzleClarityBonus: set.has('cipher_desk') ? 0.02 : 0,
    homeWorkbenchUnlocked: set.has('workbench'),
    homeDistrict,
    storageCapacity: BASE_HOME_STORAGE_SLOTS + extraStorageSlots,
    extraStorageSlots,
    heistPrepBonus: set.has('map_table') ? 0.01 : 0,
    guestSolveEnergyBonus: set.has('liquor_cabinet') ? 4 : 0,
    solveRespectBonus: set.has('trophy_case') ? 25 : 0,
    activeFurnishings: HOME_FURNISHINGS.filter((id) => set.has(id)),
  };
}

export async function homeFurnishingBonusesOf(
  db: DbPool | PoolClientLike | Queryable,
  accountId: string,
): Promise<HomeFurnishingBonuses> {
  const acctId = safeStr(accountId);
  if (!acctId) return computeHomeRoomBonuses([], null);
  const row = (await db.query<{ district: string; layout_json: unknown }>(
    `SELECT sd.district, r.layout_json
       FROM street_deeds sd
       JOIN city_home_rooms r
         ON r.home_key = sd.name_lc AND r.authority_token = sd.home_authority_token
      WHERE sd.account_id=$1 AND sd.onchain_token_id IS NULL
      ORDER BY sd.claimed_at ASC
      LIMIT 1`,
    [acctId],
  )).rows[0];
  if (!row) return computeHomeRoomBonuses([], null);
  return computeHomeRoomBonuses(safeParseFurnishings(row.layout_json), String(row.district));
}

export interface DeedFootprintBonus {
  readonly ownsDeed: boolean;
  readonly buildingLevel: number;
  readonly scrutinyMult: number;
  readonly upkeepMult: number;
  readonly homePrepBonus: number;
  readonly extraStorageSlots: number;
}

export function computeDeedFootprint(ownsDeed: boolean, buildingLevelRaw = 0): DeedFootprintBonus {
  if (!ownsDeed) {
    return {
      ownsDeed: false,
      buildingLevel: 0,
      scrutinyMult: 1,
      upkeepMult: 1,
      homePrepBonus: 0,
      extraStorageSlots: 0,
    };
  }
  const buildingLevel = Math.max(0, Math.min(5, Math.floor(Number(buildingLevelRaw || 0))));
  return {
    ownsDeed: true,
    buildingLevel,
    scrutinyMult: Math.round((0.96 - buildingLevel * 0.02) * 10000) / 10000,
    upkeepMult: Math.round((0.97 - buildingLevel * 0.015) * 10000) / 10000,
    homePrepBonus: Math.round(buildingLevel * 0.005 * 10000) / 10000,
    extraStorageSlots: buildingLevel >= 5 ? 2 : (buildingLevel >= 3 ? 1 : 0),
  };
}

export async function deedFootprintOf(
  db: DbPool | PoolClientLike | Queryable,
  accountId: string,
  districtId: string,
): Promise<DeedFootprintBonus> {
  const acctId = safeStr(accountId);
  const dist = safeStr(districtId);
  if (!acctId || !dist) return computeDeedFootprint(false, 0);
  const row = (await db.query<{ owns: boolean; lvl: string | number }>(
    `SELECT COUNT(sd.name)::int > 0 AS owns,
            COALESCE(MAX(du.level), 0)::int AS lvl
       FROM street_deeds sd
       LEFT JOIN deed_upgrades du ON du.deed_name = sd.name
      WHERE sd.account_id=$1 AND sd.district=$2 AND sd.onchain_token_id IS NULL`,
    [acctId, dist],
  )).rows[0];
  return computeDeedFootprint(Boolean(row?.owns), Number(row?.lvl || 0));
}

export interface ActiveHomePrepBuff {
  readonly active: boolean;
  readonly activityId: string | null;
  readonly puzzleId: string | null;
  readonly expiresAt: string | null;
  readonly remainingSeconds: number;
  readonly crimeOddsBonus: number;
  readonly heistOddsBonus: number;
  readonly crimePuzzleClarityBonus: number;
  readonly deedBuildingLevel: number;
  readonly deedPrepBonus: number;
  readonly furnishings: readonly string[];
}

const NEUTRAL_HOME_PREP_BUFF: ActiveHomePrepBuff = Object.freeze({
  active: false,
  activityId: null,
  puzzleId: null,
  expiresAt: null,
  remainingSeconds: 0,
  crimeOddsBonus: 0,
  heistOddsBonus: 0,
  crimePuzzleClarityBonus: 0,
  deedBuildingLevel: 0,
  deedPrepBonus: 0,
  furnishings: [],
});

export interface HomePrepBuffRow {
  readonly activity_id?: string | null;
  readonly puzzle_id: string;
  readonly expires_at: string | Date;
  readonly activity_layout_json?: unknown;
  readonly layout_json?: unknown;
  readonly home_district?: string | null;
  readonly deed_level?: string | number | null;
  readonly snapshot_props?: string | null;
}

export function computeHomePrepBuffFromRow(
  buff: HomePrepBuffRow | null | undefined,
  compoundSynergy: { active?: boolean; prepCrimeOddsBonus?: number } | null = null,
  nowTs: Date = new Date(),
): ActiveHomePrepBuff {
  if (!buff) return NEUTRAL_HOME_PREP_BUFF;
  const expiresMs = new Date(buff.expires_at).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs <= nowTs.getTime()) return NEUTRAL_HOME_PREP_BUFF;
  let resolvedLevel: number | null = null;
  let snappedFurnishings: string[] | null = null;
  if (buff.snapshot_props) {
    try {
      const parsed = JSON.parse(String(buff.snapshot_props)) as { deedLevel?: unknown; furnishings?: unknown };
      if (typeof parsed?.deedLevel === 'number' && Number.isFinite(parsed.deedLevel)) {
        resolvedLevel = parsed.deedLevel;
      }
      if (Array.isArray(parsed?.furnishings)) {
        snappedFurnishings = safeParseFurnishings(parsed.furnishings);
      }
    } catch { /* fallback to joined columns */ }
  }
  const furnishings = snappedFurnishings ?? safeParseFurnishings(buff.activity_layout_json ?? buff.layout_json);
  const buffBonuses = computeHomeRoomBonuses(furnishings, buff.home_district ? String(buff.home_district) : null);
  const deedLevel = Math.max(0, Math.min(5, Math.floor(Number(resolvedLevel ?? buff.deed_level ?? 0))));
  const deedPrepBonus = computeDeedFootprint(deedLevel > 0, deedLevel).homePrepBonus;
  const crimeOddsBonus = Math.round((0.05 + (compoundSynergy?.active ? Number(compoundSynergy.prepCrimeOddsBonus || 0) : 0) + deedPrepBonus) * 10000) / 10000;
  const heistOddsBonus = Math.round((0.05 + buffBonuses.heistPrepBonus + deedPrepBonus) * 10000) / 10000;
  return {
    active: true,
    activityId: buff.activity_id ? String(buff.activity_id) : null,
    puzzleId: String(buff.puzzle_id || ''),
    expiresAt: new Date(expiresMs).toISOString(),
    remainingSeconds: Math.max(0, Math.ceil((expiresMs - nowTs.getTime()) / 1000)),
    crimeOddsBonus,
    heistOddsBonus,
    crimePuzzleClarityBonus: buffBonuses.crimePuzzleClarityBonus,
    deedBuildingLevel: deedLevel,
    deedPrepBonus,
    furnishings,
  };
}

export async function activeHomePrepBuffOf(
  db: DbPool | PoolClientLike | Queryable,
  characterId: string,
  accountId?: string | null,
  nowTs: Date = new Date(),
): Promise<ActiveHomePrepBuff> {
  const cid = safeStr(characterId);
  if (!cid) return NEUTRAL_HOME_PREP_BUFF;
  const buff = (await db.query<HomePrepBuffRow>(
    `SELECT b.activity_id, b.puzzle_id, b.expires_at,
            a.layout_json AS activity_layout_json,
            sd.district AS home_district,
            COALESCE((
              SELECT MAX(du.level)
                FROM deed_upgrades du
               WHERE du.deed_name = sd.name
            ), 0)::int AS deed_level,
            t.props AS snapshot_props
       FROM city_home_prep_buffs b
       JOIN city_home_activities a ON a.id = b.activity_id
       JOIN street_deeds sd
         ON sd.name_lc = a.home_key
        AND sd.home_authority_token = a.authority_token
        AND sd.onchain_token_id IS NULL
       LEFT JOIN telemetry t ON t.id = ('home_prep_snap:' || b.character_id || ':' || b.activity_id)
      WHERE b.character_id=$1 AND b.expires_at > $2
      ORDER BY b.created_at DESC
      LIMIT 1`,
    [cid, nowTs],
  )).rows[0];
  if (!buff) return NEUTRAL_HOME_PREP_BUFF;
  const compoundSynergy = accountId ? await compoundSynergyOf(db, accountId) : null;
  return computeHomePrepBuffFromRow(buff, compoundSynergy, nowTs);
}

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

function normalizeHomeAnswer(raw: unknown) {
  return safeStr(raw).toLowerCase().replace(/\s+/g, ' ');
}

function safeParseFurnishings(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string');
  try {
    const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function getHomeInterior(pool: Queryable, ch: CharacterRecord, rawHomeKey?: unknown) {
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
      if (other.account_id === ch.account_id) {
        deed = other;
      } else if (invited) {
        if (String(ch.loc) !== String(other.district)) {
          throw new GameError('location', `Travel to ${other.district} to visit ${other.name}.`, { district: other.district });
        }
        deed = other;
      }
    }
  }
  const mine = Boolean(deed && deed.account_id === ch.account_id);
  const room = deed?.home_authority_token
    ? (await pool.query(
        'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2',
        [deed.name_lc, deed.home_authority_token],
      )).rows[0] || null
    : null;
  const roomFurnishings = room ? safeParseFurnishings(room.layout_json) : [];
  const roomBonuses = room ? computeHomeRoomBonuses(roomFurnishings, String(deed.district)) : null;
  const storedRows = (room && mine)
    ? (await pool.query<{ id: string; template_id: string; state: string; created_at: Date }>(
        `SELECT id, template_id, state, created_at
           FROM item_instances
          WHERE owner_scope='account' AND owner_id=$1 AND state='stored'
          ORDER BY created_at DESC
          LIMIT 30`,
        [ch.account_id],
      )).rows
    : [];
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
  const buff = await activeHomePrepBuffOf(pool, String(ch.id), String(ch.account_id || ''));
  const compoundSynergy = await compoundSynergyOf(pool, ch.account_id);
  const deedFootprint = deed && mine
    ? await deedFootprintOf(pool, String(ch.account_id), String(deed.district))
    : computeDeedFootprint(false, 0);
  const extraStorageSlots = (mine && compoundSynergy.active ? compoundSynergy.extraStorageSlots : 0)
    + (mine ? deedFootprint.extraStorageSlots : 0);
  return {
    district: ch.loc,
    compoundSynergy,
    deedFootprint,
    home: deed ? {
      key: deed.name_lc,
      name: deed.name,
      district: deed.district,
      activated: Boolean(room),
      mine,
      buildingLevel: deedFootprint.buildingLevel,
      ownerName: mine ? ch.name : (deed.owner_name || 'Deed Holder'),
    } : null,
    deed: deed ? { name: deed.name, homeKey: deed.name_lc, district: deed.district, activated: Boolean(room), mine, buildingLevel: deedFootprint.buildingLevel } : null,
    room: room && roomBonuses ? {
      homeKey: room.home_key,
      district: deed.district,
      furnishings: roomFurnishings,
      bonuses: roomBonuses,
      storageCapacity: roomBonuses.storageCapacity + extraStorageSlots,
      compoundStorageBonus: mine && compoundSynergy.active ? compoundSynergy.extraStorageSlots : 0,
      deedStorageBonus: mine ? deedFootprint.extraStorageSlots : 0,
      ...(mine ? {
        storedCount: storedRows.length,
        storedItems: storedRows.map((r) => ({
          id: r.id,
          templateId: r.template_id,
          title: (Object.hasOwn(ITEM_TEMPLATES, r.template_id) ? ITEM_TEMPLATES[r.template_id]?.title : null) || r.template_id,
          state: r.state,
          createdAt: new Date(r.created_at).toISOString(),
        })),
      } : {}),
      revision: Number(room.revision || 1),
      layoutRevision: Number(room.layout_revision || 1),
    } : null,
    catalog: {
      furnishings: [...HOME_FURNISHINGS],
      furnishingDetails: HOME_FURNISHINGS.map((id) => HOME_FURNISHING_BONUSES[id]),
      puzzles: [...HOME_PUZZLE_IDS],
    },
    openActivities: activities.map((a: Record<string, unknown>) => ({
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
      bonuses: computeHomeRoomBonuses(safeParseFurnishings(a.layout_json), String(a.district)),
      createdAt: new Date(String(a.created_at)).toISOString(),
    })),
    prepBuff: buff.active ? {
      active: true,
      activityId: buff.activityId,
      puzzleId: buff.puzzleId,
      crimeOddsBonus: Number(buff.crimeOddsBonus.toFixed(4)),
      heistOddsBonus: Number(buff.heistOddsBonus.toFixed(4)),
      crimePuzzleClarityBonus: buff.crimePuzzleClarityBonus,
      deedBuildingLevel: buff.deedBuildingLevel,
      deedPrepBonus: buff.deedPrepBonus,
      expiresAt: buff.expiresAt,
      remainingSeconds: buff.remainingSeconds,
    } : null,
  };
}

export async function storeHomeItem(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot access deed room storage from lockup.' } });
  const itemId = safeStr(body?.itemId);
  if (!itemId) throw new GameError('bad_item', 'Choose an account item to store in your deed room.');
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
    throw new GameError('location', `Travel to ${deed.district} to store items in this deed room.`, { district: deed.district });
  }
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const room = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const bonuses = computeHomeRoomBonuses(safeParseFurnishings(room.layout_json), String(deed.district));
  const compoundSynergy = await compoundSynergyOf(client, ch.account_id);
  const deedFootprint = await deedFootprintOf(client, String(ch.account_id), String(deed.district));
  const effectiveStorageCap = bonuses.storageCapacity
    + (compoundSynergy.active ? compoundSynergy.extraStorageSlots : 0)
    + deedFootprint.extraStorageSlots;
  const storedCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM item_instances
      WHERE owner_scope='account' AND owner_id=$1 AND state='stored'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  if (storedCount >= effectiveStorageCap) {
    throw new GameError(
      'home_storage_full',
      `Deed room storage is full (${storedCount}/${effectiveStorageCap}). Place a wall_safe, link an Estate Vault/Staff, or retrieve an item first.`,
    );
  }
  const item = await storeAccountItem(client, String(ch.account_id), itemId);
  return {
    ok: true,
    op: 'city_home_store',
    homeKey: String(room.home_key),
    item,
    storedCount: storedCount + 1,
    storageCapacity: effectiveStorageCap,
  };
}

export async function retrieveHomeItem(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
) {
  assertStreetActor(ch, { msgs: { jailed: 'Cannot retrieve stored items from lockup.' } });
  const itemId = safeStr(body?.itemId);
  if (!itemId) throw new GameError('bad_item', 'Choose a stored item to retrieve.');
  const item = await retrieveStoredAccountItem(client, String(ch.account_id), itemId);
  const storedCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM item_instances
      WHERE owner_scope='account' AND owner_id=$1 AND state='stored'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  return {
    ok: true,
    op: 'city_home_retrieve',
    item,
    storedCount,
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
  if (ch.loc !== deed.district) {
    throw new GameError('location', `Travel to ${deed.district} to remodel this deed room.`, { district: deed.district });
  }
  if (!deed.home_authority_token) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const room = (await client.query(
    'SELECT * FROM city_home_rooms WHERE home_key=$1 AND authority_token=$2 FOR UPDATE',
    [deed.name_lc, deed.home_authority_token],
  )).rows[0];
  if (!room) throw new GameError('home_not_activated', 'Activate your deed home interior first.');
  const nextBonuses = computeHomeRoomBonuses(furnishings, String(deed.district));
  const compoundSynergy = await compoundSynergyOf(client, ch.account_id);
  const deedFootprint = await deedFootprintOf(client, String(ch.account_id), String(deed.district));
  const nextStorageCap = nextBonuses.storageCapacity
    + (compoundSynergy.active ? compoundSynergy.extraStorageSlots : 0)
    + deedFootprint.extraStorageSlots;
  const storedCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM item_instances
      WHERE owner_scope='account' AND owner_id=$1 AND state='stored'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  if (storedCount > nextStorageCap) {
    throw new GameError(
      'storage_over_capacity',
      `Retrieve ${storedCount - nextStorageCap} stored item(s) before removing storage furnishings (${storedCount} stored, new capacity ${nextStorageCap}).`,
    );
  }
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
  const hostSynergy = await compoundSynergyOf(client, String(act.host_account_id || ch.account_id));
  const durationMult = hostSynergy.active ? hostSynergy.prepBuffDurationMult : 1;
  const expiresAt = new Date(nowMs + Math.round(6 * 3600 * 1000 * durationMult));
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
  const snapLvlRow = (await client.query<{ deed_level: string | number }>(
    `SELECT COALESCE(MAX(du.level), 0)::int AS deed_level
       FROM street_deeds sd
       LEFT JOIN deed_upgrades du ON du.deed_name = sd.name
      WHERE sd.name_lc=$1 AND sd.home_authority_token=$2 AND sd.onchain_token_id IS NULL`,
    [act.home_key, act.authority_token],
  )).rows[0];
  const snapDeedLevel = Math.max(0, Math.min(5, Math.floor(Number(snapLvlRow?.deed_level || 0))));
  const actFurnishings = safeParseFurnishings(act.layout_json);
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props, at)
     VALUES ($1, $2, 'home_prep_snap', $3, now())
     ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
    [
      `home_prep_snap:${ch.id}:${act.id}`,
      ch.account_id,
      JSON.stringify({ deedLevel: snapDeedLevel, authorityToken: act.authority_token, furnishings: actFurnishings }),
    ],
  );
  const actBonuses = computeHomeRoomBonuses(actFurnishings, String(act.district));
  const today = dayOf();
  // D3-002: Gate guest progression rewards (nerve, energy, trophy_case respect, Hot Loot pity) behind
  // !buffAlreadyActive AND a bounded per-account daily cap (3/day) so re-hosting cannot farm infinite progression.
  const guestRewardEligible = !buffAlreadyActive
    && await takeBoundedAccountDailyClaim(client, String(ch.account_id), today, 'home_puzzle_guest', String(act.id), 3);
  const lvl = levelOf(Number(ch.respect || 0));
  const maxN = h?.owned
    ? nerveCapOf(lvl, h.owned.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned.curator100?.has?.('crimes') ? 2 : 0)
    : Math.max(Number(ch.nerve || 0), nerveCapOf(lvl));
  const nerveBefore = Number(ch.nerve || 0);
  const nextNerve = guestRewardEligible ? Math.max(nerveBefore, Math.min(maxN, nerveBefore + 4)) : nerveBefore;
  const nerveGained = Math.max(0, Math.round(nextNerve - nerveBefore));
  if (nerveGained > 0) {
    ch.nerve = nextNerve;
    await client.query('UPDATE characters SET nerve=$2 WHERE id=$1', [ch.id, nextNerve]);
  }
  let energyGained = 0;
  if (actBonuses.guestSolveEnergyBonus > 0 && guestRewardEligible) {
    const maxE = h?.owned
      ? energyCapOf(lvl, assetEnergyCap(h.owned.assets || []), h.owned.disciplines, ladderFx(h.acct, 'energy'))
      : Math.max(Number(ch.energy || 0), energyCapOf(lvl));
    const energyBefore = Number(ch.energy || 0);
    const nextEnergy = Math.max(energyBefore, Math.min(maxE, energyBefore + actBonuses.guestSolveEnergyBonus));
    energyGained = Math.max(0, Math.round(nextEnergy - energyBefore));
    if (energyGained > 0) {
      ch.energy = nextEnergy;
      await client.query('UPDATE characters SET energy=$2 WHERE id=$1', [ch.id, nextEnergy]);
    }
  }
  let guestRespectGained = 0;
  if (actBonuses.solveRespectBonus > 0 && guestRewardEligible) {
    guestRespectGained = actBonuses.solveRespectBonus;
    if (h) gainRespect(h, ch, guestRespectGained);
    else ch.respect = Number(ch.respect || 0) + guestRespectGained;
    const updatedGuest = (await client.query<CharacterRecord>(
      'UPDATE characters SET respect=$2 WHERE id=$1 AND alive RETURNING id, respect, alive',
      [ch.id, Number(ch.respect)],
    )).rows[0];
    if (updatedGuest) await recordDeedBenefitEligibility(client, updatedGuest);
  }
  const sharpUntil = new Date(Math.max(
    ch.city_drill_sharp_until ? new Date(String(ch.city_drill_sharp_until)).getTime() : 0,
    nowMs + 2 * 3600 * 1000,
  ));
  ch.city_drill_sharp_until = sharpUntil;
  await client.query('UPDATE characters SET city_drill_sharp_until=$2 WHERE id=$1', [ch.id, sharpUntil]);
  let hotLootPity: unknown = null;
  if (guestRewardEligible) {
    try { hotLootPity = await addHotLootPity(client, ch.id, 2, h?.owned); } catch { /* non-blocking */ }
  }
  // Reward the Deed Home Host (100% §10.4 cash-neutral: respect + energy + Hot Loot pity + notification)
  // D3-002 + D3-020 + D3-010: Skip host rewards while host is jailed/hosp/safe/witpro, cap host rewards
  // at 1 payout per guest per day and 2 payouts per day total, and record deed benefit eligibility on L25 crossing.
  let hostReward: Record<string, unknown> | null = null;
  const hostRow = (await client.query<{
    id: string;
    account_id: string;
    respect: string | number;
    energy: string | number;
    jail_until: string | Date | null;
    hosp_until: string | Date | null;
    safe_until: string | Date | null;
    witpro_until: string | Date | null;
  }>(
    'SELECT id, account_id, respect, energy, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 AND alive FOR UPDATE',
    [act.host_character_id],
  )).rows[0];
  const hostUnavailable = !hostRow
    || jailed(hostRow)
    || hospitalized(hostRow)
    || safeHoused(hostRow)
    || witproActive(hostRow);
  const hostRewardEligible = !hostUnavailable
    && await takeAccountDailyClaim(client, String(hostRow.account_id), today, 'home_puzzle_host_guest', String(ch.account_id))
    && await takeBoundedAccountDailyClaim(client, String(hostRow.account_id), today, 'home_puzzle_host', `${act.id}:${ch.account_id}`, 2);
  if (hostRow && hostRewardEligible) {
    const hostRespectGained = 40 + actBonuses.solveRespectBonus;
    const hostDiscRows = (await client.query<{ discipline: string; xp: string | number }>(
      'SELECT discipline, xp FROM character_disciplines WHERE character_id=$1',
      [hostRow.id],
    )).rows;
    const hostDiscMap: Record<string, number> = {};
    for (const r of hostDiscRows) hostDiscMap[r.discipline] = Number(r.xp || 0);
    const hostAssets = (await client.query<{ asset_id: string }>(
      'SELECT asset_id FROM character_assets WHERE character_id=$1',
      [hostRow.id],
    )).rows.map((r) => r.asset_id);
    const hostAcct = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1', [hostRow.account_id])).rows[0] || {};
    const hostLvl = levelOf(Number(hostRow.respect || 0));
    const hostMaxE = Math.max(
      Number(hostRow.energy || 0),
      energyCapOf(hostLvl, assetEnergyCap(hostAssets), hostDiscMap, ladderFx(hostAcct, 'energy')),
    );
    const hostEnergyBefore = Number(hostRow.energy || 0);
    const hostNextEnergy = Math.max(hostEnergyBefore, Math.min(hostMaxE, hostEnergyBefore + 6));
    const hostEnergyGained = Math.max(0, Math.round(hostNextEnergy - hostEnergyBefore));
    const updatedHost = (await client.query<CharacterRecord>(
      'UPDATE characters SET respect = respect + $2, energy = $3 WHERE id=$1 AND alive RETURNING id, respect, alive',
      [hostRow.id, hostRespectGained, hostNextEnergy],
    )).rows[0];
    if (updatedHost) await recordDeedBenefitEligibility(client, updatedHost);
    let hostHotLootPity: unknown = null;
    try { hostHotLootPity = await addHotLootPity(client, hostRow.id, 1); } catch { /* non-blocking */ }
    await notify(client, hostRow.id, 'home_puzzle_host_reward', {
      activityId: act.id,
      puzzleId: act.puzzle_id,
      homeKey: act.home_key,
      guestName: ch.name,
      respectGained: hostRespectGained,
      energyGained: hostEnergyGained,
      hotLootPityAdded: 1,
      trophyCaseBonus: actBonuses.solveRespectBonus,
    });
    hostReward = {
      hostCharacterId: hostRow.id,
      respectGained: hostRespectGained,
      energyGained: hostEnergyGained,
      hotLootPityAdded: 1,
      ...(hostHotLootPity ? { hotLootPity: hostHotLootPity } : {}),
    };
  }
  return {
    ok: true,
    op: 'city_home_solve',
    activityId: act.id,
    puzzleId: act.puzzle_id,
    district: act.district,
    nerveGained,
    ...(energyGained > 0 ? { energyGained } : {}),
    ...(guestRespectGained > 0 ? { respectGained: guestRespectGained } : {}),
    cityDrillSharpUntil: sharpUntil.toISOString(),
    drillSharpUntil: sharpUntil.toISOString(),
    ...(hotLootPity ? { hotLootPity } : {}),
    ...(hostReward ? { hostReward } : {}),
    prepBuffExpiresAt: expiresAt.toISOString(),
  };
}

// ── CITY 1.5 DISTRICT PvE DRILLS, NPC CONTACTS & DEED HOME EXTENSIONS (Wave 23 #62) ──────────────
type DrillIntent = 'heavy_swing' | 'guard_stance' | 'feint_jab' | 'press_advantage';

export interface DistrictDrillDef {
  readonly id: string;
  readonly district: string;
  readonly title: string;
  readonly enemyName: string;
  readonly enemyRole: string;
  readonly styleName: string;
  readonly summary: string;
  readonly enemyHp: number;
  readonly damage: number;
  readonly intentBias: readonly DrillIntent[];
  readonly rewardMaterial: string;
}

export const DISTRICT_DRILLS: readonly DistrictDrillDef[] = Object.freeze([
  {
    id: 'docks-patrol',
    district: 'docks',
    title: 'Pier Nine Watch Spar',
    enemyName: 'Harbor Watchman',
    enemyRole: 'Dockside Patrol',
    styleName: 'Lantern Guard',
    summary: 'Read the patrol lantern feints on the wet timber pier without alerting the port authority.',
    enemyHp: 26,
    damage: 4,
    intentBias: ['guard_stance', 'feint_jab', 'heavy_swing', 'guard_stance'],
    rewardMaterial: 'mat:wire',
  },
  {
    id: 'neon-patrol',
    district: 'neon',
    title: 'Velvet Rope Standoff',
    enemyName: 'Club Doorman',
    enemyRole: 'Neon Mile Bouncer',
    styleName: 'Back-Alley Pressure',
    summary: 'Outmaneuver a veteran door heavy in the alley behind the marquee.',
    enemyHp: 30,
    damage: 5,
    intentBias: ['press_advantage', 'heavy_swing', 'feint_jab', 'press_advantage'],
    rewardMaterial: 'mat:salvage_parts',
  },
  {
    id: 'foundry-patrol',
    district: 'foundry',
    title: 'Slag Yard Test',
    enemyName: 'Foundry Foreman',
    enemyRole: 'Shift Enforcer',
    styleName: 'Iron Haymaker',
    summary: 'Hold your footing in the iron yard against telegraphed wrench swings.',
    enemyHp: 34,
    damage: 6,
    intentBias: ['heavy_swing', 'heavy_swing', 'guard_stance', 'press_advantage'],
    rewardMaterial: 'mat:scrap_steel',
  },
  {
    id: 'brick-patrol',
    district: 'brick',
    title: 'Courtyard Tenement Drill',
    enemyName: 'Brick Ward Runner',
    enemyRole: 'Rooftop Lookout',
    styleName: 'Alleyway Footwork',
    summary: 'Counter quick alleyway feints and talk down the courtyard watch.',
    enemyHp: 24,
    damage: 4,
    intentBias: ['feint_jab', 'feint_jab', 'press_advantage', 'guard_stance'],
    rewardMaterial: 'mat:scrap_steel',
  },
  {
    id: 'canal-patrol',
    district: 'canal',
    title: 'Lockhouse Night Drill',
    enemyName: 'Sluice Keeper',
    enemyRole: 'Canal Guard',
    styleName: 'Sluice Counter',
    summary: 'Navigate tight lockhouse catwalks with disciplined guard and counters.',
    enemyHp: 29,
    damage: 5,
    intentBias: ['guard_stance', 'heavy_swing', 'guard_stance', 'feint_jab'],
    rewardMaterial: 'mat:wire',
  },
  {
    id: 'cathedral-patrol',
    district: 'cathedral',
    title: 'Cloister Bell-Tower Drill',
    enemyName: 'Vestry Steward',
    enemyRole: 'Cathedral Warden',
    styleName: 'Archway Poise',
    summary: 'Match wits and poise beneath the stone arches without breaking silence.',
    enemyHp: 32,
    damage: 5,
    intentBias: ['guard_stance', 'feint_jab', 'press_advantage', 'heavy_swing'],
    rewardMaterial: 'mat:salvage_parts',
  },
]);

const DISTRICT_CONTACTS = Object.freeze([
  { id: 'contact-docks', district: 'docks', name: 'Irene Bell', role: 'Harbor Registry Clerk', graphId: 'district-docks-story' },
  { id: 'contact-neon', district: 'neon', name: 'Nico Bellini', role: 'Neon Mile Fixer', graphId: 'district-neon-story' },
  { id: 'contact-foundry', district: 'foundry', name: 'Marco Ferri', role: 'Foundry Toolmaker', graphId: 'district-foundry-story' },
  { id: 'contact-brick', district: 'brick', name: 'Sal Romano', role: 'Brick Ward Super', graphId: 'district-brick-story' },
  { id: 'contact-canal', district: 'canal', name: 'Clara Voss', role: 'Canal Lockhouse Keeper', graphId: 'district-canal-story' },
  { id: 'contact-cathedral', district: 'cathedral', name: 'Father Anselm', role: 'Cathedral Archivist', graphId: 'district-cathedral-story' },
]);

const ENEMY_INTENTS: readonly DrillIntent[] = Object.freeze(['heavy_swing', 'guard_stance', 'feint_jab', 'press_advantage']);
const DRILL_MOVES = Object.freeze(['strike', 'guard', 'feint', 'negotiate', 'retreat'] as const);

function nextDrillIntent(drillId: string, turn: number): DrillIntent {
  const drill = DISTRICT_DRILLS.find((d) => d.id === drillId);
  const pool = drill?.intentBias.length ? drill.intentBias : ENEMY_INTENTS;
  const hash = crypto.createHash('sha256').update(`${drillId}:${turn}`).digest()[0];
  return pool[hash % pool.length];
}

function intentTelegraph(intent: string): string {
  switch (intent) {
    case 'heavy_swing': return 'Winding up a heavy swing (Guard counters and staggers)';
    case 'guard_stance': return 'Bracing behind a tight guard (Feint breaks stance)';
    case 'feint_jab': return 'Setting up a quick feint (Strike punishes the opening)';
    default: return 'Pressing forward aggressively (Strike or Guard holds the line)';
  }
}

function computeDrillScaling(ch: CharacterRecord, drill: DistrictDrillDef, owned?: OwnedState | null) {
  const lvl = Math.max(1, levelOf(Number(ch.respect || 0)));
  const effMuscle = Number(effectiveStat(ch, 'muscle', owned || undefined, { pvpScale: 1 }) || 0);
  const effCunning = Number(effectiveStat(ch, 'cunning', owned || undefined, { pvpScale: 1 }) || 0);
  const effSpeed = Number(effectiveStat(ch, 'speed', owned || undefined, { pvpScale: 1 }) || 0);
  const avgStat = Math.floor((effMuscle + effCunning + effSpeed) / 3);
  return {
    playerMaxHp: Math.min(72, 30 + Math.floor(lvl * 0.7) + Math.floor(effMuscle * 0.15)),
    playerMaxStamina: Math.min(24, 12 + Math.floor(lvl / 8) + Math.floor(effSpeed / 25)),
    strikeBonus: Math.min(8, Math.floor(lvl / 6) + Math.floor(effMuscle / 20)),
    feintBonus: Math.min(8, Math.floor(lvl / 6) + Math.floor(effCunning / 20)),
    enemyMaxHp: Math.min(80, drill.enemyHp + Math.floor(lvl * 0.85) + Math.floor(avgStat * 0.1)),
    enemyDamage: Math.min(12, drill.damage + Math.floor(lvl / 12)),
  };
}

interface ParsedEncounterModel {
  playerHp: number;
  playerMaxHp: number;
  playerStamina: number;
  playerMaxStamina: number;
  strikeBonus: number;
  feintBonus: number;
  enemyHp: number;
  enemyMaxHp: number;
  enemyDamage: number;
  enemyIntent: string;
  turn: number;
  log: Array<Record<string, unknown>>;
}

function parseEncounterModel(raw: unknown, drill?: DistrictDrillDef): ParsedEncounterModel {
  let m: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    if (parsed && typeof parsed === 'object') m = parsed as Record<string, unknown>;
  } catch { m = {}; }
  return {
    playerHp: Number(m.playerHp ?? 30),
    playerMaxHp: Number(m.playerMaxHp ?? 30),
    playerStamina: Number(m.playerStamina ?? 12),
    playerMaxStamina: Number(m.playerMaxStamina ?? 12),
    strikeBonus: Number(m.strikeBonus ?? 0),
    feintBonus: Number(m.feintBonus ?? 0),
    enemyHp: Number(m.enemyHp ?? drill?.enemyHp ?? 28),
    enemyMaxHp: Number(m.enemyMaxHp ?? drill?.enemyHp ?? 28),
    enemyDamage: Number(m.enemyDamage ?? drill?.damage ?? 4),
    enemyIntent: String(m.enemyIntent || 'heavy_swing'),
    turn: Number(m.turn ?? 1),
    log: Array.isArray(m.log) ? (m.log as Array<Record<string, unknown>>) : [],
  };
}

function formatEncounterRow(row: Record<string, unknown>) {
  const drill = DISTRICT_DRILLS.find((d) => d.id === row.scenario_id) || DISTRICT_DRILLS[0];
  const m = parseEncounterModel(row.model_json, drill);
  const active = row.status === 'active';
  const moves = active
    ? DRILL_MOVES.map((move) => issuedAction(
        `drill:${String(row.id)}:${move}`,
        move === 'strike' ? 'Strike' : move === 'guard' ? 'Guard' : move === 'feint' ? 'Feint' : move === 'negotiate' ? 'Negotiate' : 'Retreat',
        `/v1/city/encounters/${seg(String(row.id))}/act`,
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
    styleName: drill.styleName,
    rewardMaterial: drill.rewardMaterial,
    status: row.status,
    revision: Number(row.revision || 1),
    turn: m.turn,
    player: {
      hp: m.playerHp,
      maxHp: m.playerMaxHp,
      stamina: m.playerStamina,
      maxStamina: m.playerMaxStamina,
      strikeBonus: m.strikeBonus,
      feintBonus: m.feintBonus,
    },
    enemy: {
      hp: m.enemyHp,
      maxHp: m.enemyMaxHp,
      damage: m.enemyDamage,
      intent: m.enemyIntent,
      telegraph: intentTelegraph(m.enemyIntent),
    },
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
  const completedIds = completedRows.map((r: Record<string, unknown>) => String(r.scenario_id));
  const drills = DISTRICT_DRILLS.map((d) => {
    const blockedBy: Array<Record<string, unknown>> = [];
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
    active: activeRow ? formatEncounterRow(activeRow as Record<string, unknown>) : null,
    drills,
    completedIds,
  };
}

export async function startCityEncounter(
  client: PoolClientLike,
  ch: CharacterRecord,
  body: Record<string, unknown>,
  h?: ActionContext,
) {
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
    return { ok: true, encounter: formatEncounterRow(existing as Record<string, unknown>) };
  }
  const id = crypto.randomUUID();
  const intent = nextDrillIntent(drill.id, 1);
  const scaled = computeDrillScaling(ch, drill, h?.owned || null);
  const model = {
    playerHp: scaled.playerMaxHp,
    playerMaxHp: scaled.playerMaxHp,
    playerStamina: scaled.playerMaxStamina,
    playerMaxStamina: scaled.playerMaxStamina,
    strikeBonus: scaled.strikeBonus,
    feintBonus: scaled.feintBonus,
    enemyHp: scaled.enemyMaxHp,
    enemyMaxHp: scaled.enemyMaxHp,
    enemyDamage: scaled.enemyDamage,
    enemyIntent: intent,
    turn: 1,
    log: [{ turn: 0, text: `${drill.enemyName} (${drill.styleName}) squares up in ${drill.district}. ${intentTelegraph(intent)}.` }],
  };
  await client.query(
    `INSERT INTO city_encounters
       (id, owner_character_id, owner_generation, scenario_id, district, revision, status, model_json, completed_at)
     VALUES ($1,$2,$3,$4,$5,1,'active',$6,NULL)`,
    [id, ch.id, gen, drill.id, drill.district, JSON.stringify(model)],
  );
  const row = (await client.query('SELECT * FROM city_encounters WHERE id=$1', [id])).rows[0];
  return { ok: true, encounter: formatEncounterRow(row as Record<string, unknown>) };
}

async function grantDrillMasteryXp(
  client: PoolClientLike,
  h: ActionContext | undefined,
  ch: CharacterRecord,
  trackId: string,
  xp: number,
) {
  const track = MASTERY.TRACKS.find((t: { id: string }) => t.id === trackId);
  if (!track || !(xp > 0)) return null;
  const cur = h?.owned?.mastery
    ? Number(h.owned.mastery[trackId] || 0)
    : Number((await client.query<{ xp: string | number }>(
        'SELECT xp FROM masteries WHERE character_id=$1 AND track_id=$2',
        [ch.id, trackId],
      )).rows[0]?.xp || 0);
  const before = masteryLvlOf(cur);
  const next = Math.round((cur + xp) * 100) / 100;
  const upd = await client.query('UPDATE masteries SET xp=$3 WHERE character_id=$1 AND track_id=$2', [ch.id, trackId, next]);
  if (!upd.rowCount) {
    await client.query('INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3)', [ch.id, trackId, next]);
  }
  if (h?.owned?.mastery) h.owned.mastery[trackId] = next;
  const lu = await client.query('UPDATE mastery_legend SET xp = xp + $3 WHERE account_id=$1 AND track_id=$2', [ch.account_id, trackId, xp]);
  if (!lu.rowCount) {
    await client.query('INSERT INTO mastery_legend (account_id, track_id, xp) VALUES ($1,$2,$3)', [ch.account_id, trackId, xp]);
  }
  const after = masteryLvlOf(next);
  const rank = masteryRankOf(after);
  if (after > before) {
    await notify(client, ch.id, 'mastery_up', { track: trackId, name: track.name, level: after, rank });
  }
  return { trackId, xp, level: after, rank, leveled: after > before };
}

export async function actCityEncounter(
  client: PoolClientLike,
  ch: CharacterRecord,
  encounterId: unknown,
  body: Record<string, unknown>,
  h?: ActionContext,
) {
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
  const drill = DISTRICT_DRILLS.find((d) => d.id === row.scenario_id) || DISTRICT_DRILLS[0];
  const m = parseEncounterModel(row.model_json, drill);
  let pHp = m.playerHp;
  let pStam = m.playerStamina;
  let eHp = m.enemyHp;
  const turn = m.turn;
  const intent = m.enemyIntent;
  const log = [...m.log];
  let status = 'active';
  let note = '';
  const baseEnemyDmg = Math.max(3, m.enemyDamage);

  if (move === 'retreat') {
    status = 'retreated';
    note = 'You stepped out of the drill cleanly. Core health and cash are untouched.';
  } else if (move === 'feint') {
    if (pStam < 3) throw new GameError('stamina', 'Feint requires 3 drill stamina — Guard to recover stamina.');
    pStam -= 3;
    const dmg = (intent === 'guard_stance' ? 12 : 7) + m.feintBonus;
    const incoming = intent === 'heavy_swing' ? baseEnemyDmg + 2 : Math.max(2, baseEnemyDmg - 1);
    eHp = Math.max(0, eHp - dmg);
    pHp = Math.max(0, pHp - incoming);
    note = intent === 'guard_stance'
      ? `Your feint cracked their guard for ${dmg} drill damage (took ${incoming}).`
      : `Quick feint landed for ${dmg} drill damage (took ${incoming}).`;
  } else if (move === 'guard') {
    pStam = Math.min(m.playerMaxStamina, pStam + 4);
    const counter = (intent === 'heavy_swing' ? 9 : 3) + Math.floor(m.strikeBonus / 2);
    const incoming = intent === 'heavy_swing' ? 1 : Math.max(1, Math.floor(baseEnemyDmg / 2));
    eHp = Math.max(0, eHp - counter);
    pHp = Math.max(0, pHp - incoming);
    note = intent === 'heavy_swing'
      ? `Clean parry off the heavy swing — countered for ${counter} drill damage and recovered stamina.`
      : `Held guard (+4 stamina), chipped ${counter} drill damage (took ${incoming}).`;
  } else if (move === 'negotiate') {
    pStam = Math.min(m.playerMaxStamina, pStam + 2);
    const finishThreshold = Math.max(10, Math.round(m.enemyMaxHp * 0.35));
    if (eHp <= finishThreshold) {
      eHp = 0;
      note = 'You talked them down once they were on the back foot — drill settled cleanly.';
    } else {
      const wear = 5 + Math.floor(m.feintBonus / 2);
      const incoming = intent === 'guard_stance' ? 1 : Math.max(2, baseEnemyDmg);
      eHp = Math.max(0, eHp - wear);
      pHp = Math.max(0, pHp - incoming);
      note = `Measured words wore down their resolve (−${wear} enemy composure, took ${incoming}).`;
    }
  } else {
    pStam = Math.max(0, pStam - 2);
    const dmg = (intent === 'feint_jab' || intent === 'press_advantage' ? 10 : intent === 'guard_stance' ? 4 : 8) + m.strikeBonus;
    const incoming = intent === 'heavy_swing' ? baseEnemyDmg + 3 : intent === 'guard_stance' ? Math.max(2, baseEnemyDmg - 1) : baseEnemyDmg;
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
    strikeBonus: m.strikeBonus,
    feintBonus: m.feintBonus,
    enemyHp: eHp,
    enemyMaxHp: m.enemyMaxHp,
    enemyDamage: m.enemyDamage,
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

  let drillRewards: Record<string, unknown> | null = null;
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
      if (h) gainRespect(h, ch, 40);
      else ch.respect = Number(ch.respect || 0) + 40;
      const mastery = await grantDrillMasteryXp(client, h, ch, 'fists', 2);
      await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, drill.rewardMaterial, 1);
      const sharpUntil = new Date(Math.max(
        ch.city_drill_sharp_until ? new Date(String(ch.city_drill_sharp_until)).getTime() : 0,
        Date.now() + 2 * 3600 * 1000,
      ));
      ch.city_drill_sharp_until = sharpUntil;
      await client.query('UPDATE characters SET city_drill_sharp_until=$2 WHERE id=$1', [ch.id, sharpUntil]);
      let hotLootPity: unknown = null;
      try { hotLootPity = await addHotLootPity(client, ch.id, 2, h?.owned); } catch { /* non-blocking */ }
      drillRewards = {
        respectGained: 40,
        masteryTrack: 'fists',
        masteryXp: 2,
        ...(mastery?.leveled ? { masteryLevel: mastery.level, masteryRank: mastery.rank } : {}),
        material: {
          templateId: drill.rewardMaterial,
          title: ITEM_TEMPLATES[drill.rewardMaterial]?.title || drill.rewardMaterial,
          quantity: 1,
        },
        residentFavor: 1,
        cityDrillSharpUntil: sharpUntil.toISOString(),
        drillSharpUntil: sharpUntil.toISOString(),
        ...(hotLootPity ? { hotLootPity } : {}),
      };
    }
  }

  const updated = (await client.query('SELECT * FROM city_encounters WHERE id=$1', [row.id])).rows[0];
  return {
    ok: true,
    encounter: formatEncounterRow(updated as Record<string, unknown>),
    ...(drillRewards ? { rewards: drillRewards } : {}),
  };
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
  const expiredTimed = graph.season === 'timed' && Boolean(graph.endsAt) && Date.parse(String(graph.endsAt)) <= nowMs;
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

export const UNDERWORLD_NPC_BY_DISTRICT: Readonly<Record<string, string>> = Object.freeze({
  docks: 'harbor',
  neon: 'madame',
  foundry: 'armorer',
  brick: 'cornerman',
  canal: 'fixer',
  cathedral: 'doc',
});

export interface DistrictStandingEntry {
  district: string;
  districtName: string;
  isHere: boolean;
  score: number;
  tier: string;
  nextTierAt: number | null;
  residentFavor: number;
  diariesClaimed: number;
  storyCompleted: boolean;
  hasKeepsake: boolean;
  ownsDeed: boolean;
  deedBuildingLevel: number;
  streetFavorsFilled: number;
  underworldNpc: string | null;
  underworldStanding: number;
  underworldTier: number;
  perks: {
    travelDiscountPct: number;
    heatCoolBonusPct: number;
  };
}

const STANDING_TIERS: ReadonlyArray<{ at: number; name: string; travelDiscountPct: number; heatCoolBonusPct: number }> = Object.freeze([
  { at: 85, name: 'Made on the Block', travelDiscountPct: 15, heatCoolBonusPct: 10 },
  { at: 60, name: 'Respected',         travelDiscountPct: 10, heatCoolBonusPct: 7 },
  { at: 35, name: 'Connected',         travelDiscountPct: 6,  heatCoolBonusPct: 4 },
  { at: 15, name: 'Known Face',        travelDiscountPct: 3,  heatCoolBonusPct: 2 },
  { at: 0,  name: 'Stranger',          travelDiscountPct: 0,  heatCoolBonusPct: 0 },
]);

export function standingTierOf(score: number) {
  const s = Math.max(0, Math.min(100, Math.floor(Number(score || 0))));
  for (let i = 0; i < STANDING_TIERS.length; i++) {
    if (s >= STANDING_TIERS[i].at) {
      return {
        tier: STANDING_TIERS[i].name,
        nextTierAt: i > 0 ? STANDING_TIERS[i - 1].at : null,
        travelDiscountPct: STANDING_TIERS[i].travelDiscountPct,
        heatCoolBonusPct: STANDING_TIERS[i].heatCoolBonusPct,
      };
    }
  }
  return { tier: 'Stranger', nextTierAt: 15, travelDiscountPct: 0, heatCoolBonusPct: 0 };
}

function underworldTierFromPts(pts: number): number {
  const n = Math.max(0, Math.floor(Number(pts || 0)));
  if (n >= 100) return 3;
  if (n >= 50) return 2;
  if (n >= 20) return 1;
  return 0;
}

export function computeDistrictStandingEntry(args: {
  district: string;
  isHere: boolean;
  residentFavor: number;
  diariesClaimed: number;
  storyCompleted: boolean;
  hasKeepsake: boolean;
  ownsDeed: boolean;
  deedBuildingLevel: number;
  streetFavorsFilled: number;
  underworldStanding: number;
}): DistrictStandingEntry {
  const id = String(args.district);
  const residentFavor = Math.max(0, Math.min(3, Math.floor(Number(args.residentFavor || 0))));
  const diariesClaimed = Math.max(0, Math.min(4, Math.floor(Number(args.diariesClaimed || 0))));
  const deedBuildingLevel = args.ownsDeed ? Math.max(0, Math.min(5, Math.floor(Number(args.deedBuildingLevel || 0)))) : 0;
  const streetFavorsFilled = Math.max(0, Math.floor(Number(args.streetFavorsFilled || 0)));
  const underworldNpc = UNDERWORLD_NPC_BY_DISTRICT[id] || null;
  const underworldStanding = Math.max(0, Math.floor(Number(args.underworldStanding || 0)));
  const underworldTier = underworldTierFromPts(underworldStanding);
  const underworldScore = underworldTier >= 3 ? 10 : (underworldTier === 2 ? 6 : (underworldTier === 1 ? 3 : 0));

  // Deterministic 0–100 District Standing unifying resident favor, diaries, story arcs, keepsakes, deeds/upgrades, street favors, & Underworld NPC standing.
  const score = Math.min(
    100,
    residentFavor * 10
      + diariesClaimed * 10
      + (args.storyCompleted ? 15 : 0)
      + (args.hasKeepsake ? 5 : 0)
      + (args.ownsDeed ? 10 : 0)
      + deedBuildingLevel * 2
      + Math.min(10, streetFavorsFilled * 2)
      + underworldScore,
  );
  const tierInfo = standingTierOf(score);
  return {
    district: id,
    districtName: districtName(id),
    isHere: Boolean(args.isHere),
    score,
    tier: tierInfo.tier,
    nextTierAt: tierInfo.nextTierAt,
    residentFavor,
    diariesClaimed,
    storyCompleted: Boolean(args.storyCompleted),
    hasKeepsake: Boolean(args.hasKeepsake),
    ownsDeed: Boolean(args.ownsDeed),
    deedBuildingLevel,
    streetFavorsFilled,
    underworldNpc,
    underworldStanding,
    underworldTier,
    perks: {
      travelDiscountPct: tierInfo.travelDiscountPct,
      heatCoolBonusPct: tierInfo.heatCoolBonusPct,
    },
  };
}

export async function districtStandingOf(
  db: Queryable,
  ch: CharacterRecord,
  districtId: string,
): Promise<DistrictStandingEntry> {
  const id = safeStr(districtId) || String(ch.loc || 'docks');
  const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const npcId = UNDERWORLD_NPC_BY_DISTRICT[id] || '';
  const favorsByDistrict = await districtFavorsOf(db, String(ch.id), ownerGen);
  const diaryRes = await db.query<{ n: string | number }>(
    'SELECT COUNT(*)::int AS n FROM account_skill_diaries WHERE account_id=$1 AND district=$2',
    [ch.account_id, id],
  );
  const storyRes = await db.query<{ graph_id: string }>(
    "SELECT graph_id FROM mystery_instances WHERE authority_account_id=$1 AND status='completed' AND graph_id=$2 LIMIT 1",
    [ch.account_id, `district-${id}-story`],
  );
  const keepsakeRes = await db.query<{ template_id: string }>(
    `SELECT template_id FROM item_instances
      WHERE state IN ('active', 'stored') AND definition_hash IS NULL AND template_id=$3
        AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))
      LIMIT 1`,
    [ch.account_id, ch.id, `item:district_${id}_keepsake`],
  );
  const deedFootprint = await deedFootprintOf(db, String(ch.account_id || ''), id);
  const streetFavorRes = await db.query<{ n: string | number }>(
    "SELECT COUNT(*)::int AS n FROM favors WHERE runner_character=$1 AND status='filled' AND district=$2",
    [ch.id, id],
  );
  const uwRes = npcId
    ? await db.query<{ standing: string | number }>(
        'SELECT standing FROM npc_standing WHERE character_id=$1 AND npc_id=$2 LIMIT 1',
        [ch.id, npcId],
      )
    : { rows: [] as Array<{ standing: string | number }> };
  return computeDistrictStandingEntry({
    district: id,
    isHere: String(ch.loc || '') === id,
    residentFavor: Number(favorsByDistrict[id] || 0),
    diariesClaimed: Number(diaryRes.rows[0]?.n || 0),
    storyCompleted: storyRes.rows.length > 0,
    hasKeepsake: keepsakeRes.rows.length > 0,
    ownsDeed: deedFootprint.ownsDeed,
    deedBuildingLevel: deedFootprint.buildingLevel,
    streetFavorsFilled: Number(streetFavorRes.rows[0]?.n || 0),
    underworldStanding: Number(uwRes.rows[0]?.standing || 0),
  });
}

export async function districtStandingBoard(db: Queryable, ch: CharacterRecord) {
  const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const favorsByDistrict = await districtFavorsOf(db, String(ch.id), ownerGen);
  const diaryRes = await db.query<{ district: string; n: string | number }>(
    'SELECT district, COUNT(*)::int AS n FROM account_skill_diaries WHERE account_id=$1 GROUP BY district',
    [ch.account_id],
  );
  const storyRes = await db.query<{ graph_id: string }>(
    "SELECT graph_id FROM mystery_instances WHERE authority_account_id=$1 AND status='completed' AND graph_id LIKE 'district-%-story'",
    [ch.account_id],
  );
  const keepsakeRes = await db.query<{ template_id: string }>(
    `SELECT template_id FROM item_instances
      WHERE state IN ('active', 'stored') AND definition_hash IS NULL AND template_id LIKE 'item:district_%_keepsake'
        AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))`,
    [ch.account_id, ch.id],
  );
  const deedRes = await db.query<{ district: string; lvl: string | number }>(
    `SELECT sd.district, COALESCE(MAX(du.level), 0)::int AS lvl
       FROM street_deeds sd
       LEFT JOIN deed_upgrades du ON du.deed_name = sd.name
      WHERE sd.account_id=$1 AND sd.onchain_token_id IS NULL
      GROUP BY sd.district`,
    [ch.account_id],
  );
  const streetFavorRes = await db.query<{ district: string; n: string | number }>(
    "SELECT district, COUNT(*)::int AS n FROM favors WHERE runner_character=$1 AND status='filled' GROUP BY district",
    [ch.id],
  );
  const uwRes = await db.query<{ npc_id: string; standing: string | number }>(
    'SELECT npc_id, standing FROM npc_standing WHERE character_id=$1',
    [ch.id],
  );

  const diaryCounts = new Map<string, number>(diaryRes.rows.map((r) => [String(r.district), Number(r.n || 0)]));
  const completedStories = new Set<string>(storyRes.rows.map((r) => String(r.graph_id)));
  const ownedKeepsakes = new Set<string>(keepsakeRes.rows.map((r) => String(r.template_id)));
  const ownedDeedLevels = new Map<string, number>(deedRes.rows.map((r) => [String(r.district), Number(r.lvl || 0)]));
  const streetFavorCounts = new Map<string, number>(streetFavorRes.rows.map((r) => [String(r.district), Number(r.n || 0)]));
  const uwStandingByNpc = new Map<string, number>(uwRes.rows.map((r) => [String(r.npc_id), Number(r.standing || 0)]));

  const districts: DistrictStandingEntry[] = (DISTRICTS as Array<{ id: string; name?: string }>).map((d) => {
    const id = String(d.id);
    const uwNpc = UNDERWORLD_NPC_BY_DISTRICT[id] || '';
    return computeDistrictStandingEntry({
      district: id,
      isHere: String(ch.loc || '') === id,
      residentFavor: Number(favorsByDistrict[id] || 0),
      diariesClaimed: Number(diaryCounts.get(id) || 0),
      storyCompleted: completedStories.has(`district-${id}-story`),
      hasKeepsake: ownedKeepsakes.has(`item:district_${id}_keepsake`),
      ownsDeed: ownedDeedLevels.has(id),
      deedBuildingLevel: ownedDeedLevels.get(id) || 0,
      streetFavorsFilled: Number(streetFavorCounts.get(id) || 0),
      underworldStanding: uwNpc ? Number(uwStandingByNpc.get(uwNpc) || 0) : 0,
    });
  });

  const current = districts.find((d) => d.isHere) || districts[0] || null;
  const totalScore = districts.reduce((sum, d) => sum + d.score, 0);
  const madeDistricts = districts.filter((d) => d.score >= 85).length;
  return {
    currentDistrict: current,
    districts,
    totalScore,
    maxScore: districts.length * 100,
    madeDistricts,
  };
}
