import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Casino — the Gambling Den, the tables, the tournaments and the track
import * as Casino from '../casino.ts';
import * as G from '../game.ts';
import * as Ring from '../ring.ts';

function parseStrictInt(v: DomainValue, code: string, msg: string): number {
  if (typeof v === 'number') {
    if (Number.isSafeInteger(v)) return v;
    throw new G.GameError(code, msg);
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new G.GameError(code, msg);
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.post('/v1/casino/dice', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.playDice(ch, amount, client, h));
    });
    app.post('/v1/casino/numbers', { preHandler: auth }, async (req: DomainValue) => {
      const pick = parseStrictInt(req.body?.pick, 'pick', 'Pick a number between 000 and 999.');
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.playNumbers(ch, pick, amount, client, h));
    });
    app.post('/v1/casino/numbers/claim', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.claimNumbers(ch, client, h)));
    app.post('/v1/casino/fade', { preHandler: auth }, async (req: DomainValue) => {
      const limit = req.body?.limit == null ? null : parseStrictInt(req.body.limit, 'limit', 'Limit must be a whole dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Casino.setFadeLimit(ch, limit, client));
    });
    app.post('/v1/casino/dice/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return req.params.targetId === 'fade_house'
        ? G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Casino.pvpDice(ch, null, amount, client, h))
        : G.withTwoCharacters(pool, req.user.sub, req.params.targetId, (ch: CharacterRecord, fader: DomainValue, client: PoolClientLike, h: ActionContext) =>
            Casino.pvpDice(ch, fader, amount, client, h));
    });
    app.post('/v1/casino/fight', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.betFight(ch, req.body?.side, amount, client, h));
    });
    app.post('/v1/casino/fight/claim', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.claimFight(ch, client, h)));
    app.post('/v1/casino/fight/fix', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.fixFight(ch, req.body?.winner, client, h)));
    app.post('/v1/casino/track', { preHandler: auth }, async (req: DomainValue) => {
      const hasRunner = req.body?.runner !== undefined;
      const hasPost = req.body?.post !== undefined;
      if (hasRunner && hasPost) {
        throw new G.GameError('runner', 'Send either 0-indexed runner (0 through 5) or 1-indexed post (1 through 6), not both.');
      }
      const runner = hasPost
        ? parseStrictInt(req.body.post, 'runner', 'Pick a post, 1 through 6.') - 1
        : parseStrictInt(req.body?.runner, 'runner', 'Pick a runner index 0 through 5 (or post 1 through 6).');
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.betTrack(ch, req.body?.race, runner, amount, client, h));
    });
    app.post('/v1/casino/track/claim', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.claimTrack(ch, client, h)));
    app.post('/v1/casino/track/enter/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.enterTrackRace(ch, req.params.racerId, client, h)));
    app.post('/v1/casino/futurity/nominate/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.nominateFuturity(ch, req.params.racerId, client, h)));
    app.post('/v1/casino/futurity/bet', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.betFuturity(ch, req.body?.racerId, amount, client, h));
    });
    app.post('/v1/casino/blackjack', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.blackjackDeal(ch, amount, client, h));
    });
    app.post('/v1/casino/blackjack/hit', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.blackjackHit(ch, client, h)));
    app.post('/v1/casino/blackjack/stand', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.blackjackStand(ch, client, h)));
    app.post('/v1/casino/blackjack/double', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.blackjackDouble(ch, client, h)));
    app.post('/v1/casino/poker/deal', { preHandler: auth }, async (req: DomainValue) => {
      const limit = req.body?.limit == null ? null : parseStrictInt(req.body.limit, 'limit', 'Limit must be a whole dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Casino.setPokerLimit(ch, limit, client));
    });
    app.post('/v1/casino/poker/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withTwoCharacters(pool, req.user.sub, req.params.targetId, (ch: CharacterRecord, dealer: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Casino.playPoker(ch, dealer, amount, client, h));
    });
    app.post('/v1/casino/tournament', { preHandler: auth }, async (req: DomainValue) => {
      if (req.body?.bracket !== undefined && typeof req.body.bracket !== 'boolean') {
        throw new G.GameError('bad_request', 'bracket must be a boolean.');
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.enterTournament(ch, client, h, { bracket: req.body?.bracket === true }));
    });
    app.get('/v1/casino/ring', { preHandler: auth }, async (req: DomainValue) => {
      const ch = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0];
      return Ring.ringLobby(pool, ch);
    });
    app.get('/v1/casino/ring/:id', { preHandler: auth }, async (req: DomainValue) => {
      const ch = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0];
      return Ring.viewOf(pool, req.params.id, ch?.id);
    });
    app.post('/v1/casino/ring/open', { preHandler: auth }, async (req: DomainValue) => {
      const bb = parseStrictInt(req.body?.bb, 'stakes', 'Enter a whole-dollar big blind.');
      const buyin = parseStrictInt(req.body?.buyin, 'buyin', 'Enter a whole-dollar buy-in.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Ring.openTable(ch, { ...(req.body && typeof req.body === 'object' ? req.body : {}), bb, buyin }, client, h));
    });
    app.post('/v1/casino/ring/:id/sit', { preHandler: auth }, async (req: DomainValue) => {
      const buyin = parseStrictInt(req.body?.buyin, 'buyin', 'Enter a whole-dollar buy-in.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Ring.sitAt(ch, req.params.id, buyin, client, h));
    });
    app.post('/v1/casino/ring/:id/leave', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Ring.leaveTable(ch, req.params.id, client, h)));
    app.post('/v1/casino/ring/:id/deal', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Ring.dealHand(ch, req.params.id, client, h)));
    app.post('/v1/casino/ring/:id/act', { preHandler: auth }, async (req: DomainValue) => {
      const body = req.body && typeof req.body === 'object' ? { ...req.body, action: req.body?.action, amount: req.body?.amount } : {};
      if (body.amount != null) body.amount = parseStrictInt(body.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Ring.actAt(ch, req.params.id, body, client, h));
    });
    app.post('/v1/casino/velvet-rope', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Casino.buyVelvetRopePass(ch, client, h)));
    app.get('/v1/casino/war-book', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Casino.warBookBoard(client, ch))
        .then((r: DomainValue) => { const { character: _c, ...rest } = r; return rest; }));
    app.post('/v1/casino/war-book/:poolId/bet', { preHandler: auth }, async (req: DomainValue) => {
      const amount = parseStrictInt(req.body?.amount, 'amount', 'Enter a whole-dollar amount.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Casino.placeWarBookBet(ch, req.params.poolId, req.body?.side, amount, client, h));
    });
    app.get('/v1/casino', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      if (!cid) throw new G.GameError('no_character', 'Create a character first.');
      return Casino.denInfo(pool, cid);
    });
}
