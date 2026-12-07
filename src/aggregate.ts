import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE BOARD AGGREGATOR — the shared core behind every screen that folds its reads into one.

const RESERVED = new Set(['character', 'boards', 'failed']);
const validated = new WeakSet();
const assertMap = (boards: DomainValue) => {
  if (validated.has(boards)) return;
  const seen = new Set<DomainValue>();
  for (const [key, route] of boards) {
    if (RESERVED.has(key)) {
      throw new Error(`board key "${key}" (${route}) collides with the readCharacter envelope — `
        + `it would silently replace that field on this screen. Rename the KEY (the route is free to `
        + `keep its name; several keys already differ from their route's last segment).`);
    }
    if (seen.has(key)) throw new Error(`duplicate board key "${key}" (${route}) — one would shadow the other`);
    seen.add(key);
  }
  validated.add(boards);
};

export async function runBoards(boards: DomainValue, ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue = {}) {
  assertMap(boards);
  const out: DomainValue = { boards: boards.length, failed: [] };
  const txn = !h.readOnly;
  for (const [key, route, call] of boards) {
    let sp = false;
    if (txn) { try { await client.query('SAVEPOINT board_agg'); sp = true; } catch { /* pg-mem: no savepoints */ } }
    try {
      out[key] = await call(ch, client, h, ctx);
      if (sp) await client.query('RELEASE SAVEPOINT board_agg');
    } catch (e: DomainValue) {
      if (sp) { try { await client.query('ROLLBACK TO SAVEPOINT board_agg'); } catch { /* the txn is already gone */ } }
      out[key] = null;
      out.failed.push(key);
      console.error(`board ${key} (${route}) failed (non-fatal)`, e?.code || e);
    }
  }
  return out;
}
