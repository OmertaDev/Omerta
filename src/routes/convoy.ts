import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Smuggling convoys — loading, guards, insurance, the road and the ambush
import * as Convoy from '../convoy.ts';
import * as G from '../game.ts';

function parsePositiveQty(raw: DomainValue): number {
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
    throw new G.GameError('bad_qty', 'Quantity must be a positive integer.');
}

function parseEscortReward(raw: DomainValue): number | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      if (Number.isSafeInteger(n) && n >= 0) return n;
    }
    throw new G.GameError('amount', 'Escort reward must be a non-negative integer.');
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.post('/v1/convoy', { preHandler: auth }, async (req: DomainValue) => {
      const qty = parsePositiveQty(req.body?.qty);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.openConvoy(ch, req.body?.to, req.body?.goodId, qty, client, h,
        { cargoKind: req.body?.cargoKind, drugId: req.body?.drugId }));
    });
    app.post('/v1/convoy/load', { preHandler: auth }, async (req: DomainValue) => {
      const qty = parsePositiveQty(req.body?.qty);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.loadConvoy(ch, req.body?.goodId, qty, client, h));
    });
    app.post('/v1/convoy/depart', { preHandler: auth }, async (req: DomainValue) => {
      if (req.body?.insure !== undefined && typeof req.body.insure !== 'boolean') {
        throw new G.GameError('bad_request', 'insure must be a boolean.');
      }
      const escortReward = parseEscortReward(req.body?.escortReward);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.departConvoy(ch, req.body?.guards, req.body?.insure === true, client, h,
        { leadCarId: req.body?.leadCarId, escortReward }));
    });
    app.post('/v1/convoy/:id/escort', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.claimConvoyEscort(ch, req.params.id, client, h)));
    app.post('/v1/convoy/cancel', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.cancelConvoy(ch, client, h)));
    app.post('/v1/convoy/:id/ambush', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.ambushConvoy(ch, req.params.id, client, h)));
    app.post('/v1/convoy/:id/collect', { preHandler: auth }, async (req: DomainValue) => {
      const convoyId = String(req.params.id || '');
      const prelocked = new Set<string>();
      return G.withCharacter(
        pool,
        req.user.sub,
        (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.collectConvoy(ch, convoyId, client, h, prelocked),
        {
          beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
            prelocked.clear();
            const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
            const ctRow = convoyId
              ? (await client.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0]
              : null;
            const ids = [...new Set([meRow?.id, ctRow?.escort_id].filter(Boolean).map(String))].sort();
            for (const cid of ids) {
              await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
              prelocked.add(cid);
            }
          },
        },
      );
    });
    // ── CONVOYS → Tier 4 ──
    app.post('/v1/convoy/rig/sell', { preHandler: auth }, async (req: { user: { sub: string } }) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.sellRig(ch, client, h)));
    app.post('/v1/convoy/rig/:kind', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.buyRig(ch, req.params.kind, client, h)));
    app.post('/v1/convoy/rig/upgrade', { preHandler: auth }, async (req: DomainValue) => {
      const track = req.body?.track;
      if (track !== 'engine' && track !== 'armor') {
        throw new G.GameError('bad_track', "Upgrade 'engine' or 'armor'.");
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.upgradeRig(ch, track, client, h));
    });
}
