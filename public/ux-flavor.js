(() => {
  const esc = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const clean = (v, fallback = '') => {
    if (v == null || v === '') return fallback;
    const s = String(v).trim();
    return s ? esc(s) : fallback;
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
      () => 'Tin cup, cold bench, and plenty of time to review your escape options.',
      () => 'The turnkey says the paperwork takes a minute. Review prison work or make a break.',
      () => 'Locked down for now — check the yard, work the shift, or test the bars.',
      () => 'Three squares and a view of the bars. Review prison work and escape options.',
      () => 'The city is still spinning outside; review prison work and escape options.',
    ],
    hospital: [
      () => 'Stitched up on a tab the Doc never forgets. Review recovery at the Doc.',
      () => 'Smells like ether and bad decisions — review recovery at the Doc.',
      () => 'The Doc says sit still; the street says hurry up. Review recovery at the Doc.',
      () => 'Bandaged, billed, and upright enough to plan the payback. Review recovery at the Doc.',
      () => 'A quiet bed and a loud invoice. Review recovery at the Doc.',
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
