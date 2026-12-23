import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Fight Circuit — the stable, the exhibition, the belt and the main event
import * as Boxing from '../boxing.ts';
import * as G from '../game.ts';

function requireFighterId(raw: DomainValue): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new G.GameError('no_fighter', 'Pick a fighter.');
  }
  return raw;
}

function parseBoutStake(raw: DomainValue): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new G.GameError('stake', 'Bout stake must be a non-negative whole number (0 clears).');
    }
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  throw new G.GameError('stake', 'Bout stake must be a non-negative whole number (0 clears).');
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/boxing', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Boxing.boxingBoard(pool, cid || '');
    });
    app.post('/v1/boxing/recruit', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.recruitFighter(ch, req.body?.name, client, h)));
    app.post('/v1/boxing/train', { preHandler: auth }, async (req: DomainValue) => {
      const fighter = requireFighterId(req.body?.fighter);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.trainFighter(ch, fighter, req.body?.stat, client, h));
    });
    app.post('/v1/boxing/list', { preHandler: auth }, async (req: DomainValue) => {
      const fighter = requireFighterId(req.body?.fighter);
      const stake = parseBoutStake(req.body?.stake);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.listBout(ch, fighter, stake, client, h));
    });
    app.post('/v1/boxing/exhibition', { preHandler: auth }, async (req: DomainValue) => {
      const fighter = requireFighterId(req.body?.fighter);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.exhibitionBout(ch, fighter, req.body?.tier, client, h, req.body?.style, req.body?.useTonic === true));
    });
    app.post('/v1/boxing/fight/:opponentId', { preHandler: auth }, async (req: DomainValue) => {
      const myFighter = requireFighterId(req.body?.myFighter);
      const theirFighter = requireFighterId(req.body?.theirFighter);
      const body = { ...(req.body && typeof req.body === 'object' ? req.body : {}), myFighter, theirFighter, stake: req.body?.stake, style: req.body?.style };
      return G.withTwoCharacters(pool, req.user.sub, req.params.opponentId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Boxing.fightBout(ch, opponent, body, client, h));
    });
    app.post('/v1/boxing/announce/:opponentId', { preHandler: auth }, async (req: DomainValue) => {
      const myFighter = requireFighterId(req.body?.myFighter);
      const theirFighter = requireFighterId(req.body?.theirFighter);
      const body = { ...(req.body && typeof req.body === 'object' ? req.body : {}), myFighter, theirFighter };
      return G.withTwoCharacters(pool, req.user.sub, req.params.opponentId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Boxing.announceMainEvent(ch, opponent, body, client, h));
    });
    app.post('/v1/boxing/bout/:id/bet', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.placeBoutBet(ch, req.params.id, req.body, client, h)));
    app.post('/v1/boxing/callout/:fighterId', { preHandler: auth }, async (req: DomainValue) => {
      const fighterId = requireFighterId(req.params?.fighterId);
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.callOutChamp(ch, fighterId, client, h));
    });
    app.post('/v1/boxing/callout/accept', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.acceptCallout(ch, client, h)));
}
