export function landingLoader() {
  'use strict';
  /* OMERTA_LANDING_CONFIG */
  /* OMERTA_LANDING_LANGUAGES */
  /* OMERTA_LANDING_SCENES */
  /* OMERTA_PUBLIC_LANDING */
  if (new URLSearchParams(location.search).get('ui') !== 'classic') {
    document.documentElement.dataset.omertaSkin = 'retro';
    try {
      const savedTheme = localStorage.getItem('omerta_retro_theme');
      if (savedTheme === 'xbox' || savedTheme === 'winamp' || savedTheme === 'amber') {
        document.documentElement.dataset.retroTheme = savedTheme;
      }
    } catch { /* Storage is optional in restricted contexts. */ }
  }
  const $ = selector => document.querySelector(selector);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const entries = '#btn-guest, #btn-guest2, #btn-xoauth, #btn-provider, #btn-wallet-onboard';
  const status = $('#guest-status');
  const pendingAssets = new Map();
  let loading = null, ready = false, partial = false, lastTarget = null, unmount = () => {};
  const announce = text => { if (!status) return; status.hidden = !text; status.textContent = text; };
  const setBusy = on => document.querySelectorAll(entries).forEach(button => {
    button.disabled = on;
    if (on) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
  });
  function asset(url, stylesheet = false) {
    if (pendingAssets.has(url)) return pendingAssets.get(url);
    const promise = new Promise((resolve, reject) => {
      const node = document.createElement(stylesheet ? 'link' : 'script');
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true; clearTimeout(timeout); node.onload = node.onerror = null;
        if (error) { node.remove(); pendingAssets.delete(url); reject(error); } else resolve();
      };
      const timeout = setTimeout(() => finish(new Error('An optional interface asset did not respond.')), 8000);
      if (stylesheet) { node.rel = 'stylesheet'; node.href = url; }
      else { node.async = false; node.src = url; }
      node.onload = () => finish();
      node.onerror = () => finish(new Error('An optional interface asset could not load.'));
      document.head.append(node);
    });
    pendingAssets.set(url, promise);
    return promise;
  }
  function mountLanding() {
    const events = new AbortController(), cleanup = [];
    const listen = (node, type, handler, opts) => node?.addEventListener(type, handler, { ...(opts || {}), signal: events.signal });
    const nav = $('#screen-auth .public-nav');
    const syncNav = () => nav?.classList.toggle('is-scrolled', window.scrollY > 18);
    syncNav();
    listen(window, 'scroll', syncNav, { passive: true });
    const menu = $('#screen-auth .public-nav__menu');
    listen(menu, 'click', event => { if (event.target.closest('a')) menu.open = false; });
    listen(menu, 'keydown', event => {
      if (event.key !== 'Escape' || !menu.open) return;
      event.preventDefault(); menu.open = false; menu.querySelector('summary').focus();
    });
    listen(document, 'click', event => {
      if (menu?.open && !menu.contains(event.target)) menu.open = false;
    });
    landing();
    let lang = 'en';
    try { const saved = localStorage.getItem('omerta_lang'); if (I18N[saved]) lang = saved; } catch { /* storage is optional */ }
    document.documentElement.lang = lang;
    document.documentElement.dir = I18N[lang]?.rtl ? 'rtl' : 'ltr';
    for (const node of document.querySelectorAll('#screen-auth [data-i18n]'))
      node.textContent = I18N[lang][node.dataset.i18n] || I18N.en[node.dataset.i18n] || node.textContent;
    const picker = document.createElement('span'); picker.id = 'landing-language-controls';
    const label = document.createElement('label'); label.className = 'visually-hidden'; label.htmlFor = 'landing-language';
    label.textContent = 'Language — menus only (the game text stays English)';
    const select = document.createElement('select'); select.id = 'landing-language'; select.className = 'langpick'; select.title = label.textContent;
    for (const [key, value] of Object.entries(I18N)) {
      const option = document.createElement('option'); option.value = key;
      option.textContent = value.name + (key === 'en' ? '' : ' (menus)'); option.selected = key === lang; select.append(option);
    }
    listen(select, 'change', () => { try { localStorage.setItem('omerta_lang', select.value); location.reload(); } catch { /* preferences cannot persist */ } });
    picker.append(label, select);
    ($('#screen-auth .lfoot-utility') || $('#screen-auth .lfoot'))?.append(picker);
    cleanup.push(() => picker.remove());

    const reveal = node => {
      if (!node || node.dataset.artLoaded) return;
      if (node.dataset.art) node.style.setProperty('--art', `url(${node.dataset.art})`);
      if (node.parentElement?.tagName === 'PICTURE') for (const source of node.parentElement.querySelectorAll('source[data-srcset]')) source.srcset = source.dataset.srcset;
      if (node.dataset.lazySrc) node.src = node.dataset.lazySrc;
      if (node.dataset.videoPoster) {
        node.poster = matchMedia('(max-width: 760px)').matches ? (node.dataset.videoPosterMobile || node.dataset.videoPoster) : node.dataset.videoPoster;
        for (const source of node.querySelectorAll('source[data-src]')) source.src = source.dataset.src;
      }
      node.dataset.artLoaded = 'true';
    };
    const plates = [...document.querySelectorAll('#screen-auth [data-art], #screen-auth [data-lazy-src], #screen-auth [data-video-poster]')].filter(node => !node.dataset.artLoaded);
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => entries.filter(entry => entry.isIntersecting).forEach(entry => { reveal(entry.target); observer.unobserve(entry.target); }), { rootMargin: '120px 0px' });
      plates.forEach(node => observer.observe(node)); cleanup.push(() => observer.disconnect());
    } else plates.forEach(reveal);
    for (const details of document.querySelectorAll('#screen-auth details')) {
      listen(details, 'toggle', () => {
        if (!details.open) return;
        details.querySelectorAll('[data-art], [data-lazy-src], [data-video-poster]').forEach(reveal);
      });
    }

    // Subtle below-the-fold editorial reveal (hero stays 100% visible on first paint).
    const revealNodes = [...document.querySelectorAll('#screen-auth [data-reveal]')];
    if (revealNodes.length) {
      if (reduced.matches || !('IntersectionObserver' in window)) {
        revealNodes.forEach(node => node.classList.add('is-revealed'));
      } else {
        document.documentElement.classList.add('landing-motion-ready');
        const ro = new IntersectionObserver(items => {
          for (const item of items) {
            if (!item.isIntersecting) continue;
            item.target.classList.add('is-revealed');
            ro.unobserve(item.target);
          }
        }, { threshold: 0.04, rootMargin: '0px 0px -20px 0px' });
        revealNodes.forEach(node => {
          const rect = node.getBoundingClientRect();
          if (rect.top < window.innerHeight * 0.96) node.classList.add('is-revealed');
          else ro.observe(node);
        });
        cleanup.push(() => { ro.disconnect(); document.documentElement.classList.remove('landing-motion-ready'); });
      }
    }

    // Interactive Operation Approach preview in .operation-proof
    const approaches = [...document.querySelectorAll('#screen-auth .operation-approach[data-approach]')];
    const opProfiles = {
      quiet: {
        mode: 'QUIET · CASE IT',
        outcome: 'higher success chance',
        reward: 'smaller cash cut · same respect',
        cost: 'nerve spent',
        recovery: 'shorter jail time',
      },
      standard: {
        mode: 'STANDARD · DO IT',
        outcome: 'base success chance',
        reward: 'base cash + respect',
        cost: 'nerve spent',
        recovery: 'base jail time',
      },
      loud: {
        mode: 'LOUD · GO LOUD',
        outcome: 'lower success chance',
        reward: 'bigger cash cut · more respect',
        cost: 'nerve spent · extra heat',
        recovery: 'longer jail time',
      },
    };
    const setApproach = key => {
      const profile = opProfiles[key];
      if (!profile) return;
      approaches.forEach(row => {
        const active = row.dataset.approach === key;
        row.classList.toggle('is-active', active);
        row.setAttribute('aria-pressed', String(active));
      });
      const badge = $('#op-receipt-mode');
      const o = $('#op-receipt-outcome'), r = $('#op-receipt-reward'), c = $('#op-receipt-cost'), rec = $('#op-receipt-recovery');
      if (badge) badge.textContent = profile.mode;
      if (o) o.textContent = profile.outcome;
      if (r) r.textContent = profile.reward;
      if (c) c.textContent = profile.cost;
      if (rec) rec.textContent = profile.recovery;
    };
    for (const row of approaches) {
      listen(row, 'click', () => setApproach(row.dataset.approach));
      listen(row, 'keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setApproach(row.dataset.approach); }
      });
    }

    // Interactive 6-Path Dossier Switcher
    const pathTabs = [...document.querySelectorAll('#choose-your-path [data-path-tab]')];
    const pathPanels = [...document.querySelectorAll('#choose-your-path [data-path-panel]')];
    const selectPath = (id, moveFocus = false) => {
      pathTabs.forEach(tab => {
        const active = tab.dataset.pathTab === id;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active && moveFocus) tab.focus();
      });
      pathPanels.forEach(panel => {
        panel.hidden = panel.dataset.pathPanel !== id;
      });
    };
    pathTabs.forEach((tab, index) => {
      listen(tab, 'click', () => selectPath(tab.dataset.pathTab));
      listen(tab, 'keydown', event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault(); selectPath(pathTabs[(index + 1) % pathTabs.length].dataset.pathTab, true);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault(); selectPath(pathTabs[(index - 1 + pathTabs.length) % pathTabs.length].dataset.pathTab, true);
        } else if (event.key === 'Home') {
          event.preventDefault(); selectPath(pathTabs[0].dataset.pathTab, true);
        } else if (event.key === 'End') {
          event.preventDefault(); selectPath(pathTabs[pathTabs.length - 1].dataset.pathTab, true);
        }
      });
    });

    // One-click MCP snippet copy in #agent-players
    const copyBtn = $('#btn-copy-mcp');
    const copyCmd = $('#agent-mcp-cmd');
    if (copyBtn && copyCmd) {
      let copyTimer = null;
      listen(copyBtn, 'click', async () => {
        const text = copyCmd.textContent.trim();
        let copied = false;
        try {
          if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true; }
        } catch { /* fallback below */ }
        if (!copied) {
          try {
            const ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0';
            document.body.append(ta); ta.select(); copied = document.execCommand('copy'); ta.remove();
          } catch { copied = false; }
        }
        copyBtn.textContent = copied ? 'Copied' : 'Select & copy';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2200);
      });
      cleanup.push(() => clearTimeout(copyTimer));
    }

    const line = $('#wire-line'), toggle = $('#wire-toggle');
    let scene = scenes.length ? Math.floor(Date.now() / 1000) % scenes.length : 0, paused = false, fadeTimer = null;
    const advance = (instant = false) => {
      if (!line || !scenes.length) return;
      const next = scenes[scene++ % scenes.length];
      if (instant || reduced.matches) { line.textContent = next; return; }
      line.classList.add('is-swapping');
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => { line.textContent = next; line.classList.remove('is-swapping'); }, 180);
    };
    advance(true);
    cleanup.push(() => clearTimeout(fadeTimer));
    if (reduced.matches) {
      if (toggle) {
        toggle.textContent = 'next'; toggle.setAttribute('aria-label', 'Show next city scene'); listen(toggle, 'click', () => advance(true));
      }
    } else {
      const timer = setInterval(() => { if (!paused) advance(); }, 4400); cleanup.push(() => clearInterval(timer));
      if (toggle) {
        listen(toggle, 'click', () => { paused = !paused; toggle.textContent = paused ? 'resume' : 'pause'; toggle.setAttribute('aria-pressed', String(paused)); toggle.setAttribute('aria-label', paused ? 'Resume city scenes' : 'Pause city scenes'); });
      }
    }
    const hero = $('#screen-auth .hero'), motion = $('#hero-motion'); let video;
    const pause = () => { video?.pause(); if (motion) { motion.textContent = 'Animate scene'; motion.setAttribute('aria-pressed', 'false'); } };
    if (hero && motion && !reduced.matches && !navigator.connection?.saveData && matchMedia('(min-width: 960px)').matches) {
      motion.classList.remove('hidden');
      motion.textContent = 'Animate scene'; motion.setAttribute('aria-pressed', 'false');
      listen(motion, 'click', async () => {
        if (video && !video.paused) { pause(); return; }
        if (!video) {
          video = document.createElement('video'); video.className = 'herovid'; video.src = '/art/hero-ambient-v2.mp4';
          video.muted = true; video.loop = true; video.playsInline = true; video.preload = 'none'; video.setAttribute('aria-hidden', 'true'); video.tabIndex = -1; hero.prepend(video);
        }
        motion.disabled = true; motion.setAttribute('aria-busy', 'true'); motion.textContent = 'Loading scene…';
        try { await video.play(); video.classList.add('live'); motion.textContent = 'Pause scene'; motion.setAttribute('aria-pressed', 'true'); }
        catch { video.remove(); video = null; motion.textContent = 'Scene unavailable'; }
        finally { motion.disabled = false; motion.removeAttribute('aria-busy'); }
      });
      listen(document, 'visibilitychange', () => { if (document.hidden) pause(); });
      listen(reduced, 'change', () => { if (reduced.matches) { pause(); motion.classList.add('hidden'); } });
      let observer = null;
      if ('IntersectionObserver' in window) {
        observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) pause(); });
        observer.observe(hero);
      }
      cleanup.push(() => { observer?.disconnect(); video?.pause(); video?.remove(); });
    }
    return () => { events.abort(); cleanup.forEach(fn => fn()); };
  }
  function failed(error) {
    if (partial) {
      ['#screen-main', '#screen-create', '#screen-down'].forEach(selector => $(selector)?.classList.add('hidden'));
      $('#screen-auth').classList.remove('hidden');
    }
    announce(partial ? 'The city could not start. Reload the page to try again.' : 'The city could not load. Check your connection, then try again.');
    let retry = $('#city-load-retry');
    if (!retry) { retry = document.createElement('button'); retry.id = 'city-load-retry'; retry.className = 'act'; retry.type = 'button'; if (status) status.after(retry); else $('#screen-auth')?.append(retry); }
    retry.textContent = partial ? 'Reload the page' : 'Try loading again';
    retry.onclick = () => partial ? location.reload() : openCity(lastTarget);
    console.warn('City client unavailable', error.message);
  }
  async function openCity(target) {
    if (loading) return loading;
    if (ready) { target?.click(); return; }
    lastTarget = target;
    $('#city-load-retry')?.remove(); setBusy(true); announce('Loading the city…');
    loading = (async () => {
      const [, response] = await Promise.all([
        Promise.allSettled([...CONFIG.styles.map(url => asset(url, true)), ...CONFIG.scripts.map(url => asset(url))]),
        fetch(CONFIG.runtime, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(20000) }),
      ]);
      if (!response.ok) {
        if (response.status === 409) partial = true;
        throw new Error('The city program could not be loaded.');
      }
      const program = await response.text();
      unmount();
      partial = true;
      const script = document.createElement('script'); script.textContent = program; document.body.append(script);
      if (window.OmertaGameReady !== true) { partial = true; throw new Error('The game did not complete initialization.'); }
      await window.OmertaGameBoot;
      ready = true; document.removeEventListener('click', enter, true); setBusy(false); announce('');
      target?.click();
    })().catch(error => { setBusy(false); if (!partial) { unmount(); unmount = mountLanding(); } failed(error); })
      .finally(() => { loading = null; });
    return loading;
  }
  function enter(event) {
    const target = event.target.closest(entries); if (!target || ready) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (loading) return;
    if (partial) { location.reload(); return; }
    void openCity(target);
  }
  unmount = mountLanding(); document.addEventListener('click', enter, true);
  let restore = false;
  try { restore = !!localStorage.getItem('omerta_token'); } catch { /* public landing still works */ }
  const fragment = new URLSearchParams(location.hash.slice(1));
  restore ||= ['token', 'claimed', 'autherr'].some(key => fragment.has(key));
  window.OmertaLandingReady = true;
  if (restore) void openCity(null);
  else fetch('/site-entry.json', { credentials: 'omit', referrerPolicy: 'no-referrer' }).then(response => response.ok ? response.json() : null)
    .then(config => { if (config?.xOAuth === true) $('#xoauth-row')?.classList.remove('hidden'); }).catch(() => {});
}
