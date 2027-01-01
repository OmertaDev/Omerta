import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Law — the rap sheet, the bribe, the courtroom and the informant's door
import * as G from '../game.ts';
import * as Law from '../law.ts';
import { activeEscrowedCashOf } from '../hotloot.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/law', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const escrowed = await activeEscrowedCashOf(client, ch);
        return Law.lawBoard(ch, h, escrowed);
      }));
    app.post('/v1/law/bribe', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.bribe(ch, client, h)));
    app.post('/v1/law/retainer', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.retainer(ch, client, h)));
    app.post('/v1/law/envelope', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.payEnvelope(ch, client, h)));
    app.post('/v1/law/plea', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.plea(ch, client, h)));
    app.post('/v1/law/jury', { preHandler: auth }, async (req: DomainValue) => {
      const currency = req.body?.currency;
      if (currency !== undefined && currency !== 'cash' && currency !== 'omr') {
        throw new G.GameError('bad_currency', 'Choose cash or omr.');
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.buyJury(ch, client, h, { currency }));
    });
    app.post('/v1/law/trial', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.demandTrial(ch, client, h)));
    app.post('/v1/law/witpro', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.enterWitpro(ch, client, h)));
    app.post('/v1/law/witpro/break', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Law.breakWitpro(ch, client)));
    app.post('/v1/law/flip/:targetId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Law.flip(ch, victim, client, h), { requireKnown: true }));
}
