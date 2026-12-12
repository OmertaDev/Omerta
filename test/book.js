// Track C: The Book (server-defined 9-chapter progression, progressive tab gate for new characters,
// skyline weenies, Commission chair field, and opsCoach census metrics).
process.env.MOD_KEY = 'test-mod-key';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, body, headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  return { token, id: me.id, me };
};

// 1. /v1/rules publishes book catalog
const rulesR = await call('GET', '/v1/rules');
assert.equal(rulesR.code, 200);
const chapters = rulesR.body.book?.chapters || rulesR.body.book?.CHAPTERS;
assert(Array.isArray(chapters), 'rules.book chapters published');
assert.equal(chapters.length, 9, '9 chapters matching RANKS');

// 2. New gen-1 character gets book projection + bookGated=true (created >= TAB_GATE_FROM)
const rookie = await mk('BookRookie');
assert(rookie.me.book && rookie.me.book.chapter, 'view().book populated');
assert.equal(rookie.me.book.chapter.idx, 0, 'L1 starts in chapter 0');
assert(rookie.me.book.mission && typeof rookie.me.book.mission.title === 'string', 'current mission populated');
assert.equal(rookie.me.bookGated, true, 'new gen-1 character is tab-gated');

// 3. Pre-cutoff character and gen-2 heir are NOT tab-gated
const veteran = await mk('OldVet');
await pool.query("UPDATE characters SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1", [veteran.id]);
const vetMe = (await call('GET', '/v1/me', { token: veteran.token })).body.character;
assert.equal(vetMe.bookGated, false, 'pre-cutoff character keeps all tabs');

const heir = await mk('SecondGen');
await pool.query('UPDATE characters SET generation = 2 WHERE id = $1', [heir.id]);
const heirMe = (await call('GET', '/v1/me', { token: heir.token })).body.character;
assert.equal(heirMe.bookGated, false, 'gen-2 heir keeps all tabs');

// 4. GET /v1/book returns full chapter tree and skyline weenies
const bookR = await call('GET', '/v1/book', { token: rookie.token });
assert.equal(bookR.code, 200, `GET /v1/book: ${JSON.stringify(bookR.body)}`);
assert.equal(bookR.body.chapters.length, 9);
assert(Array.isArray(bookR.body.weenies) && bookR.body.weenies.length >= 3, 'skyline weenies returned');

// 5. /v1/home includes book board
const homeR = await call('GET', '/v1/home', { token: rookie.token });
assert.equal(homeR.code, 200);
assert(homeR.body.book && Array.isArray(homeR.body.book.weenies), '/v1/home embeds book');

// 6. /v1/commission includes optional chair field
const commR = await call('GET', '/v1/commission');
assert.equal(commR.code, 200);
assert('chair' in commR.body, '/v1/commission exposes chair');

// 7. /v1/mod/coach includes book census metrics
const coachR = await call('GET', '/v1/mod/coach', { headers: { 'x-mod-key': 'test-mod-key' } });
assert.equal(coachR.code, 200, `coach census: ${JSON.stringify(coachR.body)}`);
assert(coachR.body.book && Array.isArray(coachR.body.book.chapters), 'opsCoach returns book census');
assert.equal(coachR.body.book.chapters.length, 9);

// 8. Zero ledger drift (Book is read-only projection, zero faucets)
const inv = await runLedgerInvariants(pool, { alert: false });
for (const c of inv.checks) {
  assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0`);
}

console.log('✓ book (9 chapters, HUD projection, new-char tab gate, skyline weenies, opsCoach census) passed');
await app.close();
