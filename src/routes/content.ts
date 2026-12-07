import type { DomainValue } from '../types.ts';
// Compact Content Desk route (/v1/content).
import * as G from '../game.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.get('/v1/content', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async () => ({
      experiences: [],
      lobbies: [],
      instances: [],
      crafting: [],
      storyFlags: [],
    })));
}
