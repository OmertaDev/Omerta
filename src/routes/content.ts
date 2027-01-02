import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Live Content Desk routes (/v1/content projection + fail-closed authored instance lifecycle surfaces).
import * as G from '../game.ts';
import * as WorldGraph from '../worldgraph.ts';
import * as Items from '../items.ts';
import * as Market from '../market.ts';
import { DISTRICTS, GOODS, carOf, drugOf, gunObjOf, levelOf } from '../rules.ts';

function reqSub(req: FastifyRequest): string {
  const user = req.user as { sub?: string } | undefined;
  return String(user?.sub || '');
}

interface RegisterContentDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  modAuth?: unknown;
}

interface DistrictDef {
  id: string;
  name?: string;
}

interface GoodDef {
  id: string;
  name?: string;
}

interface BlockerInput {
  code?: string;
  message?: string;
  label?: string;
  required?: number | string;
  current?: number | string;
  templateId?: string;
}

interface DeskBlocker {
  label: string;
  message: string;
  location?: { districtId: string; title: string };
  current?: number | string;
  required?: number | string;
}

interface MysteryCatalogEntry {
  graphId: string;
  version?: number;
  title?: string;
  description?: string;
  started?: boolean;
  status?: string;
  season?: string;
  endsAt?: string;
}

interface ResolvedGraph {
  id: string;
  version?: number;
  title?: string;
  season?: string;
  district?: string;
  nodes?: Array<{
    id: string;
    type?: string;
    title?: string;
    description?: string;
    visibility?: string;
    district?: string;
    minLevel?: number;
  }>;
}

interface MysteryInstanceRow {
  id: string;
  graph_id: string;
  graph_version?: number;
  status: string;
  created_at?: string | Date;
  updated_at?: string | Date;
  completed_at?: string | Date | null;
}

interface NodeStateRow {
  instance_id: string;
  node_id: string;
  state: string;
  completed_at?: string | Date | null;
}

interface InventoryStack {
  templateId: string;
  qty?: number;
}

interface InventoryItem {
  id: string;
  templateId: string;
  state?: string;
  escrowed?: boolean;
  durabilityRemaining?: number | null;
  createdAt?: string;
}

interface InventoryResult {
  stacks: InventoryStack[];
  items: InventoryItem[];
}

interface MarketListingRow {
  id: string;
  kind?: string;
  seller?: string;
  sellerId?: string;
  good?: string;
  drug?: string;
  gun?: string;
  car?: { model?: string } | null;
  boat?: { name?: string } | null;
  qty?: number;
  wanted?: number;
  buyNow?: number | null;
  unitPrice?: number | null;
  price?: number | null;
  minBid?: number | null;
  expiresAt?: string;
}

interface RecipeIO {
  templateId: string;
  title?: string;
  quantity?: number;
}

interface RecipeCatalogItem {
  id: string;
  title: string;
  available?: boolean;
  inputs?: RecipeIO[];
  outputs?: RecipeIO[];
  blockedBy?: BlockerInput[];
}

interface CarRow {
  id: string;
  model_id?: string;
  listed?: boolean;
  pledged?: boolean;
  minted_onchain?: boolean;
  race_limit?: unknown;
  pink_slip?: boolean;
}

function unavailable(reply: FastifyReply, code: string, message: string, status = 404) {
  return reply.code(status).send({ error: code, message });
}

function districtName(id: unknown): string {
  const key = String(id || '');
  const list = DISTRICTS as unknown as DistrictDef[];
  return list.find((d) => d.id === key)?.name || key || 'Any district';
}

function templateTitle(templateId: string): string {
  const templates = WorldGraph.ITEM_TEMPLATES as Record<string, { title?: string } | undefined>;
  return templates[templateId]?.title
    || String(templateId).replace(/^[a-z]+:/, '').replace(/_/g, ' ');
}

function isKeepsakeTemplate(templateId: string): boolean {
  return templateId === 'item:belladonna_artifact'
    || templateId === 'item:neighborhood_notebook'
    || /^item:district_[a-z]+_keepsake$/.test(templateId);
}

