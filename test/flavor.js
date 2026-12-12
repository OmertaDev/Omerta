// E3 — Dry-Wit Flavor Text (public/ux-flavor.js).
// Verifies >= 3 variants per kind, deterministic selection, no "undefined", and HTML escaping.
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/ux-flavor.js', import.meta.url), 'utf8');
const ctx = { window: {} };
ctx.globalThis = ctx;
vm.runInNewContext(src, ctx);

const flavor = ctx.window.OmertaFlavor;
assert.ok(flavor && typeof flavor.line === 'function', 'window.OmertaFlavor.line is exposed');

const KINDS = ['success', 'fail', 'bust', 'alleySlip', 'jail', 'hospital'];
for (const kind of KINDS) {
  assert.ok(Array.isArray(flavor.VARIANTS[kind]) && flavor.VARIANTS[kind].length >= 3,
    `${kind} has at least 3 variants (found ${flavor.VARIANTS[kind]?.length})`);

  // Collect outputs across many seeds to verify >= 3 distinct lines are reachable
  const seen = new Set();
  for (let i = 0; i < 60; i++) {
    const out = flavor.line(kind, { crimeId: `crime_${i % 7}`, idempotencyKey: `key_${i}` });
    assert.ok(typeof out === 'string' && out.length > 0, `${kind} produces non-empty text`);
    assert.ok(!out.includes('undefined'), `${kind} never prints "undefined"`);
    assert.ok(!out.includes('null'), `${kind} never prints "null"`);
    seen.add(out);
  }
  assert.ok(seen.size >= 3, `${kind} selects across >= 3 distinct variants (saw ${seen.size})`);

  // Deterministic for same crimeId + idempotencyKey
  const a = flavor.line(kind, { crimeId: 'pickpocket', idempotencyKey: 'abc-123' });
  const b = flavor.line(kind, { crimeId: 'pickpocket', idempotencyKey: 'abc-123' });
  assert.equal(a, b, `${kind} selection is deterministic`);
}

// HTML escaping on user-controlled context fields
const xss = '<img src=x onerror=alert(1)>';
for (let i = 0; i < 20; i++) {
  const out = flavor.line('success', { crimeId: 'pickpocket', idempotencyKey: `xss-${i}`, victim: xss });
  assert.ok(!out.includes('<img'), 'HTML tags in context are escaped');
  assert.ok(!out.includes('>'), 'closing angle brackets are escaped');
}

// Unknown kind fails gracefully
assert.equal(flavor.line('nonexistent_kind', {}), '');
assert.equal(flavor.line(undefined, undefined), '');

console.log('flavor: PASS');
