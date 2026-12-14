import type { DomainValue } from '../types.ts';
// Compact Content Desk routes (/v1/content and instance lifecycle fail-closed surfaces).
import * as G from '../game.ts';

function unavailable(reply: DomainValue, code: string, message: string, status = 404) {
  return reply.code(status).send({ error: code, message });
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.get('/v1/content', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async () => ({
      experiences: [],
      lobbies: [],
      instances: [],
      crafting: [],
      storyFlags: [],
    })));

  app.post('/v1/content/:namespace/instances', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    await G.readCharacter(pool, req.user.sub, async () => ({}));
    const ns = typeof req.params?.namespace === 'string' ? req.params.namespace : '';
    return unavailable(reply, 'content_bundle_unavailable', `No active authored content bundle exists for "${ns}".`);
  });

  app.get('/v1/content/instances/:instanceId', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    await G.readCharacter(pool, req.user.sub, async () => ({}));
    return unavailable(reply, 'content_instance_not_found', 'That authored case instance is not active on your desk.');
  });

  for (const verb of ['join', 'act', 'consent', 'leave', 'claim', 'release', 'notes', 'quality']) {
    app.post(`/v1/content/instances/:instanceId/${verb}`, { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
      await G.readCharacter(pool, req.user.sub, async () => ({}));
      return unavailable(reply, 'content_instance_not_found', 'That authored case instance is no longer active on your desk.');
    });
  }

  app.post('/v1/content/:namespace/exchange/list', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    await G.readCharacter(pool, req.user.sub, async () => ({}));
    return unavailable(reply, 'content_exchange_unavailable', 'No active content exchange catalog exists for that namespace.');
  });
}
