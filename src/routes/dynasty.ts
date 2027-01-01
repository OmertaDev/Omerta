import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Progression, Skills, Mastery, Comeback, Campaigns, Dynasty, Soldiers, Secrets & Collections routes.
import * as G from '../game.ts';
import * as S from '../social.ts';
import { collectVictimDeathExternalCharIds, preLockVictimDeathCharacters } from '../social/estate.ts';
import * as W from '../growth.ts';
import * as Skills from '../skills.ts';
import * as Mastery from '../mastery.ts';
import * as Career from '../career.ts';
import * as Book from '../book.ts';
import * as Emission from '../emission.ts';
import * as Campaigns from '../campaigns.ts';
import * as Bloodline from '../bloodline.ts';
import * as Dynasty from '../dynasty.ts';
import * as Soldiers from '../soldiers.ts';
import * as Secrets from '../secrets.ts';
import * as Collection from '../collection.ts';
import * as Firsts from '../firsts.ts';
import * as Shipment from '../shipment.ts';
import { comebackBoard, claimComeback } from '../comeback.ts';
import { jailed, hospitalized, safeHoused, witproActive } from '../rules.ts';

function assertRouteActorFree(ch: CharacterRecord, label: string) {
  if (jailed(ch)) throw new G.GameError('jailed', `Cannot ${label} from lockup.`);
  if (hospitalized(ch)) throw new G.GameError('hosp', `Recover from the hospital before you ${label}.`);
  if (safeHoused(ch)) throw new G.GameError('safe', `Surface from the safehouse before you ${label}.`);
  if (witproActive(ch)) throw new G.GameError('witpro', `Cannot ${label} under witness protection.`);
}

interface DynastyRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  closeAccountSockets: (accountId: string, code: number, reason: string) => void;
}

type RouteReq = FastifyRequest<{
  Params: Record<string, string>;
  Querystring: Record<string, string | undefined>;
  Body?: Record<string, unknown>;
}>;

interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth, closeAccountSockets }: DynastyRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  // ── Skills & Mastery ──
  app.get('/v1/skills', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, _client: PoolClientLike, h: ActionContext) => Skills.skillsBoard(ch, h)));
  app.get('/v1/mastery', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.masteryBoard(ch, client, h)));
  app.post('/v1/mastery/trait/:trackId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.chooseTrait(ch, req.params.trackId, req.body?.trait ?? req.body?.traitId, client, h)));
  app.post('/v1/mastery/seal/:trackId/equip', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.equipSkillSeal(ch, req.params.trackId, client, h)));
  app.post('/v1/mastery/seal/:trackId/activate', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.activateSkillSeal(ch, req.params.trackId, client, h)));
  app.get('/v1/diaries', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.diariesBoard(ch, client, h)));
  app.post('/v1/diaries/:district/:tier/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mastery.claimSkillDiary(ch, req.params.district, req.params.tier, client, h)));
  app.post('/v1/skills/respec', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Skills.respecSkills(ch, client, h, { currency: req.body?.currency })));
  app.post('/v1/skills/active/:ability', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Skills.useActive(ch, req.params.ability, client, h)));
  app.post('/v1/skills/respec/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Skills.respecOne(ch, req.params.id, client, h, { currency: req.body?.currency })));
  app.post('/v1/skills/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Skills.learnSkill(ch, req.params.id, client, h)));

  // ── Comeback ──
  app.get('/v1/comeback', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) =>
      comebackBoard(client, ch)).then((r: Record<string, unknown>) => { const { character: _c, ...rest } = r; return rest; }));
  app.post('/v1/comeback/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      claimComeback(ch, client, h)));

  // ── M4: Growth, Missions, Daily, Career, Book & Profile ──
  app.post('/v1/path', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.choosePath(ch, req.body?.path, client, h)));
  app.post('/v1/respec', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      W.respec(ch, { muscle: req.body?.muscle, cunning: req.body?.cunning, speed: req.body?.speed, currency: req.body?.currency }, client, h)));
  app.post('/v1/heist', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.heist(ch, client, h)));
  app.post('/v1/missions/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.doMission(ch, req.params.id, client, h, req.body?.puzzle)));
  app.get('/v1/daily', { preHandler: auth }, async (req) => {
    const me = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [subOf(req)])).rows[0];
    if (!me) throw new G.GameError('no_character', 'Create a character first.');
    return W.getDaily(pool, me.id);
  });
  app.post('/v1/daily/:id/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.claimDaily(ch, req.params.id, client, h)));
  app.post('/v1/daily/:id/reroll', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.rerollDaily(ch, req.params.id, client, h)));
  app.get('/v1/onboard', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.onboardBoard(ch, h, client)));
  app.get('/v1/career', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Career.careerBoard(ch, client, h)));
  app.get('/v1/book', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Book.bookBoard(ch, client, h)));
  app.post('/v1/book/chapters/:id/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Book.claimBookChapter(ch, req.params.id, client, h)));
  app.post('/v1/career/:taskId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Career.claimCareer(ch, req.params.taskId, client, h)));
  app.post('/v1/referral/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      if (h.acct?.agent_flag) throw new G.GameError('agent', 'Agent accounts cannot claim a referrer.');
      return W.claimReferral(ch, req.body?.code, client, h);
    }));
  app.get('/v1/profile', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.myProfile(ch, client, h)));
  app.post('/v1/identity/bio', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.setBio(ch, req.body?.bio, client, h)));
  app.get('/v1/wage', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Emission.wageBoard(client, ch, h.acct)));

  // ── Campaigns, Bloodline & Dynasty ──
  app.get('/v1/campaigns', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Campaigns.campaignBoard(ch, client, h)));
  app.post('/v1/campaigns/:id/start', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Campaigns.startCampaign(ch, req.params.id, client, h)));
  app.post('/v1/campaigns/:id/choose', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Campaigns.chooseCampaign(ch, req.params.id, req.body?.branch, client, h)));
  app.post('/v1/campaigns/:id/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Campaigns.claimCampaign(ch, req.params.id, client, h)));
  app.get('/v1/bloodline', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Bloodline.bloodlineBoard(ch, client, h)));
  app.get('/v1/dynasty', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Dynasty.dynastyBoard(ch, client)));
  app.post('/v1/dynasty/propose/:characterId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.proposeMarriage(ch, req.params.characterId, client, h)));
  app.post('/v1/dynasty/accept/:accountId', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const fromAccountId = req.params.accountId;
    if (fromAccountId && fromAccountId !== sub) {
      const proposer = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [fromAccountId])).rows[0];
      if (proposer?.id) {
        return G.withTwoCharacters(
          pool,
          sub,
          String(proposer.id),
          (ch: CharacterRecord, proposerCh: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Dynasty.acceptMarriage(ch, fromAccountId, client, h, proposerCh),
          { meet: false, requireKnown: false },
        );
      }
    }
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Dynasty.acceptMarriage(ch, fromAccountId, client, h, null));
  });
  app.post('/v1/dynasty/divorce', { preHandler: auth }, async (req) => {
    const targetAccountId = typeof req.body?.targetAccountId === 'string'
      ? req.body.targetAccountId
      : (typeof req.body?.accountId === 'string' ? req.body.accountId : (req.query?.targetAccountId || null));
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Dynasty.divorceMarriage(ch, client, h, targetAccountId));
  });
  app.post('/v1/dynasty/crown', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.crownDynasty(ch, client, h)));
  app.post('/v1/dynasty/consigliere/:characterId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.nameConsigliere(ch, req.params.characterId, client, h)));
  app.post('/v1/dynasty/consigliere/accept/:accountId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.acceptConsigliere(ch, req.params.accountId, client, h)));
  app.delete('/v1/dynasty/consigliere', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Dynasty.endConsigliere(ch, client, req.query?.role || req.body?.role || null)));
  app.get('/v1/dynasty/heirlooms', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Dynasty.heirloomVaultStatus(client, ch.account_id)));
  app.post('/v1/dynasty/vault-annex', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.buyVaultAnnex(ch, client, h)));
  app.post('/v1/dynasty/heirlooms', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Dynasty.setHeirlooms(ch, { gun: req.body?.gun, gunId: req.body?.gunId, carId: req.body?.carId }, client, h)));
  app.post('/v1/dynasty/heirlooms/inscribe', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Dynasty.inscribeHeirloom(ch, { inscription: req.body?.inscription, text: req.body?.text }, client, h)));
  app.post('/v1/dynasty/retire', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    let prelockedChars = new Set<string>();
    const r = await G.withCharacter(pool, sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      if (safeHoused(ch)) throw new G.GameError('safe', 'Surface from the safehouse before retiring.');
      if (witproActive(ch)) throw new G.GameError('witpro', 'Cannot retire while under witness protection.');
      if (!prelockedChars.has(String(ch.id))) {
        throw new G.GameError('contention', 'Character state shifted before lock — retry.');
      }
      const liveExternal = await collectVictimDeathExternalCharIds(client, String(ch.id));
      if (liveExternal.some((cid) => !prelockedChars.has(cid))) {
        throw new G.GameError('contention', 'External estate counterparties shifted before lock — retry.');
      }
      const openMainEvent = (await client.query(
        "SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_char=$1 OR b_char=$1) LIMIT 1",
        [ch.id],
      )).rows[0];
      if (openMainEvent) {
        throw new G.GameError('booked', 'Wait until your booked Main Event settles before retiring.');
      }
      return S.retireElder(ch, { heirName: req.body?.heirName, name: req.body?.name }, client, h, prelockedChars);
    }, {
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        const me = (await client.query(
          'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
          [accountId],
        )).rows[0];
        prelockedChars = me?.id
          ? await preLockVictimDeathCharacters(client, String(me.id))
          : new Set<string>();
        return { prelockedChars };
      },
    });
    closeAccountSockets(sub, 4009, 'retired');
    return r;
  });
  app.post('/v1/dynasty/doctrine', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Dynasty.chooseBloodlineDoctrine(ch, { doctrine: req.body?.doctrine, doctrineId: req.body?.doctrineId, id: req.body?.id }, client, h)));
  app.post('/v1/dynasty/vendetta/unmask', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Dynasty.unmaskVendetta(ch, { vendettaId: req.body?.vendettaId, id: req.body?.id }, client, h)));

  // ── Soldiers, Secrets, Collections, Firsts, Shipments & Social ──
  app.get('/v1/soldiers', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Soldiers.soldierBoard(ch, client, h.acct)));
  app.post('/v1/soldiers/hire', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Soldiers.hireSoldier(ch, client, h)));
  app.post('/v1/soldiers/:id/assign', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Soldiers.assignSoldier(ch, req.params.id, client, { duty: req.body?.duty })));
  app.post('/v1/soldiers/unassign', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Soldiers.unassignSoldier(ch, client, { duty: req.body?.duty })));
  app.delete('/v1/soldiers/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Soldiers.dismissSoldier(ch, req.params.id, client)));
  app.get('/v1/secrets', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Secrets.secretsBoard(ch, client)));
  app.post('/v1/wire/dig/:targetId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Secrets.digSecret(ch, req.params.targetId, client, h, { currency: req.body?.currency })));
  app.post('/v1/secrets/:id/extort', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Secrets.extortSecret(ch, req.params.id, req.body?.demand, client, h)));
  app.post('/v1/secrets/:id/pay', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const s = (await pool.query(
      'SELECT holder_character FROM secrets WHERE id=$1 AND target_account=$2',
      [req.params.id, sub],
    )).rows[0];
    if (!s) throw new G.GameError('no_secret', 'That page has already turned.');
    return G.withTwoCharacters(pool, sub, String(s.holder_character),
      (ch: CharacterRecord, holder: CharacterRecord, client: PoolClientLike, h: ActionContext) => Secrets.payHush(ch, holder, req.params.id, client, h), { meet: false, requireKnown: false });
  });
  app.post('/v1/secrets/:id/expose', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const me = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    if (!me) throw new G.GameError('no_character', 'Create a character first.');
    const s = (await pool.query(
      'SELECT target_account FROM secrets WHERE id=$1 AND holder_character=$2 AND expires_at > now()',
      [req.params.id, me.id],
    )).rows[0];
    if (!s) throw new G.GameError('no_secret', 'That page has already turned.');
    const mark = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [s.target_account])).rows[0];
    if (!mark) throw new G.GameError('gone', 'The dirt died with them.');
    return G.withTwoCharacters(pool, sub, String(mark.id),
      (ch: CharacterRecord, markCh: CharacterRecord, client: PoolClientLike, h: ActionContext) => Secrets.exposeSecret(ch, markCh, req.params.id, client, h), { meet: false, requireKnown: true });
  });
  app.post('/v1/secrets/:id/sell', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Secrets.sellSecretToBroker(ch, req.params.id, client, h)));
  app.get('/v1/collection', { preHandler: auth }, async (req) => Collection.collectionBoard(pool, subOf(req)));
  app.post('/v1/collection/:category/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Collection.claimCollectionMilestone(ch, req.params.category, req.body?.tier, client, h)));
  app.get('/v1/firsts', { preHandler: auth }, async (req) => Firsts.firstsBoard(pool, subOf(req)));
  app.get('/v1/shipment', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Shipment.shipmentBoard(ch, client, h)));
  app.post('/v1/shipment/take', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Shipment.takeShipment(ch, client, h)));
  app.post('/v1/shipment/commission/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Shipment.commissionPiece(ch, req.params.id, client, h)));
  app.post('/v1/onboard/:taskId/claim', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const preverified = await W.prepareOnboardClaim(pool, sub, req.params.taskId);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      W.claimOnboard(ch, req.params.taskId, client, h, preverified));
  });
  app.get('/v1/social', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const me = (await pool.query('SELECT id, name, respect, path FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    return W.socialBoard(pool, sub, me);
  });
  app.post('/v1/social/:taskId/claim', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const mode = (process.env.SOCIAL_VERIFY_MODE || 'off').toLowerCase();
    if (mode !== 'trust' && mode !== 'live') {
      throw new G.GameError('social_off', 'Word-of-mouth rewards are not active on this server yet. You can still share the game.');
    }
    const preverified = await W.prepareSocialClaim(pool, sub, req.params.taskId, req.body?.proof);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const m = (process.env.SOCIAL_VERIFY_MODE || 'off').toLowerCase();
      if (m !== 'trust' && m !== 'live') {
        throw new G.GameError('social_off', 'Word-of-mouth rewards are not active on this server yet. You can still share the game.');
      }
      if (h.acct?.agent_flag) throw new G.GameError('agent', "Agent accounts don't earn word-of-mouth rewards.");
      assertRouteActorFree(ch, 'claim social rewards');
      return W.claimSocial(ch, req.params.taskId, req.body?.proof, client, h, preverified);
    });
  });
  app.post('/v1/social/boost/:kind', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const mode = (process.env.SOCIAL_VERIFY_MODE || 'off').toLowerCase();
    if (mode !== 'trust' && mode !== 'live') {
      throw new G.GameError('social_off', 'Word-of-mouth boosts are not active on this server yet. You can still share the game.');
    }
    const preverified = await W.prepareSocialBoostClaim(pool, sub, req.params.kind, req.body?.proof);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const m = (process.env.SOCIAL_VERIFY_MODE || 'off').toLowerCase();
      if (m !== 'trust' && m !== 'live') {
        throw new G.GameError('social_off', 'Word-of-mouth boosts are not active on this server yet. You can still share the game.');
      }
      if (h.acct?.agent_flag) throw new G.GameError('agent', "Agent accounts don't earn word-of-mouth boosts.");
      assertRouteActorFree(ch, 'claim social boosts');
      return W.claimSocialBoost(ch, req.params.kind, req.body?.proof, client, h, preverified);
    });
  });
}
