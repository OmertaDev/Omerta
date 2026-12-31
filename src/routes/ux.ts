import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Authenticated UX companion, crew workspace/community, mentor subjects, investigation/story
// reader, questing legacy, and community mystery workshop routes (Wave 23 #63).
import * as G from '../game.ts';
import * as Crew from '../crew.ts';
import { submitPlayerFeedback, listPlayerFeedback, updateFeedbackStatus } from '../feedback.ts';
import {
  tacticsBoard,
  createBuildCode,
  resolveBuildCode,
  horizonsBoard,
  crewWorkspaceBoard,
  mutateCrewWorkspace,
  crewCommunityBoard,
  mutateCrewCommunity,
  crewPortraitSvg,
  crewOperationPlayback,
  mentorSubjectsBoard,
  saveMentorSubjects,
  investigationsCatalog,
  investigationDetail,
  investigationHint,
  investigationItemsBoard,
  storyOverview,
  storyCaseDetail,
  questingBoard,
  submitQuestingPractice,
  questWorkshopBoard,
  createCommunityMystery,
  getCommunityMystery,
  publishCommunityMystery,
  solveCommunityMystery,
  rateCommunityMystery,
  communityMysteryByCode,
  featuredCommunityCase,
} from '../ux.ts';

const stripChar = (r: DomainValue) => {
  const { character: _c, ...rest } = r;
  return rest;
};

const OPTIONAL_CREW_FIRST_CHARACTER_LOCKS = Object.freeze({
  beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
    const snapshot = (await client.query(
      'SELECT crew_id FROM crew_members WHERE account_id=$1',
      [accountId],
    )).rows[0];
    if (!snapshot) return null;
    const crew = (await client.query(
      'SELECT id FROM crews WHERE id=$1 FOR UPDATE',
      [snapshot.crew_id],
    )).rows[0];
    return crew?.id || null;
  },
  afterAccountLock: async (client: PoolClientLike, accountId: DomainValue, _character: DomainValue, crewId: DomainValue) => {
    const membership = (await client.query(
      'SELECT crew_id FROM crew_members WHERE account_id=$1 FOR UPDATE',
      [accountId],
    )).rows[0];
    const currentCrewId = membership?.crew_id || null;
    if (currentCrewId !== crewId) {
      throw new G.GameError('crew_changed', 'Your Crew membership changed during this action.');
    }
  },
});

function communityLockHooks(body: DomainValue) {
  const type = typeof body?.type === 'string' ? body.type.trim() : '';
  if (type !== 'manual' && type !== 'crest') return null;
  const scope = body?.scope === 'family' ? 'family' : body?.scope === 'crew' ? 'crew' : 'auto';
  if (scope === 'family') return null;
  return scope === 'crew' ? Crew.CREW_FIRST_CHARACTER_LOCKS : OPTIONAL_CREW_FIRST_CHARACTER_LOCKS;
}

function hasNulByte(val: unknown): boolean {
  if (typeof val === 'string') return val.includes('\0');
  if (Array.isArray(val)) return val.some(hasNulByte);
  if (val && typeof val === 'object') return Object.values(val).some(hasNulByte);
  return false;
}

async function rejectNulInput(req: { params?: unknown; query?: unknown; body?: unknown }): Promise<void> {
  if (hasNulByte(req.params) || hasNulByte(req.query) || hasNulByte(req.body)) {
    throw new G.GameError('bad_request', 'Invalid control character in input.');
  }
}

