export function landingLoader() {
  'use strict';
  /* OMERTA_LANDING_CONFIG */
  /* OMERTA_LANDING_LANGUAGES */
  /* OMERTA_LANDING_SCENES */
  /* OMERTA_PUBLIC_LANDING */
  const uiParam = new URLSearchParams(location.search).get('ui');
  const applySkin = mode => {
    const root = document.documentElement;
    if (mode === 'classic') {
      delete root.dataset.omertaSkin;
      delete root.dataset.retroTheme;
      return 'classic';
    }
    root.dataset.omertaSkin = 'retro';
    const theme = (mode === 'winamp' || mode === 'amber') ? mode : 'xbox';
    if (theme === 'xbox') delete root.dataset.retroTheme;
    else root.dataset.retroTheme = theme;
    return theme;
  };
  let initialSkin = 'xbox';
  if (uiParam === 'classic') {
    initialSkin = applySkin('classic');
  } else {
    let savedMode = null, savedTheme = null;
    try {
      savedMode = localStorage.getItem('omerta_ui_mode');
      savedTheme = localStorage.getItem('omerta_retro_theme');
    } catch { /* Storage is optional in restricted contexts. */ }
    if (savedMode === 'classic' && uiParam !== 'retro') initialSkin = applySkin('classic');
    else initialSkin = applySkin(savedTheme || 'xbox');
  }
  const $ = selector => document.querySelector(selector);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const entries = '#btn-guest, #btn-guest2, #btn-xoauth, #btn-provider, #btn-wallet-onboard, #btn-recover, #btn-email-start, #btn-email-verify';
  const status = $('#guest-status');
  const pendingAssets = new Map();
  let loading = null, ready = false, partial = false, lastTarget = null, unmount = () => {};
  const announce = text => { if (!status) return; status.hidden = !text; status.textContent = text; };
  const setBusy = on => document.querySelectorAll(`${entries}, #btn-guest-sticky`).forEach(button => {
    button.disabled = on;
    if (on) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
  });
  function asset(url, stylesheet = false, beforeNode = null, retries = 1) {
    if (pendingAssets.has(url)) return pendingAssets.get(url);
    const loadOnce = () => new Promise((resolve, reject) => {
      const node = document.createElement(stylesheet ? 'link' : 'script');
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true; clearTimeout(timeout); node.onload = node.onerror = null;
        if (error) { node.remove(); reject(error); } else resolve();
      };
      const timeout = setTimeout(() => {
        const err = new Error('An interface asset did not respond.');
        err.timedOut = true;
        finish(err);
      }, 10000);
      if (stylesheet) { node.rel = 'stylesheet'; node.href = url; }
      else { node.async = false; node.src = url; }
      node.onload = () => finish();
      node.onerror = () => finish(new Error('An interface asset could not load.'));
      if (stylesheet && beforeNode && beforeNode.parentNode) beforeNode.before(node);
      else document.head.append(node);
    });
    const promise = (async () => {
      for (let attempt = 0; attempt <= retries; attempt++) {
        try { return await loadOnce(); }
        catch (err) {
          if (err?.timedOut || attempt >= retries) { pendingAssets.delete(url); throw err; }
          await new Promise(r => setTimeout(r, 350));
        }
      }
    })();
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
    const skinWrap = document.createElement('span'); skinWrap.id = 'landing-skin-controls'; skinWrap.className = 'lfoot-control';
    const skinLabel = document.createElement('label'); skinLabel.htmlFor = 'landing-skin'; skinLabel.textContent = 'Skin';
    const skinSelect = document.createElement('select'); skinSelect.id = 'landing-skin'; skinSelect.className = 'langpick';
    skinSelect.setAttribute('aria-label', 'Visual skin and theme');
    for (const [val, text] of [['xbox', 'Retro Phosphor'], ['winamp', 'Winamp Steel'], ['amber', 'CRT Amber'], ['classic', 'Classic Noir']]) {
      const opt = document.createElement('option'); opt.value = val; opt.textContent = text; opt.selected = val === initialSkin; skinSelect.append(opt);
    }
    const skinCallbacks = [];
    listen(skinSelect, 'change', () => {
      initialSkin = applySkin(skinSelect.value);
      try {
        localStorage.setItem('omerta_ui_mode', initialSkin === 'classic' ? 'classic' : 'retro');
        if (initialSkin !== 'classic') localStorage.setItem('omerta_retro_theme', initialSkin);
      } catch { /* preferences cannot persist */ }
      skinCallbacks.forEach(fn => { try { fn(); } catch { /* ignore */ } });
    });
    skinWrap.append(skinLabel, skinSelect);

    const picker = document.createElement('span'); picker.id = 'landing-language-controls'; picker.className = 'lfoot-control';
    const label = document.createElement('label'); label.htmlFor = 'landing-language';
    label.textContent = 'Game UI';
    const select = document.createElement('select'); select.id = 'landing-language'; select.className = 'langpick';
    select.title = 'In-game menu language (landing prose stays English)';
    select.setAttribute('aria-label', 'In-game menu language');
    for (const [key, value] of Object.entries(I18N)) {
      const option = document.createElement('option'); option.value = key;
      option.textContent = value.name + (key === 'en' ? '' : ' (in-game menus)'); option.selected = key === lang; select.append(option);
    }
    listen(select, 'change', () => { try { localStorage.setItem('omerta_lang', select.value); location.reload(); } catch { /* preferences cannot persist */ } });
    picker.append(label, select);
    const utilHost = $('#screen-auth .lfoot-utility') || $('#screen-auth .lfoot');
    utilHost?.append(skinWrap, picker);
    cleanup.push(() => { skinWrap.remove(); picker.remove(); });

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
      const observer = new IntersectionObserver(entries => entries.filter(entry => entry.isIntersecting).forEach(entry => { reveal(entry.target); observer.unobserve(entry.target); }), { rootMargin: '320px 0px' });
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

    // Custom cinema cover overlay for #films (zero eager video bytes)
    document.querySelectorAll('#screen-auth [data-film-player]').forEach(frame => {
      const video = frame.querySelector('video');
      const cover = frame.querySelector('.film-cover');
      if (!video || !cover) return;
      frame.dataset.filmReady = 'true';
      listen(cover, 'click', () => {
        reveal(video);
        video.load();
        cover.hidden = true;
        frame.classList.add('is-playing');
        video.focus();
        video.play().catch(() => {});
      });
    });

    // Live non-blocking "Tonight in the City" server pulse + Hero Monitor telemetry sync
    const pulseHost = $('#city-pulse');
    const pulseMetrics = $('#city-pulse-metrics');
    const pulseDispatch = $('#city-pulse-dispatch');
    const pulseHeadline = $('#city-pulse-headline');
    const heroPhase = $('#hero-monitor-phase');
    const hmsTurf = $('#hms-turf');
    const hmsStatus = $('#hms-status');
    const heroCallout = $('#hero-monitor-callout');
    const liveDistrictHolders = Object.create(null);
    const repaintHooks = [];
    if (pulseHost && pulseMetrics && typeof fetch === 'function') {
      const readJson = url => fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: events.signal })
        .then(r => r.ok ? r.json() : null).catch(() => null);
      Promise.all([readJson('/v1/city'), readJson('/v1/blotter?limit=3')]).then(([city, blotter]) => {
        if (events.signal.aborted) return;
        const chips = [];
        const p = blotter?.pulse;
        if (p?.season && p?.day && p?.of) {
          chips.push(`Season ${p.season} · Day ${p.day}/${p.of}`);
          if (heroPhase) heroPhase.textContent = `S${p.season} · DAY ${p.day}/${p.of}`;
        } else if (city?.day) {
          chips.push(`City Day ${city.day}`);
          if (heroPhase) heroPhase.textContent = `DAY ${city.day}`;
        }
        if (city?.event?.name) {
          const phase = city?.clock?.phase ? ` · ${city.clock.phase[0].toUpperCase()}${city.clock.phase.slice(1)}` : '';
          chips.push(`${city.event.name}${phase}`);
          if (hmsStatus) hmsStatus.textContent = city.clock?.phase ? `${city.clock.phase[0].toUpperCase()}${city.clock.phase.slice(1)} shift` : city.event.name;
          if (heroCallout) heroCallout.textContent = `${String(city.event.name).toUpperCase()}${phase.toUpperCase()}`;
        }
        if (p?.livingPlayers > 0) {
          const agents = p.livingAgents > 0 ? ` · ${p.livingAgents} AI` : '';
          chips.push(`${p.livingPlayers} living ${p.livingPlayers === 1 ? 'street' : 'streets'}${agents}`);
          if (hmsStatus) hmsStatus.textContent = `${p.livingPlayers} active${agents}`;
        }
        if (p?.heldTurf > 0) {
          chips.push(`${p.heldTurf}/6 turf held`);
          if (hmsTurf) hmsTurf.textContent = `${p.heldTurf}/6 held`;
        }
        const latest = Array.isArray(blotter?.blotter) ? blotter.blotter.find(item => item?.headline) : null;
        if (!chips.length && !latest) return;
        pulseMetrics.textContent = '';
        chips.forEach(text => {
          const span = document.createElement('span');
          span.className = 'city-pulse__chip';
          span.textContent = text;
          pulseMetrics.append(span);
        });
        if (latest && pulseDispatch && pulseHeadline) {
          pulseHeadline.textContent = latest.headline;
          pulseDispatch.hidden = false;
        }
        pulseHost.hidden = false;
      }).catch(() => {});
    }

    // 6-District mobile carousel jump sync + lazy live turf badges
    const atlas = $('#district-atlas');
    const atlasGrid = $('#atlas-grid');
    const atlasPills = [...document.querySelectorAll('#district-atlas [data-district-jump]')];
    if (atlasGrid && atlasPills.length) {
      const atlasCards = [...atlasGrid.querySelectorAll('article')];
      const setAtlasPill = idx => atlasPills.forEach((pill, i) => {
        const on = i === idx;
        pill.classList.toggle('is-active', on);
        pill.setAttribute('aria-pressed', String(on));
      });
      atlasPills.forEach((pill, idx) => {
        listen(pill, 'click', () => {
          const card = atlasCards[idx];
          if (!card) return;
          setAtlasPill(idx);
          card.querySelectorAll('[data-lazy-src]').forEach(reveal);
          atlasGrid.scrollTo({ left: card.offsetLeft - atlasGrid.offsetLeft, behavior: reduced.matches ? 'auto' : 'smooth' });
        });
      });
      let atlasScrollTimer = null;
      listen(atlasGrid, 'scroll', () => {
        clearTimeout(atlasScrollTimer);
        atlasScrollTimer = setTimeout(() => {
          const mid = atlasGrid.scrollLeft + atlasGrid.clientWidth / 2;
          let best = 0, dist = Infinity;
          atlasCards.forEach((card, i) => {
            const d = Math.abs((card.offsetLeft - atlasGrid.offsetLeft + card.offsetWidth / 2) - mid);
            if (d < dist) { dist = d; best = i; }
          });
          setAtlasPill(best);
        }, 80);
      }, { passive: true });
      cleanup.push(() => clearTimeout(atlasScrollTimer));
    }
    if (atlas && typeof fetch === 'function') {
      let turfLoaded = false;
      const loadTurf = () => {
        if (turfLoaded) return;
        turfLoaded = true;
        fetch('/v1/districts', { credentials: 'omit', referrerPolicy: 'no-referrer', signal: events.signal })
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (events.signal.aborted || !Array.isArray(data?.districts)) return;
            for (const d of data.districts) {
              const badge = atlas.querySelector(`[data-district-holder="${d.id}"]`);
              if (!badge) continue;
              if (d.holder?.name) {
                badge.textContent = `HELD BY ${d.holder.name}`;
                badge.className = 'atlas-holder is-family';
                badge.hidden = false;
                liveDistrictHolders[d.id] = { label: d.holder.name, kind: 'family' };
              } else if (d.occupiedBy?.name) {
                badge.textContent = `CARTEL · ${d.occupiedBy.name}`;
                badge.className = 'atlas-holder is-npc';
                badge.hidden = false;
                liveDistrictHolders[d.id] = { label: d.occupiedBy.name, kind: 'npc' };
              }
            }
            repaintHooks.forEach(fn => { try { fn(); } catch { /* ignore */ } });
          }).catch(() => {});
      };
      if ('IntersectionObserver' in window) {
        const turfObs = new IntersectionObserver(items => {
          if (items.some(i => i.isIntersecting)) { loadTurf(); turfObs.disconnect(); }
        }, { rootMargin: '200px 0px' });
        turfObs.observe(atlas);
        cleanup.push(() => turfObs.disconnect());
      } else loadTurf();
    }

    // Lazy live Arena snapshot inside #agent-players
    const agentSection = $('#agent-players');
    const arenaLive = $('#agent-arena-live');
    if (agentSection && arenaLive && typeof fetch === 'function') {
      let arenaLoaded = false;
      const loadArena = () => {
        if (arenaLoaded) return;
        arenaLoaded = true;
        fetch('/v1/arena', { credentials: 'omit', referrerPolicy: 'no-referrer', signal: events.signal })
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (events.signal.aborted || !data) return;
            const cup = Array.isArray(data.seasonCups?.cups) ? data.seasonCups.cups.find(c => c?.leader) : null;
            const count = Number(data.economy?.agents || 0);
            if (!cup && count <= 0) return;
            arenaLive.textContent = '';
            const tag = document.createElement('span');
            tag.className = 'agent-arena-live__tag';
            tag.textContent = count > 0 ? `LIVE ARENA · ${count} ACTIVE AI` : 'LIVE ARENA';
            const body = document.createElement('span');
            body.className = 'agent-arena-live__copy';
            body.textContent = cup
              ? `${cup.title}: ${cup.leader}${cup.metricLabel ? ` (${cup.metricLabel})` : ''}`
              : `Collective wealth band: ${data.economy?.collectiveWealthBand || 'Live board'}`;
            arenaLive.append(tag, body);
            arenaLive.hidden = false;
          }).catch(() => {});
      };
      if ('IntersectionObserver' in window) {
        const arenaObs = new IntersectionObserver(items => {
          if (items.some(i => i.isIntersecting)) { loadArena(); arenaObs.disconnect(); }
        }, { rootMargin: '200px 0px' });
        arenaObs.observe(agentSection);
        cleanup.push(() => arenaObs.disconnect());
      } else loadArena();
    }

    // Mobile sticky entry bar (<= 760px, only between hero exit and closing section)
    const stickyBar = $('#mobile-sticky-cta');
    const stickyBtn = $('#btn-guest-sticky');
    const stickyDismiss = $('#btn-sticky-dismiss');
    const heroActions = $('#enter-city');
    const closingBand = $('#screen-auth .closing-entry');
    const footerEl = $('#screen-auth .lfoot');
    if (stickyBar && stickyBtn && heroActions) {
      let dismissed = false, heroPast = false, bottomVisible = false;
      const mobileMq = matchMedia('(max-width: 760px)');
      const syncSticky = () => {
        const show = !dismissed && mobileMq.matches && heroPast && !bottomVisible;
        stickyBar.hidden = !show;
      };
      listen(stickyBtn, 'click', () => { $('#btn-guest')?.click(); });
      listen(stickyDismiss, 'click', () => { dismissed = true; syncSticky(); });
      listen(mobileMq, 'change', syncSticky);
      if ('IntersectionObserver' in window) {
        const heroObs = new IntersectionObserver(([entry]) => {
          heroPast = !entry.isIntersecting && entry.boundingClientRect.bottom < 0;
          syncSticky();
        });
        heroObs.observe(heroActions);
        const bottomObs = new IntersectionObserver(items => {
          bottomVisible = items.some(i => i.isIntersecting);
          syncSticky();
        }, { rootMargin: '80px 0px' });
        if (closingBand) bottomObs.observe(closingBand);
        if (footerEl) bottomObs.observe(footerEl);
        cleanup.push(() => { heroObs.disconnect(); bottomObs.disconnect(); stickyBar.hidden = true; });
      }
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

    // ── Procedural Noir Canvas Engine, Interactive Chronicle & Count-Up Scale ──
    const readPalette = () => {
      const root = document.documentElement;
      const isRetro = root.dataset.omertaSkin === 'retro';
      const theme = root.dataset.retroTheme || 'xbox';
      if (!isRetro) {
        return {
          bg: '#080b0d', bg2: '#101518', water: '#091116', bldg: '#13191e', bldg2: '#0d1216',
          line: 'rgba(212,180,124,0.22)', grid: 'rgba(212,180,124,0.08)',
          accent: '#d4b47c', hi: '#ebd09e', live: '#7ec88a', warn: '#e09c5a', danger: '#e28274',
          ink: '#f2ede3', mute: '#9d9a91', lamp: 'rgba(235,208,158,', glow: 'rgba(212,180,124,',
        };
      }
      if (theme === 'winamp') {
        return {
          bg: '#070c12', bg2: '#0e1620', water: '#08131f', bldg: '#121d2b', bldg2: '#0c141e',
          line: 'rgba(141,197,245,0.24)', grid: 'rgba(141,197,245,0.08)',
          accent: '#8dc5f5', hi: '#b8dcff', live: '#8ee0f7', warn: '#f0c478', danger: '#eb8c7a',
          ink: '#e7eef7', mute: '#95aac2', lamp: 'rgba(142,224,247,', glow: 'rgba(141,197,245,',
        };
      }
      if (theme === 'amber') {
        return {
          bg: '#0d0905', bg2: '#17110a', water: '#100c07', bldg: '#1c150d', bldg2: '#130e08',
          line: 'rgba(242,188,104,0.24)', grid: 'rgba(242,188,104,0.08)',
          accent: '#f2bc68', hi: '#ffd999', live: '#ffd082', warn: '#f2be72', danger: '#eb8c7a',
          ink: '#f5ead8', mute: '#b59f84', lamp: 'rgba(255,217,153,', glow: 'rgba(242,188,104,',
        };
      }
      return {
        bg: '#060b07', bg2: '#0d150e', water: '#07110b', bldg: '#111b13', bldg2: '#0a110c',
        line: 'rgba(209,246,155,0.22)', grid: 'rgba(209,246,155,0.07)',
        accent: '#e5be78', hi: '#d1f69b', live: '#b7eb7d', warn: '#ffca7d', danger: '#eb8c7a',
        ink: '#f1ecdf', mute: '#9ea994', lamp: 'rgba(255,202,125,', glow: 'rgba(209,246,155,',
      };
    };

    const stages = [];
    let stageRaf = 0, stageClock = 1.6, stageLast = 0;
    const stageVis = 'IntersectionObserver' in window
      ? new IntersectionObserver(entries => {
        for (const e of entries) {
          const item = stages.find(s => s.el === e.target);
          if (item) item.visible = e.isIntersecting;
        }
      }, { rootMargin: '80px 0px' })
      : null;

    const addStage = (el, fps, draw) => {
      if (!el || !el.getContext) return null;
      const ctx = el.getContext('2d');
      if (!ctx) return null;
      const item = { el, ctx, fps, draw, visible: !stageVis, lastDraw: 0 };
      stages.push(item);
      stageVis?.observe(el);
      try { draw(ctx, el.width, el.height, 1.6, readPalette()); } catch { /* ignore */ }
      return item;
    };

    const repaintStages = () => {
      const pal = readPalette();
      for (const s of stages) {
        try { s.draw(s.ctx, s.el.width, s.el.height, stageClock, pal); } catch { /* ignore */ }
      }
    };
    skinCallbacks.push(repaintStages);
    repaintHooks.push(repaintStages);

    const runStages = now => {
      stageRaf = 0;
      if (events.signal.aborted || reduced.matches) return;
      if (!document.hidden) {
        const dt = stageLast ? Math.min(0.1, (now - stageLast) / 1000) : 0.016;
        stageClock += dt;
        const pal = readPalette();
        for (const s of stages) {
          if (!s.visible) continue;
          if (now - s.lastDraw < 1000 / s.fps) continue;
          s.lastDraw = now;
          try { s.draw(s.ctx, s.el.width, s.el.height, stageClock, pal); } catch { /* ignore */ }
        }
      }
      stageLast = now;
      stageRaf = requestAnimationFrame(runStages);
    };

    // 1. Subtle Ambient Noir Rain & Distant Lamp Bokeh (#noir-sky-canvas)
    const skyEl = $('#noir-sky-canvas');
    if (skyEl) {
      const sizeSky = () => {
        skyEl.width = Math.max(320, Math.min(960, Math.round(window.innerWidth * 0.6)));
        skyEl.height = Math.max(240, Math.min(640, Math.round(window.innerHeight * 0.6)));
      };
      sizeSky();
      listen(window, 'resize', () => { sizeSky(); repaintStages(); }, { passive: true });
      const drops = Array.from({ length: 44 }, (_, i) => ({
        x: ((i * 197 + 31) % 1000) / 1000,
        y: ((i * 353 + 71) % 1000) / 1000,
        len: 10 + (i % 5) * 4,
        v: 0.14 + (i % 7) * 0.025,
        a: 0.04 + (i % 4) * 0.022,
      }));
      const motes = Array.from({ length: 24 }, (_, i) => ({
        x: ((i * 271 + 19) % 1000) / 1000,
        y: ((i * 419 + 53) % 1000) / 1000,
        r: 1 + (i % 3) * 0.7,
        ph: i * 1.1,
      }));
      addStage(skyEl, 16, (ctx, W, H, t, P) => {
        ctx.clearRect(0, 0, W, H);
        ctx.lineWidth = 1;
        for (const d of drops) {
          const y = ((d.y + t * d.v) % 1.12 - 0.06) * H;
          const x = ((d.x - t * d.v * 0.12) % 1 + 1) % 1 * W;
          ctx.strokeStyle = `${P.glow}${d.a.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - d.len * 0.22, y + d.len);
          ctx.stroke();
        }
        for (const m of motes) {
          const pulse = 0.08 + 0.11 * (0.5 + 0.5 * Math.sin(t * 0.9 + m.ph));
          ctx.fillStyle = `${P.lamp}${pulse.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(m.x * W, m.y * H, m.r, 0, Math.PI * 2);
          ctx.fill();
        }
      });
    }

    // 2. Hero Live Noir 6-District Tactical Map (#hero-city-canvas)
    const heroCityEl = $('#hero-city-canvas');
    if (heroCityEl) {
      const nodes = [
        { id: 'foundry', name: 'OLD FOUNDRY', sub: '−25% craft', x: 0.19, y: 0.27, color: 'warn' },
        { id: 'brick', name: 'BRICK YARDS', sub: '+2% crew odds', x: 0.48, y: 0.24, color: 'accent' },
        { id: 'cathedral', name: 'CATHEDRAL HILL', sub: '2× nerve regen', x: 0.80, y: 0.25, color: 'hi' },
        { id: 'docks', name: 'THE DOCKS', sub: 'START · $500', x: 0.20, y: 0.67, color: 'live', start: true },
        { id: 'canal', name: 'CANAL ROW', sub: '+10% crimes', x: 0.51, y: 0.64, color: 'accent' },
        { id: 'neon', name: 'NEON MILE', sub: '+15% fronts', x: 0.80, y: 0.66, color: 'warn' },
      ];
      const edges = [[0, 1], [1, 2], [0, 3], [3, 4], [4, 5], [1, 4], [2, 5], [1, 5]];
      const routes = [
        { from: 3, to: 4, speed: 0.14, offset: 0.1 },
        { from: 4, to: 5, speed: 0.11, offset: 0.55 },
        { from: 0, to: 1, speed: 0.09, offset: 0.3 },
        { from: 2, to: 5, speed: 0.12, offset: 0.78 },
      ];
      addStage(heroCityEl, 22, (ctx, W, H, t, P) => {
        ctx.fillStyle = P.bg;
        ctx.fillRect(0, 0, W, H);
        // Subtle blueprint coordinate grid
        ctx.strokeStyle = P.grid;
        ctx.lineWidth = 1;
        for (let gx = 40; gx < W; gx += 40) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
        for (let gy = 40; gy < H; gy += 40) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }

        // Winding harbor & canal water channel
        ctx.save();
        ctx.fillStyle = P.water;
        ctx.beginPath();
        ctx.moveTo(0, H * 0.78);
        ctx.bezierCurveTo(W * 0.26, H * 0.72, W * 0.35, H * 0.44, W * 0.58, H * 0.47);
        ctx.bezierCurveTo(W * 0.76, H * 0.50, W * 0.88, H * 0.42, W, H * 0.46);
        ctx.lineTo(W, H * 0.58);
        ctx.bezierCurveTo(W * 0.84, H * 0.54, W * 0.72, H * 0.62, W * 0.54, H * 0.58);
        ctx.bezierCurveTo(W * 0.36, H * 0.55, W * 0.28, H * 0.88, 0, H * 0.94);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = P.line;
        ctx.lineWidth = 1;
        ctx.stroke();
        // Water rain-glint streaks
        for (let i = 0; i < 14; i++) {
          const rx = ((i * 73 + t * 14) % W);
          const ry = H * 0.50 + Math.sin(i * 1.9 + t) * 26 + (rx < W * 0.35 ? 82 : 0);
          ctx.fillStyle = `${P.lamp}0.16)`;
          ctx.fillRect(rx, ry, 14 + (i % 3) * 8, 1.5);
        }
        ctx.restore();

        // Subtle radar sweep from Cathedral Hill
        const cx = W * 0.80, cy = H * 0.25;
        const ang = (t * 0.45) % (Math.PI * 2);
        const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, 155);
        grad.addColorStop(0, `${P.glow}0.20)`);
        grad.addColorStop(1, `${P.glow}0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, 155, ang, ang + 0.48);
        ctx.closePath();
        ctx.fill();

        // City blocks & silhouettes with tiny warm street windows around districts
        for (const n of nodes) {
          const nx = n.x * W, ny = n.y * H;
          for (let b = -2; b <= 2; b++) {
            const bw = 10 + Math.abs(b * 3) % 7;
            const bh = 12 + ((b + 5) * 7) % 18;
            const bx = nx + b * 14 - 5, by = ny - 25 - bh;
            ctx.fillStyle = P.bldg;
            ctx.fillRect(bx, by, bw, bh);
            if ((b + n.name.length) % 2 === 0) {
              ctx.fillStyle = `${P.lamp}0.38)`;
              ctx.fillRect(bx + 2, by + 3, 2.5, 2.5);
              if (bh > 18) ctx.fillRect(bx + bw - 5, by + 9, 2.5, 2.5);
            }
          }
        }

        // Connecting convoy/street routes
        ctx.save();
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = P.line;
        ctx.lineWidth = 1.2;
        for (const [a, b] of edges) {
          ctx.beginPath();
          ctx.moveTo(nodes[a].x * W, nodes[a].y * H);
          ctx.lineTo(nodes[b].x * W, nodes[b].y * H);
          ctx.stroke();
        }
        ctx.restore();

        // Moving convoy/agent signals along routes
        for (const r of routes) {
          const A = nodes[r.from], B = nodes[r.to];
          const u = (t * r.speed + r.offset) % 1;
          const px = (A.x + (B.x - A.x) * u) * W;
          const py = (A.y + (B.y - A.y) * u) * H;
          const tail = Math.max(0, u - 0.08);
          const tx = (A.x + (B.x - A.x) * tail) * W;
          const ty = (A.y + (B.y - A.y) * tail) * H;
          ctx.strokeStyle = P.hi;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(px, py);
          ctx.stroke();
          ctx.fillStyle = P.ink;
          ctx.beginPath();
          ctx.arc(px, py, 2.8, 0, Math.PI * 2);
          ctx.fill();
        }

        // Six District Beacons + Labels + Live Turf Holders
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const nx = n.x * W, ny = n.y * H;
          const c = P[n.color] || P.accent;
          const pulse = ((t * 0.55 + i * 0.21) % 1);
          // Pulse ring
          ctx.strokeStyle = n.start ? `${P.glow}${(0.55 * (1 - pulse)).toFixed(2)})` : `${P.lamp}${(0.38 * (1 - pulse)).toFixed(2)})`;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(nx, ny, 7 + pulse * (n.start ? 24 : 15), 0, Math.PI * 2);
          ctx.stroke();
          // Core beacon
          ctx.fillStyle = P.bg;
          ctx.beginPath();
          ctx.arc(nx, ny, 6.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = c;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.fillStyle = c;
          ctx.beginPath();
          ctx.arc(nx, ny, 2.8, 0, Math.PI * 2);
          ctx.fill();

          // District nameplate
          ctx.font = '700 10.5px ui-monospace, Menlo, Consolas, monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = P.ink;
          ctx.fillText(n.name, nx, ny + 21);
          const holder = liveDistrictHolders[n.id];
          ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
          ctx.fillStyle = holder ? (holder.kind === 'family' ? P.live : P.warn) : P.mute;
          ctx.fillText(holder ? holder.label.slice(0, 18) : n.sub, nx, ny + 33);
        }

        // Top-right tactical stamp
        ctx.textAlign = 'right';
        ctx.font = '700 10px ui-monospace, Menlo, Consolas, monospace';
        ctx.fillStyle = P.mute;
        ctx.fillText('HARBOR SECTOR · SERVER CLOCK LIVE', W - 14, 20);
      });
    }

    // 3. Full-Bleed "One Street to Syndicate" Noir Panorama (#city-panorama-canvas)
    const panoEl = $('#city-panorama-canvas');
    if (panoEl) {
      addStage(panoEl, 20, (ctx, W, H, t, P) => {
        const skyGrad = ctx.createLinearGradient(0, 0, 0, H);
        skyGrad.addColorStop(0, P.bg);
        skyGrad.addColorStop(0.54, P.bg2);
        skyGrad.addColorStop(0.80, P.bldg2);
        skyGrad.addColorStop(1, P.bg);
        ctx.fillStyle = skyGrad;
        ctx.fillRect(0, 0, W, H);

        // Soft nocturnal mist glow across the mid-skyline
        const horizonGlow = ctx.createRadialGradient(W * 0.56, H * 0.72, 40, W * 0.56, H * 0.72, W * 0.52);
        horizonGlow.addColorStop(0, `${P.glow}0.13)`);
        horizonGlow.addColorStop(0.55, `${P.lamp}0.05)`);
        horizonGlow.addColorStop(1, `${P.glow}0)`);
        ctx.fillStyle = horizonGlow;
        ctx.fillRect(0, 0, W, H);

        // Stars + subtle crescent moon above Cathedral Hill
        ctx.fillStyle = `${P.lamp}0.32)`;
        for (let s = 0; s < 68; s++) {
          const sx = (s * 173 + 41) % W;
          const sy = (s * 59 + 19) % Math.round(H * 0.42);
          const tw = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 1.4 + s));
          ctx.globalAlpha = tw * 0.48;
          ctx.fillRect(sx, sy, s % 5 === 0 ? 2.2 : 1.5, s % 5 === 0 ? 2.2 : 1.5);
        }
        ctx.globalAlpha = 1;
        const mx = W * 0.87, my = H * 0.18;
        const moonHalo = ctx.createRadialGradient(mx, my, 8, mx, my, 76);
        moonHalo.addColorStop(0, `${P.lamp}0.24)`);
        moonHalo.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = moonHalo;
        ctx.beginPath(); ctx.arc(mx, my, 76, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = P.hi;
        ctx.beginPath(); ctx.arc(mx, my, 20, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = P.bg;
        ctx.beginPath(); ctx.arc(mx + 8, my - 4, 18.5, 0, Math.PI * 2); ctx.fill();

        // Sweeping searchlights from Cathedral Hill (Zone 5)
        for (let sl = 0; sl < 2; sl++) {
          const bx = W * (0.88 + sl * 0.052), by = H * 0.72;
          const sway = Math.sin(t * (0.52 + sl * 0.21) + sl * 2.1) * 0.28 - 0.16;
          const sg = ctx.createLinearGradient(bx, by, bx + Math.sin(sway) * 340, 0);
          sg.addColorStop(0, `${P.glow}0.28)`);
          sg.addColorStop(1, `${P.glow}0)`);
          ctx.fillStyle = sg;
          ctx.beginPath();
          ctx.moveTo(bx - 5, by);
          ctx.lineTo(bx + Math.sin(sway - 0.08) * 440, 0);
          ctx.lineTo(bx + Math.sin(sway + 0.08) * 440, 0);
          ctx.lineTo(bx + 5, by);
          ctx.closePath();
          ctx.fill();
        }

        const ground = H * 0.76;
        // Far stepped Art Deco skyline depth layer with distant faint windows
        for (let i = 0; i < 46; i++) {
          const bw = W / 46;
          const bx = i * bw;
          const prog = i / 46;
          const bh = 46 + prog * 138 + Math.sin(i * 2.1) * 30 + (i % 5 === 0 ? 34 : 0);
          ctx.fillStyle = P.bldg2;
          ctx.fillRect(bx, ground - bh, bw + 2, bh);
          if (i % 5 === 0) {
            // Stepped Art Deco crown + radio needle
            ctx.fillRect(bx + 6, ground - bh - 18, bw - 10, 18);
            ctx.fillRect(bx + bw * 0.5, ground - bh - 40, 2, 22);
          }
          if (i > 7 && i < 40 && i % 2 === 0) {
            ctx.fillStyle = `${P.lamp}0.16)`;
            for (let wy = ground - bh + 14; wy < ground - 26; wy += 16) {
              if (((i * 7 + wy) % 3) === 0) ctx.fillRect(bx + 6, wy, 4, 5);
              if (((i * 11 + wy) % 4) === 0) ctx.fillRect(bx + 16, wy, 4, 5);
            }
          }
        }

        // Low drifting harbor mist band
        const mist = ctx.createLinearGradient(0, ground - 64, 0, ground + 12);
        mist.addColorStop(0, `${P.glow}0)`);
        mist.addColorStop(0.65, `${P.glow}0.08)`);
        mist.addColorStop(1, `${P.glow}0)`);
        ctx.fillStyle = mist;
        ctx.fillRect(0, ground - 64, W, 76);

        // ZONE 1: THE DOCKS (0 - 365) — steel cranes, cargo crate, pilings, water reflections, lone fedora figure under conical lamp
        ctx.fillStyle = P.water;
        ctx.fillRect(0, ground + 6, 372, H - ground);
        // Harbor crane truss + suspended crate
        ctx.strokeStyle = P.bldg;
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.moveTo(54, ground); ctx.lineTo(74, ground - 148); ctx.lineTo(96, ground);
        ctx.moveTo(40, ground - 122); ctx.lineTo(188, ground - 166);
        ctx.moveTo(64, ground - 70); ctx.lineTo(86, ground - 70);
        ctx.moveTo(68, ground - 104); ctx.lineTo(82, ground - 104);
        ctx.stroke();
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(166, ground - 158); ctx.lineTo(166, ground - 76); ctx.stroke();
        ctx.fillStyle = P.bldg;
        ctx.fillRect(154, ground - 76, 24, 16);
        // Quay deck, bollards & pilings
        ctx.fillRect(0, ground - 6, 362, 13);
        for (let p = 24; p < 342; p += 44) ctx.fillRect(p, ground + 6, 9, 64);
        ctx.fillRect(118, ground - 14, 8, 8);
        ctx.fillRect(284, ground - 14, 8, 8);
        // Overhanging noir streetlamp + conical beam
        const lampX = 214, lampY = ground - 106;
        ctx.strokeStyle = P.bldg; ctx.lineWidth = 3.5;
        ctx.beginPath(); ctx.moveTo(lampX - 18, ground - 6); ctx.lineTo(lampX - 18, lampY + 4); ctx.quadraticCurveTo(lampX - 18, lampY - 8, lampX, lampY); ctx.stroke();
        const cone1 = ctx.createLinearGradient(lampX, lampY, lampX, ground + 24);
        cone1.addColorStop(0, `${P.lamp}0.52)`);
        cone1.addColorStop(0.75, `${P.lamp}0.14)`);
        cone1.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = cone1;
        ctx.beginPath();
        ctx.moveTo(lampX - 5, lampY);
        ctx.lineTo(lampX - 66, ground);
        ctx.lineTo(lampX + 66, ground);
        ctx.lineTo(lampX + 5, lampY);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = P.hi;
        ctx.beginPath(); ctx.arc(lampX, lampY + 2, 4, 0, Math.PI * 2); ctx.fill();
        // Lone figure silhouette under lamp
        ctx.fillStyle = '#040605';
        ctx.fillRect(184, ground - 38, 12, 32);
        ctx.beginPath(); ctx.arc(190, ground - 44, 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillRect(179, ground - 48, 22, 2.5);
        // Shimmering vertical lamp reflection in harbor water
        for (let r = 0; r < 14; r++) {
          const rw = 26 - r * 1.1 + Math.sin(t * 2.4 + r) * 6;
          const rx = lampX - rw * 0.5 + Math.sin(t * 1.8 + r * 0.9) * 5;
          ctx.fillStyle = `${P.lamp}${(0.26 - r * 0.015).toFixed(3)})`;
          ctx.fillRect(rx, ground + 14 + r * 6, Math.max(4, rw), 2);
        }

        // ZONE 2: FIRST SCORE (365 - 710) — brick warehouse, rooftop water tower, fire escapes, warm alley door, getaway coupe
        ctx.fillStyle = P.bldg;
        ctx.fillRect(365, ground - 142, 148, 142);
        ctx.fillRect(526, ground - 178, 174, 178);
        // Rooftop wooden water tower
        ctx.fillRect(408, ground - 186, 30, 26);
        ctx.beginPath(); ctx.moveTo(404, ground - 186); ctx.lineTo(423, ground - 198); ctx.lineTo(442, ground - 186); ctx.fill();
        ctx.strokeStyle = P.bldg; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(412, ground - 160); ctx.lineTo(408, ground - 142); ctx.moveTo(434, ground - 160); ctx.lineTo(438, ground - 142); ctx.stroke();
        // Warm doorway & lit windows + fire escape zigzag
        const doorGlow = ctx.createRadialGradient(452, ground - 26, 4, 452, ground - 22, 68);
        doorGlow.addColorStop(0, `${P.lamp}0.48)`);
        doorGlow.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = doorGlow;
        ctx.fillRect(386, ground - 94, 134, 96);
        ctx.fillStyle = P.accent;
        ctx.fillRect(442, ground - 46, 20, 46);
        for (let wy = 0; wy < 4; wy++) {
          for (let wx = 0; wx < 4; wx++) {
            const lit = (wx * 3 + wy) % 4 === 0 || (wx === 2 && wy === 1);
            ctx.fillStyle = lit ? `${P.lamp}0.58)` : P.bg;
            ctx.fillRect(544 + wx * 35, ground - 158 + wy * 32, 15, 20);
          }
        }
        ctx.strokeStyle = P.line; ctx.lineWidth = 1.2;
        for (let fy = 0; fy < 3; fy++) {
          const y0 = ground - 134 + fy * 32;
          ctx.strokeRect(528, y0, 38, 8);
          ctx.beginPath(); ctx.moveTo(534, y0 + 8); ctx.lineTo(560, y0 + 32); ctx.stroke();
        }
        // Parked getaway coupe
        ctx.fillStyle = '#050807';
        ctx.fillRect(486, ground - 19, 64, 13);
        ctx.beginPath(); ctx.moveTo(498, ground - 19); ctx.lineTo(508, ground - 30); ctx.lineTo(534, ground - 30); ctx.lineTo(542, ground - 19); ctx.fill();
        ctx.fillStyle = P.hi;
        ctx.fillRect(547, ground - 15, 4, 4);

        // ZONE 3: FRONTS & KITCHENS (715 - 1088) — speakeasy marquee + arched windows + foundry smokestacks w/ layered smoke
        ctx.fillStyle = P.bldg;
        ctx.fillRect(720, ground - 164, 198, 164);
        ctx.fillRect(930, ground - 132, 146, 132);
        // Smokestacks + drifting animated steam
        for (const sx of [956, 996, 1036]) {
          ctx.fillStyle = P.bldg;
          ctx.fillRect(sx, ground - 220, 16, 94);
          ctx.fillStyle = `${P.warn}`;
          ctx.fillRect(sx + 1, ground - 220, 14, 3);
          for (let p = 0; p < 6; p++) {
            const u = (t * 0.22 + p / 6 + sx * 0.01) % 1;
            const py = ground - 226 - u * 78;
            const px = sx + 8 + Math.sin(t * 1.1 + p + sx) * 8 + u * 34;
            ctx.fillStyle = `${P.glow}${(0.15 * (1 - u)).toFixed(3)})`;
            ctx.beginPath(); ctx.arc(px, py, 6 + u * 18, 0, Math.PI * 2); ctx.fill();
          }
        }
        // Glowing speakeasy marquee
        const mqGlow = ctx.createRadialGradient(812, ground - 64, 10, 812, ground - 64, 98);
        mqGlow.addColorStop(0, `${P.glow}0.24)`);
        mqGlow.addColorStop(1, `${P.glow}0)`);
        ctx.fillStyle = mqGlow;
        ctx.fillRect(714, ground - 134, 200, 134);
        ctx.fillStyle = P.bg;
        ctx.fillRect(746, ground - 78, 132, 28);
        ctx.strokeStyle = P.hi; ctx.lineWidth = 2;
        ctx.strokeRect(746, ground - 78, 132, 28);
        ctx.font = '700 13px ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = P.hi;
        ctx.fillText('SPEAKEASY', 812, ground - 60);
        // Arched windows
        for (let i = 0; i < 4; i++) {
          const wx = 744 + i * 42;
          ctx.fillStyle = `${P.lamp}0.50)`;
          ctx.beginPath();
          ctx.arc(wx + 11, ground - 134, 11, Math.PI, 0);
          ctx.lineTo(wx + 22, ground - 102);
          ctx.lineTo(wx, ground - 102);
          ctx.closePath();
          ctx.fill();
        }

        // ZONE 4: CREWS & CONVOYS (1088 - 1468) — arched truss canal bridge + bridge lights + moving convoy truck + canal reflections
        ctx.fillStyle = P.water;
        ctx.fillRect(1086, ground + 6, 386, H - ground);
        ctx.strokeStyle = P.bldg; ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(1090, ground);
        ctx.quadraticCurveTo(1280, ground - 144, 1468, ground);
        ctx.stroke();
        ctx.lineWidth = 2;
        for (let bx = 1126; bx <= 1434; bx += 34) {
          const archY = ground - Math.sin(((bx - 1090) / 378) * Math.PI) * 72;
          ctx.beginPath(); ctx.moveTo(bx, ground); ctx.lineTo(bx, archY); ctx.stroke();
          ctx.fillStyle = P.hi;
          ctx.beginPath(); ctx.arc(bx, archY, 2, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = P.bldg;
        ctx.fillRect(1086, ground - 8, 386, 12);
        // Animated freight convoy truck crossing bridge
        const truckX = 1102 + ((t * 58) % 336);
        ctx.fillStyle = '#050807';
        ctx.fillRect(truckX, ground - 26, 46, 18);
        ctx.fillRect(truckX + 46, ground - 21, 14, 13);
        const hlg = ctx.createLinearGradient(truckX + 60, ground - 15, truckX + 148, ground - 15);
        hlg.addColorStop(0, `${P.lamp}0.62)`);
        hlg.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = hlg;
        ctx.beginPath();
        ctx.moveTo(truckX + 60, ground - 18);
        ctx.lineTo(truckX + 148, ground - 30);
        ctx.lineTo(truckX + 148, ground - 3);
        ctx.lineTo(truckX + 60, ground - 12);
        ctx.closePath();
        ctx.fill();
        // Water reflections of bridge lights & convoy
        for (let r = 0; r < 10; r++) {
          ctx.fillStyle = `${P.lamp}0.16)`;
          ctx.fillRect(1120 + r * 34 + Math.sin(t + r) * 4, ground + 18 + (r % 4) * 14, 18, 2);
        }

        // ZONE 5: THE COMMISSION / CATHEDRAL HILL (1468 - 1800) — stone terraces, buttresses, twin Gothic spires, glowing rose & lancet windows
        ctx.fillStyle = P.bldg;
        ctx.beginPath();
        ctx.moveTo(1466, ground + 6);
        ctx.lineTo(1526, ground - 48);
        ctx.lineTo(1800, ground - 48);
        ctx.lineTo(1800, H);
        ctx.lineTo(1466, H);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(1556, ground - 202, 160, 158);
        ctx.beginPath();
        ctx.moveTo(1560, ground - 202); ctx.lineTo(1582, ground - 306); ctx.lineTo(1604, ground - 202);
        ctx.moveTo(1668, ground - 202); ctx.lineTo(1690, ground - 306); ctx.lineTo(1712, ground - 202);
        ctx.fill();
        // Glowing Gothic rose window + 3 lancet windows
        const rwg = ctx.createRadialGradient(1636, ground - 150, 3, 1636, ground - 150, 42);
        rwg.addColorStop(0, `${P.lamp}0.92)`);
        rwg.addColorStop(0.55, `${P.lamp}0.24)`);
        rwg.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = rwg;
        ctx.beginPath(); ctx.arc(1636, ground - 150, 42, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = P.hi; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(1636, ground - 150, 16, 0, Math.PI * 2); ctx.stroke();
        for (const lx of [1598, 1636, 1674]) {
          ctx.fillStyle = `${P.lamp}0.55)`;
          ctx.beginPath();
          ctx.arc(lx, ground - 98, 7, Math.PI, 0);
          ctx.lineTo(lx + 7, ground - 62);
          ctx.lineTo(lx - 7, ground - 62);
          ctx.closePath();
          ctx.fill();
        }

        // Continuous wet-street ground strip + fine diagonal noir rain across whole panorama
        ctx.fillStyle = P.bldg2;
        ctx.fillRect(362, ground, 724, H - ground);
        ctx.strokeStyle = P.line; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(0, ground); ctx.lineTo(W, ground); ctx.stroke();

        ctx.strokeStyle = `${P.glow}0.08)`;
        ctx.lineWidth = 1;
        for (let rn = 0; rn < 85; rn++) {
          const rx = ((rn * 97 - t * 28) % W + W) % W;
          const ry = ((rn * 61 + t * 140) % H);
          ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx - 4, ry + 16); ctx.stroke();
        }
      });
    }

    // 4. Sticky Case-File Chronicle Visualizer (#chron-canvas) + Step Sync + Count-Up Scale
    const chronEl = $('#chron-canvas');
    const chronItems = [...document.querySelectorAll('#city-chronicle [data-chron-step]')];
    const chronTitle = $('#chron-stage-title');
    const chronTag = $('#chron-stage-tag');
    const chronCap = $('#chron-stage-caption');
    const chronMeta = [
      { title: 'Case File · Hour 1', tag: 'THE DOCKS', cap: 'Step off the quay with $500 and an unmarked name. Select any entry to inspect the beat.' },
      { title: 'Case File · Day 2', tag: 'FIRST FRONT', cap: 'Buy a front once and bank income on your own clock while managing heat and upkeep.' },
      { title: 'Case File · Day 5', tag: 'CHOOSE A PATH', cap: 'Declare Gun, Ledger, Kitchen, Wheel, Shadow, or Ring at level 5 — one edge, one handicap.' },
      { title: 'Case File · Day 12', tag: 'CONVOY RUN', cap: 'Bulk shipments cross the canal on live timers while rival crews decide whether to strike.' },
      { title: 'Case File · Day 24', tag: 'FAMILY TURF', cap: 'Hold district deeds as a family to claim territorial perks and fund shared operations.' },
      { title: 'Case File · Day 45', tag: 'THE COMMISSION', cap: 'Humans and autonomous agents vie for seats on the Hill. Your heir carries the dynasty.' },
    ];
    let activeChron = 0;
    const setChronStep = idx => {
      if (idx < 0 || idx >= chronMeta.length) return;
      activeChron = idx;
      chronItems.forEach((li, i) => li.classList.toggle('is-active', i === idx));
      const m = chronMeta[idx];
      if (chronTitle) chronTitle.textContent = m.title;
      if (chronTag) chronTag.textContent = m.tag;
      if (chronCap) chronCap.textContent = m.cap;
      repaintStages();
    };
    chronItems.forEach((li, idx) => {
      listen(li, 'mouseenter', () => setChronStep(idx));
      listen(li, 'click', () => setChronStep(idx));
      listen(li, 'focus', () => setChronStep(idx));
      listen(li, 'keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setChronStep(idx); } });
    });
    if (chronItems.length && 'IntersectionObserver' in window) {
      const chronObs = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (e.isIntersecting) {
            const idx = Number(e.target.dataset.chronStep);
            if (!Number.isNaN(idx)) setChronStep(idx);
          }
        }
      }, { rootMargin: '-38% 0px -48% 0px', threshold: 0.1 });
      chronItems.forEach(li => chronObs.observe(li));
      cleanup.push(() => chronObs.disconnect());
    }
    if (chronEl) {
      addStage(chronEl, 20, (ctx, W, H, t, P) => {
        ctx.fillStyle = P.bg;
        ctx.fillRect(0, 0, W, H);
        // Subtle blueprint grid
        ctx.strokeStyle = P.grid;
        ctx.lineWidth = 1;
        for (let gx = 30; gx < W; gx += 30) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
        for (let gy = 30; gy < H; gy += 30) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }

        const s = activeChron;
        ctx.save();
        if (s === 0) {
          // Hour 1 · The Docks: pier lamp, harbor water, $500 stake
          const g = ctx.createRadialGradient(W * 0.34, H * 0.32, 6, W * 0.34, H * 0.56, 175);
          g.addColorStop(0, `${P.lamp}0.42)`); g.addColorStop(1, `${P.lamp}0)`);
          ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
          ctx.fillStyle = P.water; ctx.fillRect(0, H * 0.70, W, H * 0.30);
          ctx.fillStyle = P.bldg; ctx.fillRect(0, H * 0.64, W * 0.62, 16);
          ctx.fillRect(W * 0.34 - 3, H * 0.32, 6, H * 0.32);
          ctx.fillStyle = P.hi; ctx.beginPath(); ctx.arc(W * 0.34, H * 0.32, 6, 0, Math.PI * 2); ctx.fill();
          // Fedora silhouette
          ctx.fillStyle = '#040605';
          ctx.fillRect(W * 0.25, H * 0.50, 18, 52);
          ctx.beginPath(); ctx.arc(W * 0.25 + 9, H * 0.48, 8, 0, Math.PI * 2); ctx.fill();
          ctx.fillRect(W * 0.25 - 7, H * 0.46, 32, 3);
          // $500 dossier stamp
          ctx.strokeStyle = P.hi; ctx.lineWidth = 2; ctx.strokeRect(W * 0.62, H * 0.28, 178, 92);
          ctx.fillStyle = P.mute; ctx.font = '700 11px ui-monospace, monospace'; ctx.textAlign = 'left';
          ctx.fillText('OPENING STAKE', W * 0.65, H * 0.37);
          ctx.fillStyle = P.hi; ctx.font = '700 34px Oswald, ui-monospace, sans-serif';
          ctx.fillText('$500 CASH', W * 0.65, H * 0.49);
        } else if (s === 1) {
          // Day 2 · First Front: glowing speakeasy + passive accrual bars
          ctx.fillStyle = P.bldg; ctx.fillRect(58, 76, 220, 210);
          ctx.strokeStyle = P.accent; ctx.lineWidth = 2; ctx.strokeRect(92, 114, 152, 40);
          ctx.fillStyle = P.hi; ctx.font = '700 16px ui-monospace, monospace'; ctx.textAlign = 'center';
          ctx.fillText('VELVET FRONT', 168, 139);
          for (let i = 0; i < 3; i++) {
            const fill = 0.35 + 0.55 * ((Math.sin(t * 0.8 + i * 1.3) + 1) * 0.5);
            ctx.fillStyle = P.bldg2; ctx.fillRect(324, 108 + i * 56, 220, 22);
            ctx.fillStyle = i === 2 ? P.warn : P.live; ctx.fillRect(324, 108 + i * 56, 220 * fill, 22);
            ctx.fillStyle = P.ink; ctx.font = '700 11px ui-monospace, monospace'; ctx.textAlign = 'left';
            ctx.fillText(['RACKET ACCRUAL', 'UPKEEP COVERED', 'STREET HEAT'][i], 324, 100 + i * 56);
          }
        } else if (s === 2) {
          // Day 5 · Six Paths radial ring
          const cols = ['#c14f5b', '#54a174', '#d18a45', '#4e8eb8', '#8b73bd', '#c66491'];
          const names = ['GUN', 'LEDGER', 'KITCHEN', 'WHEEL', 'SHADOW', 'RING'];
          const cx = W * 0.5, cy = H * 0.52, R = 104;
          ctx.strokeStyle = P.line; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
          for (let i = 0; i < 6; i++) {
            const a = -Math.PI / 2 + i * (Math.PI / 3) + Math.sin(t * 0.4) * 0.04;
            const px = cx + Math.cos(a) * R, py = cy + Math.sin(a) * R;
            ctx.strokeStyle = cols[i]; ctx.lineWidth = 2;
            ctx.fillStyle = P.bg; ctx.beginPath(); ctx.arc(px, py, 26, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
            ctx.fillStyle = P.ink; ctx.font = '700 10px ui-monospace, monospace'; ctx.textAlign = 'center';
            ctx.fillText(names[i], px, py + 4);
          }
          ctx.fillStyle = P.hi; ctx.font = '700 13px ui-monospace, monospace'; ctx.textAlign = 'center';
          ctx.fillText('LEVEL 5', cx, cy - 2);
          ctx.fillStyle = P.mute; ctx.font = '600 10px ui-monospace, monospace';
          ctx.fillText('1 EDGE · 1 COST', cx, cy + 14);
        } else if (s === 3) {
          // Day 12 · Convoy Run bridge radar
          ctx.strokeStyle = P.line; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(46, H * 0.62); ctx.quadraticCurveTo(W * 0.5, H * 0.25, W - 46, H * 0.62); ctx.stroke();
          ctx.fillStyle = P.bldg; ctx.fillRect(46, H * 0.62, W - 92, 10);
          const u = (t * 0.16) % 1;
          const cx = 66 + u * (W - 150), cy = H * 0.62 - 14;
          ctx.fillStyle = P.hi; ctx.fillRect(cx, cy, 42, 14);
          ctx.strokeStyle = P.danger; ctx.setLineDash([4, 4]);
          ctx.beginPath(); ctx.arc(W * 0.64, H * 0.56, 48 + Math.sin(t * 2) * 5, 0, Math.PI * 2); ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = P.danger; ctx.font = '700 10.5px ui-monospace, monospace'; ctx.textAlign = 'center';
          ctx.fillText('AMBUSH ZONE · CANAL ROW', W * 0.64, H * 0.56 - 58);
          ctx.fillStyle = P.live; ctx.fillText('FREIGHT IN TRANSIT', cx + 21, cy - 10);
        } else if (s === 4) {
          // Day 24 · Family Turf hex/sector flip
          const pts = [[150, 120], [300, 105], [450, 120], [180, 240], [330, 235], [460, 238]];
          pts.forEach(([x, y], i) => {
            const held = i < 3 || (i === 3 && Math.sin(t) > 0);
            ctx.fillStyle = held ? `${P.glow}0.18)` : P.bldg;
            ctx.strokeStyle = held ? P.live : P.line;
            ctx.lineWidth = 2;
            ctx.fillRect(x - 52, y - 34, 104, 68);
            ctx.strokeRect(x - 52, y - 34, 104, 68);
            ctx.fillStyle = held ? P.hi : P.mute;
            ctx.font = '700 10px ui-monospace, monospace'; ctx.textAlign = 'center';
            ctx.fillText(`SECTOR 0${i + 1}`, x, y - 4);
            ctx.fillText(held ? 'FAMILY HELD' : 'CONTESTED', x, y + 14);
          });
        } else {
          // Day 45 · Commission Seat under searchlights
          for (let sl = 0; sl < 2; sl++) {
            const bx = W * (0.28 + sl * 0.44), sway = Math.sin(t * 0.7 + sl * 2) * 0.35;
            const sg = ctx.createLinearGradient(bx, H, bx + sway * 240, 0);
            sg.addColorStop(0, `${P.glow}0.24)`); sg.addColorStop(1, `${P.glow}0)`);
            ctx.fillStyle = sg;
            ctx.beginPath(); ctx.moveTo(bx - 12, H); ctx.lineTo(bx + sway * 240 - 44, 0); ctx.lineTo(bx + sway * 240 + 44, 0); ctx.lineTo(bx + 12, H); ctx.fill();
          }
          ctx.fillStyle = P.bldg; ctx.fillRect(W * 0.24, H * 0.56, W * 0.52, H * 0.44);
          ctx.strokeStyle = P.hi; ctx.lineWidth = 2; ctx.strokeRect(W * 0.24, H * 0.56, W * 0.52, H * 0.44);
          ctx.fillStyle = P.hi; ctx.font = '700 22px Oswald, ui-monospace, sans-serif'; ctx.textAlign = 'center';
          ctx.fillText('THE COMMISSION · CATHEDRAL HILL', W * 0.5, H * 0.74);
          ctx.fillStyle = P.mute; ctx.font = '600 11px ui-monospace, monospace';
          ctx.fillText('HEIRS KEEP DEEDS · PRESTIGE · ESTATE', W * 0.5, H * 0.84);
        }
        ctx.restore();
      });
    }

    // Count-up tabular numbers in .chron-sum (instant on reduced motion)
    const countNodes = [...document.querySelectorAll('#city-chronicle dd[data-count]')];
    if (countNodes.length && !reduced.matches && 'IntersectionObserver' in window) {
      const countObs = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const el = e.target;
          const target = Number(el.dataset.count) || 0;
          countObs.unobserve(el);
          const start = performance.now();
          const dur = 820;
          const step = now => {
            if (events.signal.aborted) return;
            const k = Math.min(1, (now - start) / dur);
            const eased = 1 - Math.pow(1 - k, 3);
            el.textContent = String(Math.round(target * eased));
            if (k < 1) requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }
      }, { threshold: 0.4 });
      countNodes.forEach(n => countObs.observe(n));
      cleanup.push(() => countObs.disconnect());
    }

    // 5. Economy Schematics: One-Way Window (#econ-window-canvas), Conserved Ledger (#econ-turf-canvas), Bloodline (#econ-heir-canvas)
    const winCanvas = $('#econ-window-canvas');
    if (winCanvas) {
      addStage(winCanvas, 20, (ctx, W, H, t, P) => {
        ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H);
        ctx.strokeStyle = P.grid; ctx.lineWidth = 1;
        for (let gx = 26; gx < W; gx += 26) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }

        const omrX = 88, midX = W * 0.5, cashX = W - 88, yFlow = 76, yBlock = 152;
        // One-way flow rail
        ctx.strokeStyle = P.line; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(omrX + 34, yFlow); ctx.lineTo(cashX - 38, yFlow); ctx.stroke();
        // Flowing golden $OMR particles -> Window -> Street Cash
        for (let i = 0; i < 6; i++) {
          const u = (t * 0.38 + i / 6) % 1;
          const px = omrX + 36 + u * (cashX - omrX - 76);
          ctx.fillStyle = u < 0.5 ? P.accent : P.live;
          ctx.beginPath(); ctx.arc(px, yFlow, 4.2, 0, Math.PI * 2); ctx.fill();
        }
        // $OMR Medallion (left)
        const spin = 0.65 + 0.35 * Math.abs(Math.cos(t * 1.4));
        ctx.fillStyle = P.bg2; ctx.strokeStyle = P.accent; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.ellipse(omrX, yFlow, 28 * spin, 28, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = P.accent; ctx.font = '700 12px ui-monospace, monospace'; ctx.textAlign = 'center';
        ctx.fillText('$OMR', omrX, yFlow + 4);
        // Brass Window Till (center)
        ctx.fillStyle = P.bldg; ctx.strokeStyle = P.hi; ctx.lineWidth = 2;
        ctx.fillRect(midX - 46, yFlow - 30, 92, 60); ctx.strokeRect(midX - 46, yFlow - 30, 92, 60);
        for (let b = -24; b <= 24; b += 12) {
          ctx.strokeStyle = P.line; ctx.beginPath(); ctx.moveTo(midX + b, yFlow - 22); ctx.lineTo(midX + b, yFlow + 22); ctx.stroke();
        }
        ctx.fillStyle = P.ink; ctx.font = '700 10px ui-monospace, monospace';
        ctx.fillText('THE WINDOW', midX, yFlow - 38);
        // Street Cash Stack (right)
        ctx.fillStyle = P.bldg; ctx.strokeStyle = P.live; ctx.lineWidth = 2;
        ctx.fillRect(cashX - 34, yFlow - 20, 68, 40); ctx.strokeRect(cashX - 34, yFlow - 20, 68, 40);
        ctx.fillStyle = P.live; ctx.font = '700 12px ui-monospace, monospace';
        ctx.fillText('CASH $', cashX, yFlow + 4);

        // Sealed reverse channel (bottom)
        ctx.strokeStyle = 'rgba(226,130,116,0.38)'; ctx.setLineDash([5, 5]); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(cashX - 36, yBlock); ctx.lineTo(omrX + 36, yBlock); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = P.bg2; ctx.strokeStyle = P.danger; ctx.lineWidth = 1.5;
        ctx.fillRect(midX - 96, yBlock - 14, 192, 28); ctx.strokeRect(midX - 96, yBlock - 14, 192, 28);
        ctx.fillStyle = P.danger; ctx.font = '700 10.5px ui-monospace, monospace';
        ctx.fillText('✕  NO CASH → $OMR ROUTE', midX, yBlock + 4);
      });
    }

    const turfCanvas = $('#econ-turf-canvas');
    if (turfCanvas) {
      addStage(turfCanvas, 18, (ctx, W, H, t, P) => {
        ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H);
        const cx = W * 0.5, cy = H * 0.5, R = 48;
        for (let i = 0; i < 6; i++) {
          const a = i * Math.PI / 3 + t * 0.12;
          const x = cx + Math.cos(a) * R, y = cy + Math.sin(a) * R;
          ctx.strokeStyle = P.line; ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(cx, cy); ctx.stroke();
          const u = (t * 0.45 + i * 0.17) % 1;
          ctx.fillStyle = P.hi;
          ctx.beginPath(); ctx.arc(x + (cx - x) * u, y + (cy - y) * u, 2.4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = P.bldg; ctx.strokeStyle = P.accent; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        ctx.fillStyle = P.bg2; ctx.strokeStyle = P.live; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, 17, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = P.live; ctx.font = '700 9px ui-monospace, monospace'; ctx.textAlign = 'center';
        ctx.fillText('VAULT', cx, cy + 3);
      });
    }

    const heirCanvas = $('#econ-heir-canvas');
    if (heirCanvas) {
      addStage(heirCanvas, 18, (ctx, W, H, t, P) => {
        ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H);
        const y = H * 0.5;
        // Left: faded fallen street (generously inset so never clipped)
        ctx.fillStyle = P.bldg2;
        ctx.strokeStyle = 'rgba(226,130,116,0.52)'; ctx.lineWidth = 1.5;
        ctx.fillRect(16, y - 28, 60, 56); ctx.strokeRect(16, y - 28, 60, 56);
        ctx.fillStyle = P.danger; ctx.font = '700 9.5px ui-monospace, monospace'; ctx.textAlign = 'center';
        ctx.fillText('STREET', 46, y - 4);
        ctx.fillStyle = P.mute; ctx.font = '600 8.5px ui-monospace, monospace';
        ctx.fillText('FALLEN', 46, y + 11);
        // Transfer stream
        for (let i = 0; i < 4; i++) {
          const u = (t * 0.42 + i * 0.25) % 1;
          ctx.fillStyle = P.hi;
          ctx.beginPath(); ctx.arc(82 + u * 50, y, 2.5, 0, Math.PI * 2); ctx.fill();
        }
        // Right: preserved heir estate shield
        ctx.fillStyle = P.bg2; ctx.strokeStyle = P.hi; ctx.lineWidth = 2;
        ctx.fillRect(138, y - 32, 66, 64); ctx.strokeRect(138, y - 32, 66, 64);
        ctx.fillStyle = P.hi; ctx.font = '700 10.5px ui-monospace, monospace';
        ctx.fillText('HEIR', 171, y - 9);
        ctx.fillStyle = P.live; ctx.font = '700 8.5px ui-monospace, monospace';
        ctx.fillText('DEEDS', 171, y + 7);
        ctx.fillText('ESTATE', 171, y + 20);
      });
    }

    // 6. Full-Bleed Animated Midnight Promenade Strip (#noir-walk-canvas)
    const walkEl = $('#noir-walk-canvas');
    if (walkEl) {
      const walkers = Array.from({ length: 9 }, (_, i) => ({
        x0: ((i * 183 + 40) % 1440),
        v: (i % 2 === 0 ? 1 : -1) * (14 + (i % 4) * 5),
        h: 22 + (i % 3) * 3,
        ph: i * 1.4,
      }));
      addStage(walkEl, 20, (ctx, W, H, t, P) => {
        ctx.clearRect(0, 0, W, H);
        const ground = H - 22;
        // Faint distant tenement & roofline silhouettes
        ctx.fillStyle = P.bldg2;
        for (let b = 0; b < 28; b++) {
          const bx = b * (W / 28);
          const bh = 22 + ((b * 19) % 34);
          ctx.fillRect(bx, ground - bh, W / 28 - 4, bh);
        }
        // Subtle street horizon & wet cobble reflection bed
        ctx.fillStyle = P.bg2;
        ctx.fillRect(0, ground, W, 22);
        ctx.strokeStyle = P.line;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, ground); ctx.lineTo(W, ground); ctx.stroke();

        // Distant iron harbor railing posts
        ctx.fillStyle = P.bldg;
        for (let px = 12; px < W; px += 48) ctx.fillRect(px, ground - 12, 2, 12);
        ctx.fillRect(0, ground - 12, W, 1.5);

        // Glowing speakeasy doorway silhouette
        const doorX = W * 0.71;
        ctx.fillStyle = P.bldg;
        ctx.fillRect(doorX - 42, ground - 66, 84, 66);
        ctx.fillStyle = `${P.lamp}0.38)`;
        ctx.fillRect(doorX - 12, ground - 38, 24, 38);
        ctx.fillStyle = P.hi;
        ctx.fillRect(doorX - 24, ground - 50, 48, 5);

        // 5 Overhanging Noir Streetlamps casting crisp conical downward pools (never clipped at top!)
        const lamps = [0.09, 0.28, 0.49, 0.71, 0.91];
        for (const frac of lamps) {
          const lx = W * frac, ly = ground - 72;
          const cone = ctx.createLinearGradient(lx, ly, lx, ground + 12);
          cone.addColorStop(0, `${P.lamp}0.46)`);
          cone.addColorStop(0.72, `${P.lamp}0.12)`);
          cone.addColorStop(1, `${P.lamp}0)`);
          ctx.fillStyle = cone;
          ctx.beginPath();
          ctx.moveTo(lx - 4, ly + 2);
          ctx.lineTo(lx - 68, ground);
          ctx.lineTo(lx + 68, ground);
          ctx.lineTo(lx + 4, ly + 2);
          ctx.closePath();
          ctx.fill();
          // Lamp pole + curved bracket
          ctx.strokeStyle = P.bldg; ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.moveTo(lx - 10, ground);
          ctx.lineTo(lx - 10, ly + 4);
          ctx.quadraticCurveTo(lx - 10, ly - 5, lx, ly);
          ctx.stroke();
          ctx.fillStyle = P.hi;
          ctx.beginPath(); ctx.arc(lx, ly + 2, 3, 0, Math.PI * 2); ctx.fill();
          // Wet cobble shimmering reflections
          ctx.fillStyle = `${P.lamp}0.20)`;
          ctx.fillRect(lx - 30, ground + 4, 60, 2.5);
          ctx.fillStyle = `${P.lamp}0.10)`;
          ctx.fillRect(lx - 18, ground + 11, 36, 2);
        }

        // Gliding 1930s noir coupe with twin headlight beam
        const carX = ((t * 68) % (W + 320)) - 160;
        const hlg = ctx.createLinearGradient(carX + 66, ground - 8, carX + 185, ground - 8);
        hlg.addColorStop(0, `${P.lamp}0.48)`);
        hlg.addColorStop(1, `${P.lamp}0)`);
        ctx.fillStyle = hlg;
        ctx.beginPath();
        ctx.moveTo(carX + 66, ground - 11);
        ctx.lineTo(carX + 185, ground - 22);
        ctx.lineTo(carX + 185, ground + 2);
        ctx.lineTo(carX + 66, ground - 6);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#040706';
        ctx.fillRect(carX, ground - 16, 66, 12);
        ctx.beginPath();
        ctx.moveTo(carX + 14, ground - 16);
        ctx.lineTo(carX + 24, ground - 26);
        ctx.lineTo(carX + 48, ground - 26);
        ctx.lineTo(carX + 56, ground - 16);
        ctx.fill();
        ctx.fillStyle = P.hi;
        ctx.fillRect(carX + 64, ground - 12, 3, 3);

        // Walking fedora & trenchcoat silhouettes
        for (const w of walkers) {
          const x = (((w.x0 + t * w.v) % (W + 80)) + (W + 80)) % (W + 80) - 40;
          const stride = Math.sin(t * 7 + w.ph) * 2.5;
          ctx.fillStyle = '#050807';
          ctx.fillRect(x - 4, ground - w.h + 6, 8, w.h - 10);
          ctx.fillRect(x - 3 + stride * 0.5, ground - 6, 2.2, 6);
          ctx.fillRect(x + 1 - stride * 0.5, ground - 6, 2.2, 6);
          ctx.beginPath(); ctx.arc(x, ground - w.h + 3, 3.2, 0, Math.PI * 2); ctx.fill();
          ctx.fillRect(x - 6, ground - w.h + 1, 12, 1.8);
          ctx.fillStyle = 'rgba(0,0,0,0.34)';
          ctx.fillRect(x - 4, ground + 2, 8, 9);
        }
      });
    }

    if (stages.length && !reduced.matches) {
      stageRaf = requestAnimationFrame(runStages);
      listen(reduced, 'change', () => {
        if (reduced.matches && stageRaf) { cancelAnimationFrame(stageRaf); stageRaf = 0; }
      });
    }
    cleanup.push(() => {
      if (stageRaf) cancelAnimationFrame(stageRaf);
      stageVis?.disconnect();
    });

    return () => { events.abort(); cleanup.forEach(fn => fn()); };
  }
  function failed(error) {
    document.documentElement.classList.remove('omerta-returning-boot');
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
      const landingLink = document.querySelector('link[rel="stylesheet"][href^="/noir-landing.css"]');
      const preCount = Number(CONFIG.preStyleCount || 0);
      const [, response] = await Promise.all([
        Promise.allSettled([
          ...CONFIG.styles.map((url, idx) => asset(url, true, idx < preCount ? landingLink : null, 1)),
          ...CONFIG.scripts.map(url => asset(url, false, null, 1)),
        ]),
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
      document.documentElement.classList.remove('omerta-returning-boot');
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
  restore ||= ['token', 'claimed', 'autherr', 'emailVerify'].some(key => fragment.has(key));
  window.OmertaLandingReady = true;
  if (restore) void openCity(null);
  else {
    fetch('/site-entry.json', { credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then(response => response.ok ? response.json() : null)
      .then(config => { if (config?.xOAuth === true) $('#xoauth-row')?.classList.remove('hidden'); })
      .catch(() => {});
    fetch('/v1/blotter?limit=1', { credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        const p = data?.pulse;
        const slot = $('#hero-fact-players');
        if (slot && p && Number(p.livingPlayers || 0) > 0) {
          slot.textContent = `${Number(p.livingPlayers).toLocaleString()} live · ${Number(p.livingAgents || 0)} AI`;
        }
      })
      .catch(() => {});
  }
}