function formatDeskBlocker(b: BlockerInput | string | null | undefined): DeskBlocker {
  if (!b || typeof b !== 'object') {
    const text = String(b || 'Requirement not met');
    return { label: text, message: text };
  }
  if (b.code === 'location' && b.required) {
    const title = districtName(b.required);
    return {
      label: `Travel to ${title}`,
      message: `Travel to ${title}`,
      location: { districtId: String(b.required), title },
    };
  }
  if (b.code === 'level' && b.required) {
    return {
      label: `Level ${b.required} required`,
      message: `Requires level ${b.required}`,
      current: b.current,
      required: b.required,
    };
  }
  if (b.code === 'cash' && b.required) {
    return {
      label: `Need $${Number(b.required).toLocaleString('en-US')} cash`,
      message: `Need $${Number(b.required).toLocaleString('en-US')} cash`,
      current: Number(b.current || 0),
      required: Number(b.required),
    };
  }
  if (b.code === 'material_quantity' && b.templateId) {
    const title = templateTitle(String(b.templateId));
    return {
      label: `Need ${b.required || 1}× ${title}`,
      message: `Need ${b.required || 1}× ${title}`,
      current: Number(b.current || 0),
      required: Number(b.required || 1),
    };
  }
  if (b.code === 'owns_car') {
    return {
      label: 'Requires an unlisted garage car',
      message: 'Requires an unlisted, unpledged garage car',
    };
  }
  const fallback = String(b.message || b.label || b.code || 'Requirement not met').replace(/[_-]+/g, ' ');
  return { label: fallback, message: fallback };
}

function listingItemTitle(l: MarketListingRow): string {
  if (l.kind === 'car') {
    const m = l.car?.model;
    return m ? (carOf(m)?.name || String(m)) : 'Garage car';
  }
  if (l.kind === 'boat') return l.boat?.name || 'Smuggling boat';
  if (l.kind === 'gun') return gunObjOf(l.gun)?.name || String(l.gun || 'Firearm');
  if (l.kind === 'drug') return drugOf(l.drug)?.name || String(l.drug || 'Stash');
  if (l.kind === 'good' || l.kind === 'order') {
    const g = (GOODS as unknown as GoodDef[]).find((x) => x.id === l.good);
    return g?.name || String(l.good || 'Trade goods');
  }
  return String(l.kind || 'Lot');
}

function keepsakeForGraph(graphId: string): string | null {
  const templates = WorldGraph.ITEM_TEMPLATES as Record<string, { title?: string } | undefined>;
  if (graphId === 'belladonna-demo') return templates['item:belladonna_artifact']?.title || 'Belladonna Keepsake';
  if (graphId === 'neighborhood-initiation') return templates['item:neighborhood_notebook']?.title || 'Neighborhood Notebook';
  const m = /^district-([a-z]+)-story$/.exec(graphId);
  if (m) {
    const tpl = `item:district_${m[1]}_keepsake`;
    return templates[tpl]?.title || null;
  }
  return null;
}