export function register(app: DomainValue, { pool, auth, modAuth }: DomainValue) {
  const authed = [auth, rejectNulInput];
  app.get('/v1/ux/tactics', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      tacticsBoard(client, ch, h, req.query || {}),
    ).then(stripChar));

  app.post('/v1/ux/tactics/share', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      createBuildCode(client, ch, h, (req.body || {}) as Record<string, unknown>),
    ).then(stripChar));

  app.get('/v1/ux/tactics/code/:code', { preHandler: authed }, async (req: DomainValue) =>
    resolveBuildCode(pool, req.params.code));

  app.get('/v1/ux/horizons', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      horizonsBoard(client, ch, h),
    ).then(stripChar));

  app.get('/v1/ux/crew-workspace', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      crewWorkspaceBoard(client, ch, req.query || {}),
    ).then(stripChar));

  app.post('/v1/ux/crew-workspace', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      mutateCrewWorkspace(client, ch, req.body || {}),
    ).then(stripChar));

  app.get('/v1/ux/community', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      crewCommunityBoard(client, ch, req.query || {}),
    ).then(stripChar));

  app.post('/v1/ux/community', { preHandler: authed }, async (req: DomainValue, reply: DomainValue) => {
    try {
      const out = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
        mutateCrewCommunity(client, ch, req.body || {}), communityLockHooks(req.body));
      return stripChar(out);
    } catch (e: DomainValue) {
      if (e?.code === 'community_conflict') {
        return reply.code(409).send({ error: 'community_conflict', message: e.message });
      }
      throw e;
    }
  });

  app.get('/v1/ux/community/portraits/:id', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      crewPortraitSvg(client, ch, req.params.id, req.query || {}),
    ).then(stripChar));

  app.get('/v1/ux/community/operations/:id/playback', { preHandler: authed }, async (req: DomainValue, reply: DomainValue) => {
    try {
      const out = await G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
        crewOperationPlayback(client, ch, req.params.id, req.query || {}),
      );
      return stripChar(out);
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string } | null;
      if (err?.code === 'not_found') {
        return reply.code(404).send({ error: 'not_found', message: err.message || 'Operation record not found.' });
      }
      throw e;
    }
  });

  app.get('/v1/ux/mentor-subjects', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      mentorSubjectsBoard(client, ch),
    ).then(stripChar));

  app.post('/v1/ux/mentor-subjects', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      saveMentorSubjects(client, ch, req.body || {}),
    ).then(stripChar));

  app.get('/v1/ux/investigations', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      investigationsCatalog(client, req.user.sub, ch),
    ).then(stripChar));

  app.get('/v1/ux/investigations/:graphId', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      investigationDetail(client, req.user.sub, ch, req.params.graphId),
    ).then(stripChar));

  app.get('/v1/ux/investigations/:graphId/nodes/:nodeId/hints/:level', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      investigationHint(client, req.user.sub, ch, req.params.graphId, req.params.nodeId, req.params.level),
    ).then(stripChar));

  app.get('/v1/ux/investigation-items', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      investigationItemsBoard(client, req.user.sub, ch),
    ).then(stripChar));

  app.get('/v1/ux/story', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      storyOverview(client, req.user.sub, ch),
    ).then(stripChar));

  app.get('/v1/ux/story/:graphId', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      storyCaseDetail(client, req.user.sub, ch, req.params.graphId),
    ).then(stripChar));

  app.get('/v1/questing', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      questingBoard(client, req.user.sub, ch),
    ).then(stripChar));

  app.post('/v1/questing/practice', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      submitQuestingPractice(client, req.user.sub, req.body || {}, ch, h),
    ).then(stripChar));

  app.get('/v1/quest-workshop', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (_ch: CharacterRecord, client: PoolClientLike) =>
      questWorkshopBoard(client, req.user.sub),
    ).then(stripChar));

  app.post('/v1/quest-workshop', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      createCommunityMystery(client, ch, req.body || {}),
    ).then(stripChar));

  app.get('/v1/quest-workshop/featured', { preHandler: rejectNulInput }, async () => ({
    featured: await featuredCommunityCase(pool),
  }));

  app.get('/v1/quest-workshop/code/:code', { preHandler: rejectNulInput }, async (req: DomainValue) =>
    communityMysteryByCode(pool, req.params.code));

  app.get('/v1/quest-workshop/:id', { preHandler: authed }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (_ch: CharacterRecord, client: PoolClientLike) =>
      getCommunityMystery(client, req.user.sub, req.params.id),
    ).then(stripChar));

  app.post('/v1/quest-workshop/:id/publish', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (_ch: CharacterRecord, client: PoolClientLike) =>
      publishCommunityMystery(client, req.user.sub, req.params.id),
    ).then(stripChar));

  app.post('/v1/quest-workshop/:id/solve', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      solveCommunityMystery(client, req.user.sub, req.params.id, req.body || {}, ch, h),
    ).then(stripChar));

  app.post('/v1/quest-workshop/:id/rate', { preHandler: authed }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      rateCommunityMystery(client, req.user.sub, req.params.id, req.body || {}, ch),
    ).then(stripChar));

  app.post('/v1/feedback', { preHandler: authed }, async (req: DomainValue) => {
    const { category, message, screen, skin, viewport, lastError } = req.body || {};
    return submitPlayerFeedback(
      pool,
      req.user.sub,
      { category, message, screen, skin, viewport, lastError },
      String(req.headers?.['user-agent'] || ''),
    );
  });

  if (modAuth) {
    const modAuthed = [modAuth, rejectNulInput];
    app.get('/v1/mod/feedback', { preHandler: modAuthed }, async (req: DomainValue) =>
      listPlayerFeedback(pool, (req.query || {}) as Record<string, unknown>));

    app.post('/v1/mod/feedback/:id/status', { preHandler: modAuthed }, async (req: DomainValue) =>
      updateFeedbackStatus(pool, req.params.id, (req.body || {}).status));
  }
}
