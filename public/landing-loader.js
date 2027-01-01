export function landingLoader() {
  'use strict';
  /* OMERTA_LANDING_CONFIG */
  /* OMERTA_LANDING_LANGUAGES */
  /* OMERTA_LANDING_SCENES */
  /* OMERTA_PUBLIC_LANDING */
  try {
    delete document.documentElement.dataset.omertaSkin;
    delete document.documentElement.dataset.retroTheme;
  } catch { /* ignore */ }
  const $ = selector => document.querySelector(selector);
  const readNonce = el => (el && (el.nonce || el.getAttribute?.('nonce'))) || '';
  const detectCspNonce = () => readNonce(document.currentScript)
    || readNonce(Array.from(document.scripts || []).find(s => readNonce(s)))
    || readNonce(document.querySelector?.('script[nonce], style[nonce]'))
    || '';
  const cspNonce = detectCspNonce();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const entries = '#btn-guest, #btn-guest2, #btn-xoauth, #btn-hero-xoauth, #btn-provider, #btn-wallet-onboard, #btn-recover, #btn-email-start, #btn-email-verify';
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
      else {
        node.async = false; node.src = url;
        const activeNonce = cspNonce || detectCspNonce();
        if (activeNonce) node.nonce = activeNonce;
      }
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
  let prefetched = false, runtimePromise = null;
  function fetchRuntime() {
    if (!runtimePromise) {
      runtimePromise = fetch(CONFIG.runtime, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(20000) });
    }
    return runtimePromise;
  }
  function prefetchCity() {
    if (prefetched || ready || loading || navigator.connection?.saveData) return;
    prefetched = true;
    try {
      void fetchRuntime().catch(() => { runtimePromise = null; });
      for (const url of (CONFIG.styles || [])) {
        if (!url || document.head.querySelector(`link[rel="prefetch"][href="${url}"]`)) continue;
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'style';
        link.href = url;
        document.head.append(link);
      }
    } catch { /* prefetch is strictly optional */ }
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
    utilHost?.append(picker);
    cleanup.push(() => { picker.remove(); });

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
              const mapPin = document.querySelector(`.hero-map-pin[data-map-district="${d.id}"]`);
              const pinSub = mapPin?.querySelector('.hero-map-pin__sub');
              if (d.holder?.name) {
                if (badge) {
                  badge.textContent = `HELD BY ${d.holder.name}`;
                  badge.className = 'atlas-holder is-family';
                  badge.hidden = false;
                }
                if (mapPin && pinSub) {
                  pinSub.textContent = d.holder.name.slice(0, 18);
                  mapPin.classList.add('is-family');
                  mapPin.classList.remove('is-npc');
                }
                liveDistrictHolders[d.id] = { label: d.holder.name, kind: 'family' };
              } else if (d.occupiedBy?.name) {
                if (badge) {
                  badge.textContent = `CARTEL · ${d.occupiedBy.name}`;
                  badge.className = 'atlas-holder is-npc';
                  badge.hidden = false;
                }
                if (mapPin && pinSub) {
                  pinSub.textContent = d.occupiedBy.name.slice(0, 18);
                  mapPin.classList.add('is-npc');
                  mapPin.classList.remove('is-family');
                }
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

    // Lazy live Daily Caper 60-second Ghost Challenge inside hero (#hero-caper-challenge)
    const caperBox = $('#hero-caper-challenge');
    const caperCopy = $('#hero-caper-copy');
    const caperKicker = $('#hero-caper-kicker');
    const caperBtn = $('#btn-hero-caper');
    const caperLink = $('#hero-caper-link');
    if (caperBox && caperCopy && typeof fetch === 'function') {
      fetch('/v1/caper/public', { credentials: 'omit', referrerPolicy: 'no-referrer', signal: events.signal })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (events.signal.aborted || !data || !data.seedCode) return;
          const seed = String(data.seedCode);
          const ghost = data.ghost && data.ghost.name ? data.ghost : null;
          if (caperKicker) caperKicker.textContent = `60-SECOND DAILY CAPER · SEED ${seed}`;
          const silverPts = Number(data.medals?.silver || 0);
          caperCopy.textContent = ghost && Number(ghost.score || 0) > 0
            ? (silverPts > 0 && Number(ghost.score) > silverPts * 1.4
              ? `Clear 🥈 Silver (${silverPts.toLocaleString()} pts) or chase ${ghost.name}${ghost.isAgent ? ' [AI]' : ''}'s ${Number(ghost.score).toLocaleString()}-pt ghost across ${Number(data.totalStops || 5)} stops — free, no wallet.`
              : `Beat ${ghost.name}${ghost.isAgent ? ' [AI]' : ''}'s ${Number(ghost.score).toLocaleString()}-pt ghost across ${Number(data.totalStops || 5)} noir stops — free, no wallet.`)
            : `Run today's ${Number(data.totalStops || 5)}-stop seeded noir caper in 60 seconds — free, no wallet.`;
          if (caperLink) caperLink.setAttribute('href', `/caper/${encodeURIComponent(seed)}`);
          const launchCaper = (chosenPlay = '') => {
            try {
              sessionStorage.setItem('omerta_post_guest_tab', 'start');
              if (chosenPlay) sessionStorage.setItem('omerta_caper_first_play', chosenPlay);
              else sessionStorage.removeItem('omerta_caper_first_play');
              const nextUrl = new URL(location.href);
              nextUrl.searchParams.set('caper', seed);
              nextUrl.searchParams.set('caperAuto', '1');
              if (chosenPlay) nextUrl.searchParams.set('caperPlay', chosenPlay);
              else nextUrl.searchParams.delete('caperPlay');
              if (ghost?.name) nextUrl.searchParams.set('ghost', ghost.name);
              history.replaceState(null, '', nextUrl.pathname + nextUrl.search + nextUrl.hash);
            } catch { /* ignore history/storage errors */ }
            $('#btn-guest')?.click();
          };
          const stop1Host = $('#hero-caper-stop1');
          const stop1 = Array.isArray(data.stops) ? data.stops[0] : null;
          if (stop1Host && stop1 && stop1.title) {
            stop1Host.textContent = '';
            const titleEl = document.createElement('div');
            titleEl.className = 'd';
            titleEl.style.cssText = 'font-size:12px;margin-bottom:5px';
            const b = document.createElement('b');
            b.textContent = `Stop 1/${Number(data.totalStops || 5)} · ${stop1.title}`;
            titleEl.append(b, ` (${stop1.districtName || 'The City'}) — pick your opening move:`);
            const btnRow = document.createElement('div');
            btnRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
            const approaches = [
              ['quiet', `Quiet (+${Number(stop1.heatQuiet || 6)} Heat)`],
              ['standard', `Standard (+${Number(stop1.heatStandard || 12)} Heat)`],
              ['loud', `Go Loud (+${Number(stop1.heatLoud || 22)} Heat)`],
            ];
            for (const [playKey, label] of approaches) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = playKey === 'standard' ? 'act prime' : 'act';
              btn.dataset.heroCaperPlay = playKey;
              btn.style.cssText = 'font-size:11.5px;padding:4px 9px;min-height:34px';
              btn.textContent = label;
              listen(btn, 'pointerenter', prefetchCity, { passive: true, once: true });
              listen(btn, 'focus', prefetchCity, { passive: true, once: true });
              listen(btn, 'click', () => launchCaper(playKey));
              btnRow.append(btn);
            }
            stop1Host.append(titleEl, btnRow);
            stop1Host.hidden = false;
          }
          if (caperBtn) {
            listen(caperBtn, 'click', () => launchCaper(''));
          }
          caperBox.hidden = false;
        }).catch(() => {});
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

    for (const sel of ['#btn-guest', '#btn-guest2', '#btn-hero-caper', '#btn-hero-xoauth']) {
      const node = $(sel);
      if (!node) continue;
      listen(node, 'pointerenter', prefetchCity, { passive: true, once: true });
      listen(node, 'focus', prefetchCity, { passive: true, once: true });
    }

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
  let auxPromise = null;
  function loadAux(landingLink) {
    if (auxPromise) return auxPromise;
    const auxStyles = Array.isArray(CONFIG.auxStyles) ? CONFIG.auxStyles : [];
    const auxScripts = Array.isArray(CONFIG.auxScripts) ? CONFIG.auxScripts : [];
    if (!auxStyles.length && !auxScripts.length) {
      auxPromise = Promise.resolve();
      window.OmertaAuxReady = auxPromise;
      return auxPromise;
    }
    auxPromise = Promise.allSettled([
      ...auxStyles.map(url => asset(url, true, landingLink, 1)),
      ...auxScripts.map(url => asset(url, false, null, 1)),
    ]).then(() => {
      window.OmertaAuxLoaded = true;
      try { window.OmertaMountAux?.(); } catch { /* optional enhancement mount */ }
      document.dispatchEvent(new CustomEvent('omerta:aux-loaded'));
    });
    window.OmertaAuxReady = auxPromise;
    return auxPromise;
  }
  async function openCity(target) {
    if (loading) return loading;
    if (ready) { target?.click(); return; }
    lastTarget = target;
    $('#city-load-retry')?.remove(); setBusy(true); announce('Loading the city…');
    loading = (async () => {
      const landingLink = document.querySelector('link[rel="stylesheet"][href^="/noir-landing.css"]');
      const preCount = Number(CONFIG.preStyleCount || 0);
      const runtimeReq = fetchRuntime();
      runtimePromise = null;
      const [, response] = await Promise.all([
        Promise.allSettled([
          ...CONFIG.styles.map((url, idx) => asset(url, true, idx < preCount ? landingLink : null, 1)),
          ...CONFIG.scripts.map(url => asset(url, false, null, 1)),
        ]),
        runtimeReq,
      ]);
      if (!response.ok) {
        if (response.status === 409) partial = true;
        throw new Error('The city program could not be loaded.');
      }
      const program = await response.text();
      unmount();
      partial = true;
      const script = document.createElement('script');
      const activeNonce = cspNonce || detectCspNonce();
      if (activeNonce) script.nonce = activeNonce;
      script.textContent = program;
      document.body.append(script);
      if (window.OmertaGameReady !== true) { partial = true; throw new Error('The game did not complete initialization.'); }
      void loadAux(landingLink);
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
  window.OmertaLandingTransport?.loaded?.();
  if (restore) void openCity(null);
  else {
    fetch('/site-entry.json', { credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then(response => response.ok ? response.json() : null)
      .then(config => {
        if (config?.xOAuth === true) {
          $('#xoauth-row')?.classList.remove('hidden');
          $('#btn-hero-xoauth')?.classList.remove('hidden');
        }
      })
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
