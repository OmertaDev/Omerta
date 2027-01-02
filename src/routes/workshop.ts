import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Garage, Workshop, Trade Goods, Rackets, Assets, Swap/Stake/Gear & Armory routes.
import * as G from '../game.ts';
import * as E from '../economy.ts';
import { aggregateHotLootFx } from '../hotloot.ts';
import { recordConsumedItemAudit } from '../items.ts';
import { CONSUMABLES, hospitalized, inHole, jailed, safeHoused, witproActive } from '../rules.ts';
import { goodsTradeBodySchema } from '../schemas.ts';

function assertNotLockedOut(ch: CharacterRecord, verb: string) {
  if (jailed(ch)) throw new G.GameError('jailed', `No ${verb} from lockup.`);
  if (hospitalized(ch)) throw new G.GameError('hosp', `No ${verb} from a hospital bed.`);
  if (safeHoused(ch)) throw new G.GameError('safe', `Surface from the safehouse before ${verb}.`);
  if (witproActive(ch)) throw new G.GameError('witpro', `No ${verb} under witness protection.`);
}

interface WorkshopRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;
interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth }: WorkshopRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;
  // ── M2: garage (§7.5) ──
  app.post('/v1/garage/boost', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.boostCar(ch, client, h)));
  app.post('/v1/cars/batch', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.batchCars(ch, { action: req.body?.action }, client, h)));
  app.post('/v1/garage/:carId/melt', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.meltCar(ch, req.params.carId, client, h)));
  app.post('/v1/garage/:carId/repair', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.repairCar(ch, req.params.carId, client, h)));
  app.post('/v1/garage/:carId/fence', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.fenceCar(ch, req.params.carId, client, h)));
  app.post('/v1/garage/:carId/salvage', { preHandler: auth }, async (req) =>
    E.salvageGarageCar(pool, subOf(req), req.params.carId, req.headers['idempotency-key']));
  app.post('/v1/garage/:carId/getaway', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.stageGetawayCar(ch, req.params.carId, client, h)));
  app.post('/v1/garage/:carId/armor-kit', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      G.assertStreetActor(ch, {
        msgs: {
          jailed: 'No working the garage from lockup.',
          hosp: "You're laid up under the Doc's care — recover before working the garage.",
          safe: 'Surface from the safehouse before installing armor kits.',
          witpro: 'No working the garage under witness protection.',
        },
      });
      const accountId = String(h.accountId || ch.account_id);
      const preKit = (await client.query(
        `SELECT id, owner_scope, owner_id FROM item_instances
          WHERE template_id = 'item:chassis_armor_kit'
            AND state = 'active'
            AND definition_hash IS NULL
            AND ((owner_scope = 'account' AND owner_id = $1)
              OR (owner_scope = 'character' AND owner_id = $2))
          ORDER BY created_at ASC, id ASC
          LIMIT 1 FOR UPDATE`,
        [accountId, ch.id],
      )).rows[0] as { id: string; owner_scope: string; owner_id: string } | undefined;
      const res = await E.applyChassisArmorKit(ch, req.params.carId, client, h);
      if (res?.usedKit && preKit) {
        await recordConsumedItemAudit(client, {
          id: String(preKit.id),
          templateId: 'item:chassis_armor_kit',
          ownerScope: String(preKit.owner_scope),
          ownerId: String(preKit.owner_id),
        }, 'garage_armor_kit');
      }
      return res;
    }));
  app.delete('/v1/garage/getaway', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => E.clearGetawayCar(ch, client)));

  // ── M2: workshop + consumables (§5.4) ──
  app.post('/v1/workshop/craft/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'crafting at the workshop');
      return E.craft(ch, req.params.id, client, h, {
        useCargo: req.body?.useCargo === true,
        goodId: typeof req.body?.goodId === 'string' ? req.body.goodId : null,
      });
    }));
  app.post('/v1/workshop/catalyst', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      E.craftKitchenCatalyst(ch, req.body || {}, client, h)));
  app.post('/v1/workshop/tonic', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      E.brewReserveTonic(ch, req.body || {}, client, h)));
  app.post('/v1/workshop/ammo', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'rolling ammo');
      return E.craftAmmo(ch, client, h);
    }));
  app.post('/v1/items/:id/use', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const consumable = CONSUMABLES.find((x: { id: string; fx?: { jail0?: boolean } }) => x.id === req.params.id);
      if (consumable?.fx?.jail0 && inHole(ch)) {
        throw new G.GameError('hole', "You're in solitary confinement — no getaway kit reaches the hole.");
      }
      return E.useItem(ch, req.params.id, client, h);
    }));

  // ── M2: trade goods (§7.11) ──
  app.post('/v1/goods/buy', { preHandler: auth, schema: { body: goodsTradeBodySchema } }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.buyGood(ch, req.body?.goodId, req.body?.qty, client, h)));
  app.post('/v1/goods/sell', { preHandler: auth, schema: { body: goodsTradeBodySchema } }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.sellGood(ch, req.body?.goodId, req.body?.qty, client, h)));

  // ── M2: rackets & assets (§5.4) ──
  app.post('/v1/rackets/:id/buy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.buyRacket(ch, req.params.id, client, h)));
  app.post('/v1/assets/:id/buy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.buyAsset(ch, req.params.id, client, h)));
  app.post('/v1/assets/:id/sell', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.sellAsset(ch, req.params.id, client, h)));
  app.post('/v1/rackets/:id/upgrade', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.upgradeRacket(ch, req.params.id, client, h)));
  app.delete('/v1/rackets/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.retireRacket(ch, req.params.id, client, h)));

  // ── M2: swap, staking, gear (§7.12 / §5.4) ──
  app.post('/v1/swap', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.swap(ch, req.body?.direction, req.body?.amount, client, h)));
  app.post('/v1/stake', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.stake(ch, req.body?.amount, client, h)));
  app.post('/v1/unstake', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.unstake(ch, client, h)));
  app.post('/v1/stake/lock', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.lockStake(ch, req.body?.tier, client, h)));
  app.post('/v1/claim-rewards', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.claimRewards(ch, client, h)));
  app.post('/v1/gear/:id/mint', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'minting gear');
      return E.mintGear(ch, req.params.id, client, h);
    }));
  app.post('/v1/gear/loadout', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'swapping gear loadouts');
      return E.setGearLoadout(ch, { gearIds: req.body?.gearIds, loadout: req.body?.loadout, auto: req.body?.auto }, client, h);
    }));
  app.post('/v1/gear/presets/:slot/save', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      E.saveLoadoutPreset(ch, req.params.slot, client, h)));
  app.post('/v1/gear/presets/:slot/apply', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const res = await E.applyLoadoutPreset(ch, req.params.slot, client, h);
      h.owned.hotLootFx = aggregateHotLootFx(h.owned.hotLootEquipped || [], h.owned.tactical);
      return res;
    }));
  app.post('/v1/gear/:id/craft', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => E.craftSalvageGear(ch, req.params.id, client, h)));

  // ── M3: armory (§5.2) ──
  app.post('/v1/armory/gun/:id/buy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'buying firearms');
      return E.buyGun(ch, req.params.id, client, h);
    }));
  app.post('/v1/armory/gun/:id/equip', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'swapping firearms');
      return E.equipGun(ch, req.params.id, client, h);
    }));
  app.post('/v1/armory/unequip', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'swapping firearms');
      return E.equipGun(ch, null, client, h);
    }));
  app.post('/v1/armory/vest/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'fitting armor');
      return E.buyVest(ch, req.params.id, client, h);
    }));
  app.post('/v1/armory/ammo', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertNotLockedOut(ch, 'buying ammunition');
      return E.buyAmmo(ch, client, h);
    }));
}
