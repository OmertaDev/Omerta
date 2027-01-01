import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Kitchen — makings, the lab, cooking, the corner and the crew
import * as G from '../game.ts';
import * as K from '../kitchen.ts';
import { M4 } from '../rules.ts';

function parseKitchenQty(raw: DomainValue, required: boolean): number | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new G.GameError('bad_qty', 'Quantity must be a positive whole number.');
    return undefined;
  }
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 0) return raw;
    throw new G.GameError('bad_qty', 'Quantity must be a positive whole number.');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
  }
  throw new G.GameError('bad_qty', 'Quantity must be a positive whole number.');
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    // ── M4: the Kitchen (§5.3, §7.10) ──
    app.post('/v1/kitchen/makings/:drugId', { preHandler: auth }, async (req: DomainValue) => {
      const qty = parseKitchenQty(req.body?.qty, true);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.buyMakings(ch, req.params.drugId, qty, client, h));
    });
    app.post('/v1/kitchen/lab/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.upgradeLab(ch, client, h)));
    app.post('/v1/kitchen/cook', { preHandler: auth }, async (req: DomainValue) => {
      const qty = parseKitchenQty(req.body?.qty, false);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.cook(ch, req.body?.drugId, qty, client, h));
    });
    app.post('/v1/kitchen/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.collect(ch, client, h)));
    app.post('/v1/kitchen/deal', { preHandler: auth }, async (req: DomainValue) => {
      const qty = parseKitchenQty(req.body?.qty, true);
      const rawPlay = req.body?.play;
      const play = typeof rawPlay === 'string' && Object.hasOwn(M4.DEAL_PLAYS, rawPlay) ? rawPlay : 'standard';
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.deal(ch, req.body?.drugId, qty, client, h, play));
    });
    app.post('/v1/kitchen/crew/hire', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.hireCrew(ch, client, h)));
    app.post('/v1/kitchen/crew/wages', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.payCrewWages(ch, client, h)));
    app.delete('/v1/kitchen/crew', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.layOffCrew(ch, client, h)));
    app.post('/v1/kitchen/laylow', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.layLow(ch, client, h)));
    app.post('/v1/kitchen/cleanpapers', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.cleanPapers(ch, client, h)));
    // ── THE KITCHEN → Tier 4 ──
    app.post('/v1/kitchen/module/:mod', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.upgradeModule(ch, req.params.mod, client, h)));
    app.post('/v1/kitchen/cut/:drugId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => K.cutStash(ch, req.params.drugId, client, h)));
}
