import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// CITYWIDE — the city screen's authed boards in one read.
import { runBoards } from './aggregate.ts';
import * as World from './world.ts';
import * as NpcWar from './npcwar.ts';
import * as Mega from './megaproject.ts';
import * as Shipment from './shipment.ts';

export const CITYWIDE_BOARDS = [
  ['world',     '/v1/world',        (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.worldBoard(client, ch, h)],
  ['raids',     '/v1/world/raids',  (ch: CharacterRecord, client: PoolClientLike) => World.raidBoard(client, ch.id)],
  ['npcfamily', '/v1/npcfamily',    (ch: CharacterRecord, client: PoolClientLike) => NpcWar.warBoard(client, ch)],
  ['mega',      '/v1/megaproject',  (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.megaBoard(client, h.accountId)],
  ['shipment',  '/v1/shipment',     (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Shipment.shipmentBoard(ch, client, h)],
];

export const citywideBoard = (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue = {}) => runBoards(CITYWIDE_BOARDS, ch, client, h, ctx);
