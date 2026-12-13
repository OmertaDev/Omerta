import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Port — boats, offshore runs, piracy and the contraband warehouse
import * as G from '../game.ts';
import * as Port from '../port.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    // ── THE PORT — maritime smuggling (boats + the run + the Coast Guard) ──
    app.get('/v1/port', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.portBoard(ch, client, h)));
    app.post('/v1/port/boat/:kind', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.buyBoat(ch, req.params.kind, client, h)));
    app.post('/v1/port/boat/:boatId/sell', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.sellBoat(ch, req.params.boatId, client, h)));
    app.post('/v1/port/run/:boatId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.launchRun(ch, req.params.boatId, req.body?.route, req.body?.escort === true, client, h)));
    app.post('/v1/port/collect/:boatId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.collectRun(
        ch, req.params.boatId,
        req.body?.precursors === true ? { precursors: true } : req.body?.warehouse === true,
        client, h,
      )));
    app.post('/v1/port/fence', { preHandler: auth }, async (req: DomainValue) =>                    // step four: fence warehoused contraband
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.fenceContraband(ch, client, h)));
    app.post('/v1/port/berth', { preHandler: auth }, async (req: DomainValue) =>                     // step four: rent a harbor slip (+fleet cap)
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.rentBerth(ch, client, h)));
    app.post('/v1/port/upgrade/:boatId', { preHandler: auth }, async (req: DomainValue) =>          // step two: naval upgrade (hull/engine)
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.upgradeBoat(ch, req.params.boatId, req.body?.part, client, h)));
    app.post('/v1/port/intercept/:boatId', { preHandler: auth }, async (req: DomainValue) =>        // step two: PIRACY — run down a rival at sea
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.interceptRun(ch, req.params.boatId, client, h)));
    app.post('/v1/port/boat/:boatId/rendezvous', { preHandler: auth }, async (req: DomainValue) => {  // step two: flag a docked boat open to a handoff
      if (req.body?.open !== undefined && typeof req.body.open !== 'boolean') {
        throw new G.GameError('bad_request', 'open must be a boolean.');
      }
      const open = req.body?.open === undefined ? true : req.body.open;
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.setRendezvous(ch, req.params.boatId, open, client, h, {
        fee: req.body?.fee,
        minHold: req.body?.minHold ?? req.body?.min_hold,
        route: req.body?.route,
        targetCharacter: req.body?.targetCharacter ?? req.body?.target_character,
      }));
    });
    app.post('/v1/port/rendezvous/:boatId', { preHandler: auth }, async (req: DomainValue) => { // step two: hand your run to a partner's boat
      const partnerBoatId = req.body?.to ? String(req.body.to) : null;
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Port.rendezvous(ch, req.params.boatId, partnerBoatId, client, h), {
        beforeCharacterLock: partnerBoatId ? async (client: PoolClientLike) => {
          const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
          const pRow = (await client.query('SELECT character_id FROM boats WHERE id=$1', [partnerBoatId])).rows[0];
          const ids = [...new Set([meRow?.id, pRow?.character_id].filter(Boolean))].sort();
          for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        } : undefined,
      });
    });
}
