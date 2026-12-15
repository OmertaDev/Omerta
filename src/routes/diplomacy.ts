import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Diplomacy — pacts and anti-hegemon coalitions between families
import * as Diplomacy from '../diplomacy.ts';
import * as G from '../game.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    // ── FIVE PILLARS: diplomacy (#2), sovereignty (#3), campaigns (#4), the bloodline (#5) ──
    app.get('/v1/diplomacy', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.diplomacyBoard(client, h)));
    app.post('/v1/diplomacy/pact/:gangId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.proposePact(ch, req.params.gangId, client, h)));
    app.post('/v1/diplomacy/pact/:gangId/accept', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.acceptPact(ch, req.params.gangId, client, h)));
    app.delete('/v1/diplomacy/pact/:gangId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.breakPact(ch, req.params.gangId, client, h)));
    app.post('/v1/diplomacy/alliance/:gangId', { preHandler: auth }, async (req: { user: { sub: string }; params: { gangId: string } }) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.proposeOrAcceptAlliance(ch, req.params.gangId, client, h)));
    app.post('/v1/diplomacy/alliance/:gangId/break', { preHandler: auth }, async (req: { user: { sub: string }; params: { gangId: string } }) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.breakAlliance(ch, req.params.gangId, client, h)));
    app.post('/v1/diplomacy/coalition/:gangId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.formCoalition(ch, req.params.gangId, client, h)));
    app.post('/v1/diplomacy/coalition/:id/join', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.joinCoalition(ch, req.params.id, client, h)));
    app.delete('/v1/diplomacy/coalition/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Diplomacy.leaveCoalition(ch, req.params.id, client, h)));
}
