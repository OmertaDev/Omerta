(() => {
  // Return plain text for textContent / HTML-sink escaping; strip raw HTML tags/angle brackets
  // without HTML-entity-encoding punctuation like apostrophes or ampersands (avoiding double-escaping).
  const clean = (v, fallback = '') => {
    if (v == null || v === '') return fallback;
    const s = String(v).replace(/<[^>]*>/g, '').replace(/[<>]/g, '').trim();
    return s || fallback;
  };

  function hash32(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  const VARIANTS = {
    success: [
      (c) => `Clean hands, heavier pockets${c.mark ? ` — ${c.mark} never even looked up` : ''}.`,
      (c) => `In and out before the streetlights blinked${c.mark ? `; ${c.mark} is still checking the receipt` : ''}.`,
      () => 'The kind of quiet work accountants envy and detectives hate.',
      (c) => `No sirens, no speeches${c.mark ? `, and ${c.mark} won't be filing a complaint` : ''}.`,
      () => 'Professional courtesy: you left the door closed on the way out.',
    ],
    fail: [
      (c) => `The lock held, the luck didn't${c.mark ? ` — ${c.mark} noticed first` : ''}.`,
      () => 'Wrong alley, wrong timing, right instinct to keep moving.',
      () => 'Even the best nights hand back an empty envelope once in a while.',
      () => 'Somebody bolted it down since Tuesday. Next time bring a bigger crowbar.',
      () => 'A dry run, if anyone at the bar asks.',
    ],
    bust: [
      (c) => `Blue coats on both corners${c.mark ? ` — ${c.mark} sang before the cuffs clicked` : ''}.`,
      () => 'The desk sergeant already had your name spelled right.',
      () => 'Free room and board courtesy of the city, no mint on the pillow.',
      () => 'A badge with nothing better to do than ruin a perfectly good evening.',
      () => 'Booked, printed, and offered coffee that violates the Geneva Convention.',
    ],
    alleySlip: [
      () => 'Two fences, one garbage truck, and a rookie badge out of breath.',
      () => 'You left your shadow on the bricks and took the rest of yourself home.',
      () => 'Too fast for the cuffs, too loud for the neighbors — call it a draw.',
      () => 'The patrol car took the corner wide; you took the fire escape.',
      () => 'Rookie grace and a lucky stairwell kept your prints off the blotter.',
    ],
    jail: [
      () => 'Tin cup, cold bench, and plenty of time to measure the locks.',
      () => 'The turnkey says the paperwork takes a minute. Pull yard duty or test the bars.',
      () => 'Locked down for now — work the yard, bribe a guard, or watch for a gap.',
      () => 'Three squares, a wool blanket, and an iron view of the harbor.',
      () => 'The city keeps turning outside while the clock ticks down on cellblock four.',
    ],
    hospital: [
      () => 'Stitched up on a tab the Doc never forgets.',
      () => 'Smells like ether, wet wool, and a bad call.',
      () => 'The Doc says sit still; the street never waits.',
      () => 'Bandaged, billed, and upright enough to remember every name.',
      () => 'A quiet cot, a loud invoice, and clean gauze until you walk out.',
    ],
  };

  function line(kind, ctx = {}) {
    const k = String(kind || '');
    const list = Object.hasOwn(VARIANTS, k) ? VARIANTS[k] : null;
    if (!list || !list.length) return '';
    const safeCtx = {
      crimeId: clean(ctx && ctx.crimeId),
      mark: clean(ctx && (ctx.victim || ctx.mark)),
      district: clean(ctx && ctx.district),
    };
    const key = [
      String(kind),
      String((ctx && ctx.crimeId) ?? ''),
      String((ctx && (ctx.idempotencyKey ?? ctx.seed ?? ctx.ts)) ?? ''),
    ].join('|');
    const idx = hash32(key) % list.length;
    return String(list[idx](safeCtx) || '');
  }

  const api = Object.freeze({ line, VARIANTS });
  if (typeof window !== 'undefined') window.OmertaFlavor = api;
  if (typeof globalThis !== 'undefined') globalThis.OmertaFlavor = api;
})();
