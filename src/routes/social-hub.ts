import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import * as Discovery from '../discovery.ts';
import * as Mentor from '../mentor.ts';
import * as Streak from '../streak.ts';
import * as Circle from '../circle.ts';
import * as Collision from '../collision.ts';
import * as Explore from '../explore.ts';
import * as Prime from '../primetime.ts';
import * as Vouch from '../vouch.ts';
import { cityEventBoard, resultsBoard } from '../events.ts';
import { fairnessBoard } from '../fairness.ts';

const parseToggle = (raw: DomainValue) => {
  if (raw === undefined) return false;
  if (typeof raw !== 'boolean') throw new G.GameError('bad_request', 'Flag on must be a boolean.');
  return raw;
};

export function register(app: DomainValue, { pool, auth, cluster }: DomainValue) {
  app.get('/v1/discovery', { preHandler: auth }, async (req: DomainValue) => {
    const q = req.query || {};
    const filters = { district: q.district || null, nofam: q.nofam === '1' || q.nofam === 'true', online: q.online === '1' || q.online === 'true' };
    return G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Discovery.discoveryBoard(ch, client, cluster.onlineIds(), filters));
  });
  app.post('/v1/discovery/lfg', { preHandler: auth }, async (req: DomainValue) => {
    const on = parseToggle(req.body?.on);
    return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Discovery.setLfg(ch, on, client, h));
  });

  let eventsCache: { at: number; value: DomainValue; inflight: Promise<DomainValue> | null } = { at: 0, value: null, inflight: null };
  const EVENTS_CACHE_TTL_MS = 15_000;
  app.get('/v1/events', async (_req: DomainValue, reply: DomainValue) => {
    if (process.env.NODE_ENV !== 'production') {
      return cityEventBoard(pool);
    }
    reply.header('cache-control', 'public, max-age=15');
    const now = Date.now();
    if (eventsCache.value && now - eventsCache.at < EVENTS_CACHE_TTL_MS) {
      return eventsCache.value;
    }
    if (!eventsCache.inflight) {
      eventsCache.inflight = Promise.resolve(cityEventBoard(pool))
        .then((val) => {
          eventsCache.value = val;
          eventsCache.at = Date.now();
          return val;
        })
        .finally(() => { eventsCache.inflight = null; });
    }
    return eventsCache.inflight;
  });
  app.get('/v1/results', async () => ({ results: await resultsBoard(pool) }));
  app.get('/v1/fairness', async () => fairnessBoard(pool));

  app.get('/v1/mentor', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Mentor.mentorBoard(ch, client)));
  app.post('/v1/mentor/seeking', { preHandler: auth }, async (req: DomainValue) => {
    const on = parseToggle(req.body?.on);
    return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mentor.seekMentor(ch, on, client, h));
  });
  app.post('/v1/mentor/offer/:characterId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mentor.offerMentor(ch, req.params.characterId, client, h)));
  app.post('/v1/mentor/accept/:mentorCharId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mentor.acceptMentor(ch, req.params.mentorCharId, client, h)));
  app.post('/v1/mentor/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mentor.claimMentor(ch, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const msRow = (await client.query('SELECT mentor_account FROM mentorships WHERE protege_account=$1', [req.user.sub])).rows[0];
        const mentorRow = msRow?.mentor_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [msRow.mentor_account])).rows[0]
          : null;
        const ids = [...new Set([meRow?.id, mentorRow?.id].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        const curMe = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const curMs = (await client.query('SELECT mentor_account FROM mentorships WHERE protege_account=$1', [req.user.sub])).rows[0];
        const curMentor = curMs?.mentor_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [curMs.mentor_account])).rows[0]
          : null;
        if ((curMe?.id || null) !== (meRow?.id || null)
          || (curMs?.mentor_account || null) !== (msRow?.mentor_account || null)
          || (curMentor?.id || null) !== (mentorRow?.id || null)) {
          throw new G.GameError('contention', 'The streets got crowded for a second — try that again.');
        }
        const acctIds = [...new Set([req.user.sub, curMs?.mentor_account].filter(Boolean))].sort();
        for (const aid of acctIds) await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
        return {
          meCharId: curMe?.id || null,
          mentorAccount: curMs?.mentor_account || null,
          mentorCharId: curMentor?.id || null,
        };
      },
      afterAccountLock: async (client: PoolClientLike, _accountId: DomainValue, ch: CharacterRecord, prelockState: DomainValue) => {
        if (!prelockState || ch.id !== prelockState.meCharId) {
          throw new G.GameError('contention', 'The streets got crowded for a second — try that again.');
        }
        const ms = (await client.query('SELECT mentor_account FROM mentorships WHERE protege_account=$1 FOR UPDATE', [ch.account_id])).rows[0];
        if ((ms?.mentor_account || null) !== prelockState.mentorAccount) {
          throw new G.GameError('contention', 'The streets got crowded for a second — try that again.');
        }
        if (prelockState.mentorAccount) {
          const curMentor = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [prelockState.mentorAccount])).rows[0];
          if ((curMentor?.id || null) !== prelockState.mentorCharId) {
            throw new G.GameError('contention', 'The streets got crowded for a second — try that again.');
          }
        }
      },
    }));
  app.post('/v1/mentor/gift/:protegeCharId', { preHandler: auth }, async (req: DomainValue) =>
    G.withTwoCharacters(pool, req.user.sub, req.params.protegeCharId, (ch: CharacterRecord, protege: DomainValue, client: PoolClientLike, h: ActionContext) => Mentor.mentorGift(ch, protege, client, h), { requireKnown: true }));
  app.post('/v1/mentor/welcome/:protegeCharId', { preHandler: auth }, async (req: DomainValue) =>
    G.withTwoCharacters(pool, req.user.sub, req.params.protegeCharId, (ch: CharacterRecord, protege: DomainValue, client: PoolClientLike, h: ActionContext) => Mentor.mentorWelcome(ch, protege, client, h), { meet: false }));
  app.get('/v1/leaderboard/mentors', { preHandler: auth }, async () => Mentor.mentorLeaderboard(pool));

  app.get('/v1/streak', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Streak.streakBoard(ch, client)));
  app.post('/v1/streak/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Streak.claimStreak(ch, client, h)));
  app.get('/v1/leaderboard/streak', { preHandler: auth }, async () => Streak.streakLeaderboard(pool));

  app.get('/v1/circle', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Circle.circleBoard(client, ch, cluster.onlineIds())));
  app.get('/v1/live', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Collision.collisionBoard(client, ch, cluster.onlineIds())));
  app.get('/v1/explore', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Explore.exploreBoard(client, ch, h.acct, h.owned, { onlineAccounts: cluster.onlineAccounts() })));

  app.get('/v1/primetime', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Prime.primeTimeBoard(client, ch, h)));
  app.post('/v1/primetime/answer', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      G.assertStreetActor(ch, { msgs: {
        jailed: 'No answering the Prime Time call from lockup.',
        safe: 'Step out of the safehouse before answering Prime Time.',
        witpro: 'No Prime Time appearances under witness protection.',
        hosp: "You're laid up under the Doc's care — recover before answering Prime Time.",
      } });
      return Prime.answerCall(ch, client, h);
    }));
  app.post('/v1/primetime/round', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      G.assertStreetActor(ch, { msgs: {
        jailed: 'No buying Happy Hour rounds from lockup.',
        safe: 'Step out of the safehouse before buying Happy Hour rounds.',
        witpro: 'No Happy Hour appearances under witness protection.',
        hosp: "You're laid up under the Doc's care — recover before buying a round.",
      } });
      return Prime.buyRound(ch, client, h);
    }));
  app.post('/v1/primetime/siege', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      G.assertStreetActor(ch, { msgs: {
        jailed: 'No storming the gates from lockup.',
        safe: 'Step out of the safehouse before joining the siege.',
        witpro: 'No joining the siege under witness protection.',
        hosp: "You're laid up under the Doc's care — recover before joining the siege.",
      } });
      return Prime.joinSiege(ch, client, h);
    }));

  app.get('/v1/vouches', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Vouch.vouchBoard(client, ch)));
  app.post('/v1/vouch/:characterId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Vouch.giveVouch(ch, req.params.characterId, client, h)));
  app.delete('/v1/vouch/:characterId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Vouch.revokeVouch(ch, req.params.characterId, client)));
  app.get('/v1/leaderboard/vouches', { preHandler: auth }, async () => Vouch.vouchLeaderboard(pool));
}
