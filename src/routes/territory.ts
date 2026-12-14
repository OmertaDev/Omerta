import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Territory rackets — establish, upgrade, collect, fortify, raid, specialists
import * as G from '../game.ts';
import * as Territory from '../territory.ts';

function parsePolicyBps(raw: DomainValue, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'boolean' || (typeof raw === 'string' && !raw.trim()) || (typeof raw !== 'number' && typeof raw !== 'string')) {
    throw new G.GameError('bad_policy', `${field} must be a whole number in basis points.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new G.GameError('bad_policy', `${field} must be a whole number in basis points.`);
  }
  return n;
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    const warBondLockHooks = {
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        const me = (await client.query(
          'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
          [accountId],
        )).rows[0];
        if (!me) return null;
        const gangId = (await client.query(
          'SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1',
          [me.id],
        )).rows[0]?.gang_id || null;
        if (!gangId) return null;
        const bonds = (await client.query(
          'SELECT holder_character, holder_account FROM gang_war_bonds WHERE gang_id=$1 AND status=$2',
          [gangId, 'active'],
        )).rows;
        if (!bonds.length) return null;
        const holderIds: string[] = [];
        for (const b of bonds) {
          if (b.holder_character) {
            holderIds.push(String(b.holder_character));
          } else if (b.holder_account) {
            const row = (await client.query(
              'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
              [b.holder_account],
            )).rows[0];
            if (row?.id) holderIds.push(String(row.id));
          }
        }
        if (!holderIds.length) return null;
        const ids = [...new Set([String(me.id), ...holderIds])].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        }
        return null;
      },
    };
    app.post('/v1/territory/:districtId/establish', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.establishRacket(ch, req.params.districtId, req.body?.kind, client, h)));
    app.post('/v1/territory/:districtId/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.upgradeRacket(ch, req.params.districtId, client, h), warBondLockHooks));
    app.post('/v1/territory/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.collectTerritory(ch, client, h), warBondLockHooks));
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
    app.post('/v1/territory/:districtId/policy', { preHandler: auth }, async (req: DomainValue) => {
      const protectionBps = parsePolicyBps(req.body?.protectionBps, 'protectionBps');
      const customsTollBps = parsePolicyBps(req.body?.customsTollBps, 'customsTollBps');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Territory.setDistrictPolicy(ch, req.params.districtId, {
          protectionBps,
          customsTollBps,
          blockade: req.body?.blockade,
        }, client, h));
    });
    app.get('/v1/territory', { preHandler: auth }, async (req: DomainValue) => {
      const gid = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=(SELECT id FROM characters WHERE account_id=$1 AND alive)', [req.user.sub])).rows[0]?.gang_id;
      if (!gid) return { territory: [], syndicate: null };
      return { territory: await Territory.territoryOf(pool, gid), ...(await Territory.territorySyndicate(pool, gid)) };
    });
}
