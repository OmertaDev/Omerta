import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Territory rackets — establish, upgrade, collect, fortify, raid, specialists
import * as G from '../game.ts';
import * as Territory from '../territory.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.post('/v1/territory/:districtId/establish', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.establishRacket(ch, req.params.districtId, req.body?.kind, client, h)));
    app.post('/v1/territory/:districtId/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.upgradeRacket(ch, req.params.districtId, client, h)));
    app.post('/v1/territory/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.collectTerritory(ch, client, h)));
    app.post('/v1/territory/upkeep', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.payTerritoryUpkeep(ch, client, h)));
    app.post('/v1/territory/:districtId/fortify', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.fortifyRacket(ch, req.params.districtId, client, h)));
    app.post('/v1/territory/:districtId/raid', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.raidRivalRacket(ch, req.params.districtId, client, h)));
    app.post('/v1/territory/:districtId/specialist', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.assignSpecialist(ch, req.params.districtId, req.body?.memberId, client, h)));
    app.delete('/v1/territory/:districtId/specialist', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.unassignSpecialist(ch, req.params.districtId, client, h)));
    app.post('/v1/territory/:districtId/op', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.runTerritoryOp(ch, req.params.districtId, client, h)));
    app.post('/v1/territory/:districtId/policy', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Territory.setDistrictPolicy(ch, req.params.districtId, {
          protectionBps: req.body?.protectionBps,
          customsTollBps: req.body?.customsTollBps,
          blockade: req.body?.blockade,
        }, client, h)));
    app.get('/v1/territory', { preHandler: auth }, async (req: DomainValue) => {
      const gid = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=(SELECT id FROM characters WHERE account_id=$1 AND alive)', [req.user.sub])).rows[0]?.gang_id;
      if (!gid) return { territory: [], syndicate: null };
      return { territory: await Territory.territoryOf(pool, gid), ...(await Territory.territorySyndicate(pool, gid)) };
    });
}
