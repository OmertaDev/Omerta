import { buildServer as buildRealServer } from '../src/server.ts';

export async function buildServer(...args) {
  return buildRealServer(...args);
}