export function register(app: FastifyInstance, { pool, auth }: RegisterContentDeps) {
  app.get('/v1/content', { preHandler: auth }, async (req: FastifyRequest) =>
    G.readCharacter(pool, reqSub(req), async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const now = Date.now();
      const accountId = reqSub(req);
      const charId = String(ch.id);
      const charLevel = levelOf(Number(ch.respect || 0));

      const [
        catalog,
        instanceRows,
        acctInv,
        charInv,
        marketData,
      ] = await Promise.all([
        WorldGraph.mysteryCatalogForCharacter(client, accountId, ch).catch(() => []) as Promise<MysteryCatalogEntry[]>,
        client.query(
          `SELECT id, graph_id, graph_version, status, created_at, updated_at, completed_at
             FROM mystery_instances
            WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2
            ORDER BY created_at DESC
            LIMIT 50`,
          [charId, accountId],
        ).then((r) => r.rows as MysteryInstanceRow[]).catch(() => [] as MysteryInstanceRow[]),
        Items.inventoryBoard(client, { scope: 'account', id: accountId }).catch(() => ({ stacks: [], items: [] })) as Promise<InventoryResult>,
        Items.inventoryBoard(client, { scope: 'character', id: charId }).catch(() => ({ stacks: [], items: [] })) as Promise<InventoryResult>,
        Market.marketBoard(client, { limit: 25 }).catch(() => ({ listings: [] })) as Promise<{ listings?: MarketListingRow[] }>,
      ]);

      // Load node states for the character's mystery instances in a single read query.
      const instanceIds = instanceRows.map((r) => r.id);
      const nodeStateRows = instanceIds.length
        ? await client.query(
          `SELECT instance_id, node_id, state, completed_at
             FROM mystery_node_state
            WHERE instance_id IN (${instanceIds.map((_id, i) => '$' + (i + 1)).join(', ')})`,
          instanceIds,
        ).then((r) => r.rows as NodeStateRow[]).catch(() => [] as NodeStateRow[])
        : [];
      const nodesByInstance = new Map<string, NodeStateRow[]>();
      for (const ns of nodeStateRows) {
        const list = nodesByInstance.get(ns.instance_id) || [];
        list.push(ns);
        nodesByInstance.set(ns.instance_id, list);
      }

      // 1. Live WorldGraph experiences (district stories, Belladonna, Property Inquiry, timed cases).
      const experiences = (catalog || []).map((m) => {
        const gid = String(m.graphId);
        const graph = WorldGraph.resolveMysteryGraph(gid, now, { allowHistoricalTimed: true }) as ResolvedGraph | null;
        const entryNode = (graph?.nodes || []).find((n) => n.visibility === 'public') || graph?.nodes?.[0] || null;
        const entryDistrict = graph?.district || entryNode?.district || null;
        const minLevel = Number(entryNode?.minLevel || 1);
        const availableHere = !entryDistrict || ch.loc === entryDistrict;
        const blockedBy: DeskBlocker[] = [];
        if (m.started && m.status === 'active') {
          blockedBy.push({ label: 'Already active in your case files', message: 'Already active in your case files' });
        } else if (m.status === 'completed') {
          blockedBy.push({ label: 'Case already closed', message: 'Case already closed' });
        } else {
          if (!availableHere && entryDistrict) {
            const title = districtName(entryDistrict);
            blockedBy.push({
              label: `Travel to ${title}`,
              message: `Travel to ${title}`,
              location: { districtId: String(entryDistrict), title },
            });
          }
          if (charLevel < minLevel) {
            blockedBy.push({
              label: `Level ${minLevel} required`,
              message: `Requires level ${minLevel}`,
              current: charLevel,
              required: minLevel,
            });
          }
        }
        return {
          namespace: gid,
          graphId: gid,
          version: Number(m.version || graph?.version || 1),
          title: m.title || gid,
          description: m.description || '',
          scopes: ['solo'],
          roles: [{ id: 'investigator', title: 'Lead Investigator', consentRequired: false }],
          location: entryDistrict ? { districtId: String(entryDistrict), title: districtName(entryDistrict) } : null,
          availableHere,
          runPolicy: m.season === 'timed' ? 'timed_window' : 'once',
          season: m.season === 'timed' && m.endsAt
            ? { index: 1, current: 'timed', daysUntilChange: Math.max(0, Math.ceil((Date.parse(m.endsAt) - now) / 86400000)) }
            : null,
          systems: [
            'worldgraph',
            ...(entryDistrict ? [String(entryDistrict)] : []),
            m.season === 'timed' ? 'timed_case' : 'district_story',
          ],
          steps: (graph?.nodes || []).map((n) => ({
            id: n.id,
            title: n.title,
            district: n.district || entryDistrict || null,
          })),
          status: m.status,
          eligible: blockedBy.length === 0,
          blockedBy,
          linkHint: {
            tab: 'fieldwork',
            view: 'mysteries',
            graphId: gid,
            apiPath: `/v1/worldgraph/mysteries/${encodeURIComponent(gid)}/start`,
          },
        };
      });

      // 2. Character's real mystery_instances rows (active & completed).
      const instances = instanceRows.map((row) => {
        const gid = String(row.graph_id);
        const graph = WorldGraph.resolveMysteryGraph(gid, now, { allowHistoricalTimed: true }) as ResolvedGraph | null;
        const stateRows = nodesByInstance.get(row.id) || [];
        const stateMap = new Map(stateRows.map((s) => [s.node_id, s]));
        const nodes = (graph?.nodes || [])
          .filter((n) => n.visibility === 'public' || stateMap.has(n.id))
          .map((n) => {
            const st = stateMap.get(n.id);
            return {
              id: n.id,
              type: n.type || 'mystery_step',
              title: n.title,
              summary: n.description || '',
              state: st?.state || 'discovered',
            };
          });
        const status = row.status === 'completed' ? 'completed' : row.status === 'active' ? 'active' : 'abandoned';
        const keepsake = keepsakeForGraph(gid);
        return {
          id: String(row.id),
          namespace: gid,
          graphId: gid,
          version: Number(row.graph_version || 1),
          revision: Math.max(1, stateRows.length + (status === 'completed' ? 1 : 0)),
          title: graph?.title || gid,
          status,
          scopeKind: 'solo',
          runKey: graph?.season === 'timed' ? 'timed' : 'once',
          leader: true,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date(now).toISOString(),
          completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
          members: [{
            id: charId,
            name: ch.name,
            roleId: 'investigator',
            roleTitle: 'Lead Investigator',
            isMe: true,
            leader: true,
            consented: true,
          }],
          nodes,
          actions: [],
          awards: {
            mine: status === 'completed' && keepsake
              ? [{ kind: 'keepsake', title: keepsake, state: 'applied' }]
              : [],
          },
        };
      });

      // 3. Live WorldGraph crafting workbench (recipes + eligible car salvage sources + live Black Market listings).
      const stackMap = new Map<string, number>((acctInv.stacks || []).map((s) => [String(s.templateId), Number(s.qty || 0)]));
      const ownedExt = h.owned as unknown as { heirloomCarId?: string; heirloom_car_id?: string; cars?: CarRow[] };
      const { heirloomCarId, homeWorkbenchDistrict, lockedCarIds } = await WorldGraph.loadWorkbenchAndCarLocks(
        client,
        accountId,
        ownedExt?.cars || [],
      ).catch(() => ({ heirloomCarId: null, homeWorkbenchDistrict: null, homeBonuses: null, lockedCarIds: new Set<string>() }));
      const lockedHeirloomId = heirloomCarId ?? ownedExt?.heirloomCarId ?? ownedExt?.heirloom_car_id ?? null;
      const recipeViews = WorldGraph.recipeCatalogView(ch, h.owned, acctInv, lockedHeirloomId, {
        homeWorkbenchDistrict,
        lockedCarIds,
      }) as RecipeCatalogItem[];
      const eligibleCars = (ownedExt?.cars || []).filter((c) =>
        !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip
        && (!lockedHeirloomId || String(c.id) !== String(lockedHeirloomId))
        && !lockedCarIds.has(String(c.id)));

      const inFoundry = ch.loc === 'foundry';
      const sources = eligibleCars.length
        ? eligibleCars.slice(0, 6).map((car) => {
          const modelName = carOf(car.model_id)?.name || String(car.model_id || 'Garage Car');
          return {
            id: `salvage:${car.id}`,
            title: `Strip ${modelName} for Salvaged Steel`,
            eligible: inFoundry,
            claimed: false,
            outputs: [{ itemId: 'material:salvaged_steel', title: 'Salvaged Steel', quantity: 2 }],
            blockedBy: inFoundry ? [] : [{
              label: 'Travel to Foundry',
              message: 'Travel to Foundry',
              location: { districtId: 'foundry', title: 'Foundry' },
            }],
            action: inFoundry
              ? { method: 'POST', path: `/v1/worldgraph/recipes/recipe%3Acar_salvage_basic/salvage/${encodeURIComponent(car.id)}`, body: {} }
              : null,
          };
        })
        : [{
          id: 'salvage:car_salvage_basic',
          title: 'Strip Garage Car for Salvaged Steel',
          eligible: false,
          claimed: false,
          outputs: [{ itemId: 'material:salvaged_steel', title: 'Salvaged Steel', quantity: 2 }],
          blockedBy: [
            ...(!inFoundry ? [{
              label: 'Travel to Foundry',
              message: 'Travel to Foundry',
              location: { districtId: 'foundry', title: 'Foundry' },
            }] : []),
            { label: 'Requires an unlisted garage car', message: 'Boost or buy a garage car first' },
          ],
          action: null,
        }];

      const recipes = recipeViews
        .filter((r) => r.id !== 'recipe:car_salvage_basic')
        .map((r) => ({
          id: r.id,
          title: r.title,
          craftable: Boolean(r.available),
          inputs: (r.inputs || []).map((inp) => ({
            itemId: inp.templateId,
            title: inp.title || templateTitle(String(inp.templateId)),
            quantity: Number(inp.quantity || 1),
            owned: stackMap.get(String(inp.templateId)) || 0,
            required: Number(inp.quantity || 1),
          })),
          outputs: (r.outputs || []).map((out) => ({
            itemId: out.templateId,
            title: out.title || templateTitle(String(out.templateId)),
            quantity: Number(out.quantity || 1),
          })),
          missing: (r.inputs || [])
            .filter((inp) => (stackMap.get(String(inp.templateId)) || 0) < Number(inp.quantity || 1))
            .map((inp) => ({
              title: inp.title || templateTitle(String(inp.templateId)),
              owned: stackMap.get(String(inp.templateId)) || 0,
              required: Number(inp.quantity || 1),
            })),
          blockedBy: (r.blockedBy || []).map(formatDeskBlocker),
          action: r.available
            ? { method: 'POST', path: `/v1/worldgraph/recipes/${encodeURIComponent(r.id)}/craft`, body: {} }
            : null,
        }));

      const heldItems = [...(acctInv.items || []), ...(charInv.items || [])];
      const toolTemplates = Object.keys(WorldGraph.DURABLE_TOOL_SPECS);
      const atRepairBench = ch.loc === 'foundry' || ch.loc === 'docks'
        || Boolean(homeWorkbenchDistrict && ch.loc === homeWorkbenchDistrict);
      const tools = toolTemplates.map((tplId) => {
        const spec = WorldGraph.DURABLE_TOOL_SPECS[tplId];
        const matching = heldItems
          .filter((i) => i.templateId === tplId && i.state === 'active' && !i.escrowed)
          .sort((a, b) => Number(a.durabilityRemaining ?? spec.maxDurability) - Number(b.durabilityRemaining ?? spec.maxDurability));
        const ownedItem = matching[0] || null;
        const durRem = ownedItem ? Number(ownedItem.durabilityRemaining ?? spec.maxDurability) : 0;
        const maxDur = Math.max(spec.maxDurability, durRem);
        const broken = Boolean(ownedItem && durRem < spec.wearCost);
        const needsRepair = Boolean(ownedItem && durRem < spec.maxDurability);
        const missingRepair = spec.repairInputs.filter((inp) => (stackMap.get(inp.templateId) || 0) < inp.quantity);
        const hasCash = Number(ch.cash || 0) >= spec.cashCost;
        const repairable = Boolean(ownedItem && needsRepair && atRepairBench && missingRepair.length === 0 && hasCash);
        const blockers: Array<{ label: string; message: string; location?: { districtId: string; title: string } }> = [];
        if (!ownedItem) {
          blockers.push({ label: 'Craft at the Foundry/Docks bench', message: 'Craft at the Foundry/Docks bench' });
        } else if (!needsRepair) {
          blockers.push({ label: 'Full durability', message: 'Already at full durability.' });
        } else {
          if (!atRepairBench) {
            blockers.push({
              label: 'Visit Foundry, Docks, or Deed Home bench',
              message: 'Visit the Foundry or Docks workshop — or use your Deed Home workbench — to repair durable tools.',
              location: { districtId: 'foundry', title: 'Foundry' },
            });
          }
          if (!hasCash) blockers.push({ label: `Needs $${spec.cashCost}`, message: `Tool repair requires $${spec.cashCost}.` });
          for (const m of missingRepair) {
            blockers.push({ label: `Needs ${m.quantity}× ${m.title}`, message: `Missing ${m.quantity}× ${m.title}.` });
          }
        }
        return {
          id: ownedItem ? ownedItem.id : tplId,
          templateId: tplId,
          title: templateTitle(tplId),
          owned: Boolean(ownedItem),
          broken,
          durabilityRemaining: durRem,
          maxDurability: maxDur,
          durabilityCost: spec.wearCost,
          repairCashCost: spec.cashCost,
          repairInputs: spec.repairInputs.map((inp) => ({
            itemId: inp.templateId,
            title: inp.title,
            quantity: inp.quantity,
          })),
          repairable,
          blockedBy: blockers,
          action: repairable && ownedItem
            ? { method: 'POST', path: `/v1/worldgraph/items/${encodeURIComponent(ownedItem.id)}/repair`, body: {} }
            : null,
        };
      });

      const inventory = (acctInv.stacks || []).map((s) => {
        const tpl = WorldGraph.ITEM_TEMPLATES[String(s.templateId)] || null;
        return {
          itemId: s.templateId,
          title: templateTitle(String(s.templateId)),
          category: String(s.templateId).startsWith('mat') ? 'material' : 'item',
          tradeable: String(s.templateId).startsWith('mat:') || String(s.templateId).startsWith('material:'),
          quantity: Number(s.qty || 0),
          escrowed: 0,
          maxOwned: 999,
          ...(tpl?.sources ? { sources: tpl.sources } : {}),
          ...(tpl?.uses ? { uses: tpl.uses } : {}),
        };
      });

      const rawListings: MarketListingRow[] = Array.isArray(marketData?.listings) ? marketData.listings : [];
      const exchangeListings = rawListings.slice(0, 20).map((l) => {
        const price = Number(l.buyNow ?? l.unitPrice ?? l.price ?? l.minBid ?? 0);
        const qty = Number(l.qty ?? l.wanted ?? 1);
        return {
          id: String(l.id),
          mine: l.sellerId === charId,
          seller: String(l.seller || 'City Broker'),
          currentVersion: true,
          offered: {
            itemId: String(l.good || l.drug || l.car?.model || l.gun || l.kind || 'lot'),
            title: listingItemTitle(l),
            quantity: qty,
          },
          requested: {
            itemId: 'cash',
            title: 'Cash ($)',
            quantity: price,
          },
          expiresAt: l.expiresAt || new Date(now + 3600_000).toISOString(),
          action: null,
          blockedBy: [],
        };
      });

      const crafting = [{
        namespace: 'worldgraph:foundry',
        version: 1,
        title: 'Foundry Salvage & Tool Bench',
        contentHash: 'worldgraph-foundry-v1-live',
        activeJob: null,
        facilities: [{
          id: 'foundry-bench',
          title: inFoundry ? 'Foundry Bench' : 'Foundry (travel required)',
          available: inFoundry,
        }],
        inventory,
        sources,
        jobs: [],
        recipes,
        tools,
        skills: [],
        archivedInventory: [],
        archivedSkills: [],
        archivedTools: [],
        exchange: {
          ownOpenListings: exchangeListings.filter((l) => l.mine).length,
          maxOpenListingsPerAccount: 5,
          listingTtlHours: 24,
          items: inventory.map((i) => ({ itemId: i.itemId, title: i.title, available: i.quantity })),
          listings: exchangeListings,
        },
      }];

      // 4. Permanent storyFlags: completed WorldGraph district stories & timed cases + preserved keepsakes.
      const storyFlags: Array<{ key: string; title: string; kind: string; value: string; recordedAt: string }> = [];
      const seenFlags = new Set<string>();
      for (const inst of instances) {
        if (inst.status !== 'completed') continue;
        const key = `story:${inst.graphId}`;
        if (seenFlags.has(key)) continue;
        seenFlags.add(key);
        storyFlags.push({
          key,
          title: inst.title,
          kind: inst.runKey === 'timed' ? 'timed_case' : 'district_story',
          value: 'completed',
          recordedAt: inst.completedAt || inst.createdAt,
        });
      }
      for (const item of heldItems) {
        const tpl = String(item.templateId || '');
        if (!isKeepsakeTemplate(tpl)) continue;
        const key = `keepsake:${tpl}`;
        if (seenFlags.has(key)) continue;
        seenFlags.add(key);
        storyFlags.push({
          key,
          title: templateTitle(tpl),
          kind: 'keepsake',
          value: 'preserved',
          recordedAt: item.createdAt || new Date(now).toISOString(),
        });
      }

      return {
        experiences,
        lobbies: [],
        instances,
        crafting,
        storyFlags,
      };
    }));

  app.post('/v1/content/:namespace/instances', { preHandler: auth }, async (req: FastifyRequest, reply: FastifyReply) => {
    await G.readCharacter(pool, reqSub(req), async () => ({}));
    const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;
    const ns = typeof params.namespace === 'string' ? params.namespace : '';
    return unavailable(reply, 'content_bundle_unavailable', `No active authored content bundle exists for "${ns}".`);
  });

  app.get('/v1/content/instances/:instanceId', { preHandler: auth }, async (req: FastifyRequest, reply: FastifyReply) => {
    await G.readCharacter(pool, reqSub(req), async () => ({}));
    return unavailable(reply, 'content_instance_not_found', 'That authored case instance is not active on your desk.');
  });

  for (const verb of ['join', 'act', 'consent', 'leave', 'claim', 'release', 'notes', 'quality']) {
    app.post(`/v1/content/instances/:instanceId/${verb}`, { preHandler: auth }, async (req: FastifyRequest, reply: FastifyReply) => {
      await G.readCharacter(pool, reqSub(req), async () => ({}));
      return unavailable(reply, 'content_instance_not_found', 'That authored case instance is no longer active on your desk.');
    });
  }

  app.post('/v1/content/:namespace/exchange/list', { preHandler: auth }, async (req: FastifyRequest, reply: FastifyReply) => {
    await G.readCharacter(pool, reqSub(req), async () => ({}));
    return unavailable(reply, 'content_exchange_unavailable', 'No active content exchange catalog exists for that namespace.');
  });
}
