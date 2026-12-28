/* OMERTÀ — AAA Noir Command Shell ("Wet Cobblestone & Brass Command").
 * Presentation & ergonomics layer: living district backdrop, unified HUD chrome,
 * pillar quick-nav, tactical objective compaction, and live approach telemetry preview.
 * All gameplay mutations remain server-authoritative on their original controls. */
(function () {
  'use strict';

  const screens = {
    start: 'Command Desk',
    business: 'Enterprise Desk',
    world: 'Command Center',
    profile: 'My Profile',
    streets: 'The Streets',
    pvp: 'Wet Work',
    kitchen: 'The Kitchen',
    family: 'The Family',
    map: 'City Map',
    deeds: 'Street Deeds',
    crew: 'The Crew',
    discover: 'Find People',
    market: 'Black Market',
    garage: 'The Garage',
    empire: 'The Empire',
    speakeasy: 'The Speakeasy',
    boxing: 'The Fights',
    races: 'Street Races',
    stable: 'The Stable',
    scores: 'Big Scores',
    loans: 'The Shylock',
    portfolio: 'Going Legit',
    estate: 'The Estate',
    life: 'The Life',
    pen: 'The Pen',
    law: 'The Law',
    wire: 'The Wire',
    store: 'The Store',
    city: 'City Events',
    den: 'The Den',
    port: 'The Port',
    desk: 'Content Desk',
    fieldwork: 'Quest Journal',
    deck: 'The Console',
  };

  const primary = [
    ['start', 'Command', '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'],
    ['streets', 'Streets', '<path d="m8 3-4 18m12-18 4 18M12 3v4m0 3v4m0 3v4"/>'],
    ['map', 'City Map', '<path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Zm6-3v15m6-12v15"/>'],
    ['family', 'Syndicate', '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m2-16a3 3 0 0 1 0 6m4 10v-3a6 6 0 0 0-3-5"/>'],
    ['empire', 'Empire', '<path d="M4 21V9h7v12m0-16h9v16M2 21h20M7 12v1m0 3v1m8-9v1m3-1v1m-3 3v1m3-1v1m-3 3v1m3-1v1"/>'],
  ];

  const sectionTabs = {
    start: ['start', 'profile', 'estate', 'store', 'deck'],
    streets: ['streets', 'garage', 'life', 'pvp', 'law', 'pen', 'wire', 'den', 'speakeasy', 'boxing', 'races', 'stable'],
    map: ['map', 'city', 'world', 'deeds', 'discover', 'desk', 'fieldwork'],
    family: ['family', 'crew'],
    empire: ['empire', 'kitchen', 'scores', 'market', 'port', 'portfolio', 'loans'],
  };

  const hubQuickLinks = {
    start: [['start', 'Overview'], ['profile', 'Profile'], ['estate', 'Estate'], ['store', 'Store']],
    streets: [['streets', 'Streets'], ['garage', 'Garage'], ['life', 'The Life'], ['pvp', 'Wet Work'], ['law', 'The Law'], ['pen', 'The Pen']],
    map: [['map', 'City Map'], ['city', 'City Events'], ['deeds', 'Deeds'], ['fieldwork', 'Quests'], ['world', 'Command']],
    family: [['family', 'Family'], ['crew', 'Crew'], ['scores', 'Big Scores'], ['discover', 'People']],
    empire: [['empire', 'Empire'], ['kitchen', 'Kitchen'], ['scores', 'Big Scores'], ['market', 'Market'], ['port', 'Port'], ['loans', 'Loans'], ['portfolio', 'Going Legit']],
  };

  const DISTRICT_ART = {
    docks: { desktop: '/art/district-v2-docks-960.webp', mobile: '/art/district-v2-docks-480.webp' },
    foundry: { desktop: '/art/district-v2-foundry-960.webp', mobile: '/art/district-v2-foundry-480.webp' },
    neon: { desktop: '/art/district-v2-neon-interior-960.webp', mobile: '/art/district-v2-neon-interior-480.webp' },
    brick: { desktop: '/art/district-brick-960.webp', mobile: '/art/district-brick-480.webp' },
    canal: { desktop: '/art/district-canal-960.webp', mobile: '/art/district-canal-480.webp' },
    cathedral: { desktop: '/art/district-cathedral-960.webp', mobile: '/art/district-cathedral-480.webp' },
  };

  const optional = '.ux-progression[data-ux-progression]:not([data-ux-primary="true"]),.ux-story[data-ux-story],.ux-world-panel,.ux-identity,.ux-community[data-community-host],#ux-coordination,[data-investigation-ux]';
  const nativeOptional = 'details.ux-tactics[data-ux-tactics],details.ux-context-rules,details[data-investigation-ux]';
  const protectedContent = '[data-do],[data-operation-primary],.operation-action-terms,.operation-choice-terms,.operation-receipt,[data-operation-retry],[data-operation-tab]';
  const words = value => String(value ?? '').replace(/[_-]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
  const number = value => value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value).toLocaleString() : '';
  const text = (element, value) => { if (element && element.textContent !== String(value)) element.textContent = value; };

  window.createOmertaNoirShell = function ({ getState, navigate, workspace }) {
    let owner = '', localPanels = {}, localNative = {}, observer = null, watched = null, timer = null, sequence = 0;
    let receipt = null, coachObserver = null, watchedCoach = null, receiptTimer = null;
    let lastDistrictArt = '', lastCashSeen = null, deltaTimer = null, stageEl = null, approachWired = false;
    const nativePanels = new WeakMap();
    const state = () => getState() || {};
    const account = () => String(state().session?.accountId || state().me?.accountId || state().me?.id || '');
    const characterKey = () => {
      const me = state().me;
      return me ? `${owner}:${me.id || ''}:${me.generation || ''}` : '';
    };
    const localKey = () => `omerta_noir_panels:${owner}`;
    const layout = () => workspace?.get('layout', {}) || {};
    const panelChoices = () => ({ ...localPanels, ...layout().noirPanels });
    const nativeChoices = () => ({ ...localNative, ...layout().noirNativePanels });

    function unwrapReceipt(latest) {
      const disclosure = latest?.parentElement?.matches('details.noir-previous-result') ? latest.parentElement : null;
      if (disclosure) disclosure.replaceWith(latest);
    }

    function syncOwner() {
      const next = account();
      if (!state().me) { receipt = null; lastCashSeen = null; }
      if (next === owner) return;
      owner = next; localPanels = {}; localNative = {}; receipt = null; lastCashSeen = null;
      try { localPanels = JSON.parse(localStorage.getItem(localKey()) || '{}') || {}; } catch { /* Browser storage is optional. */ }
      try { localNative = JSON.parse(localStorage.getItem(`omerta_noir_native:${owner}`) || '{}') || {}; } catch { /* Browser storage is optional. */ }
    }

    function savePanel(key, open) {
      localPanels = { ...panelChoices(), [key]: open };
      try { localStorage.setItem(localKey(), JSON.stringify(localPanels)); } catch { /* Browser storage is optional. */ }
      workspace?.set('layout', { ...layout(), noirPanels: localPanels }, { label: open ? 'Open an optional panel' : 'Close an optional panel' });
    }

    function saveNative(key, open) {
      localNative = { ...nativeChoices(), [key]: open };
      try { localStorage.setItem(`omerta_noir_native:${owner}`, JSON.stringify(localNative)); } catch { /* Browser storage is optional. */ }
      workspace?.set('layout', { ...layout(), noirNativePanels: localNative }, { label: open ? 'Open an optional tool' : 'Close an optional tool' });
    }

    /* ── Living District Backdrop Stage + Peripheral Atmospheric Telemetry ── */
    function renderAtmosphere() {
      const main = document.getElementById('screen-main');
      const me = state().me;
      if (!main || !me) return;

      if (!stageEl || !stageEl.isConnected) {
        stageEl = document.getElementById('aaa-district-stage');
        if (!stageEl) {
          stageEl = document.createElement('div');
          stageEl.id = 'aaa-district-stage';
          stageEl.className = 'aaa-district-stage';
          stageEl.setAttribute('aria-hidden', 'true');
          stageEl.innerHTML = '<div class="aaa-stage-art"></div><div class="aaa-stage-fog"></div><div class="aaa-stage-lamp"></div><div class="aaa-stage-vignette"></div>';
          main.prepend(stageEl);
        }
      }

      const loc = String(me.loc || 'docks').toLowerCase();
      const artRec = DISTRICT_ART[loc] || DISTRICT_ART.docks;
      const isPhone = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches;
      const src = isPhone ? artRec.mobile : artRec.desktop;
      if (src !== lastDistrictArt) {
        lastDistrictArt = src;
        const artNode = stageEl.querySelector('.aaa-stage-art');
        if (artNode) artNode.style.backgroundImage = `url("${src}")`;
      }

      const heat = Number(me.heat || 0);
      const hp = Number(me.health ?? 100);
      const heatTier = heat >= 85 ? 'siren' : heat >= 65 ? 'hot' : heat >= 40 ? 'warm' : 'calm';
      const hpTier = hp < 30 ? 'critical' : hp < 60 ? 'warn' : 'ok';
      const statusTint = Number(me.jailSeconds || 0) > 0 ? 'lockup'
        : Number(me.hospSeconds || 0) > 0 ? 'hospital'
        : Number(me.safeSeconds || 0) > 0 ? 'safehouse'
        : Number(me.law?.witproSeconds || 0) > 0 ? 'witpro'
        : 'clean';

      if (main.dataset.district !== loc) main.dataset.district = loc;
      if (main.dataset.heatTier !== heatTier) main.dataset.heatTier = heatTier;
      if (main.dataset.hpTier !== hpTier) main.dataset.hpTier = hpTier;
      if (main.dataset.statusTint !== statusTint) main.dataset.statusTint = statusTint;
      const tab = String(state().currentTab || 'start');
      if (main.dataset.activeTab !== tab) main.dataset.activeTab = tab;

      // Live HUD Cash delta feedback (floating +$ / -$ pop near #vitals .v-cash)
      const cashNow = Number(me.cash);
      if (Number.isFinite(cashNow)) {
        if (lastCashSeen !== null && cashNow !== lastCashSeen) {
          const diff = cashNow - lastCashSeen;
          const cashEl = document.querySelector('#vitals .v-cash');
          if (cashEl) {
            cashEl.classList.remove('tick-up', 'tick-down');
            void cashEl.offsetWidth;
            cashEl.classList.add(diff > 0 ? 'tick-up' : 'tick-down');
            let badge = document.getElementById('aaa-cash-delta');
            if (!badge) {
              badge = document.createElement('span');
              badge.id = 'aaa-cash-delta';
              badge.className = 'aaa-cash-delta';
              badge.setAttribute('aria-hidden', 'true');
              cashEl.after(badge);
            }
            badge.textContent = `${diff > 0 ? '+' : '−'}$${Math.abs(diff).toLocaleString()}`;
            badge.className = `aaa-cash-delta is-live ${diff > 0 ? 'is-gain' : 'is-loss'}`;
            clearTimeout(deltaTimer);
            deltaTimer = setTimeout(() => {
              cashEl.classList.remove('tick-up', 'tick-down');
              badge?.classList.remove('is-live');
            }, 1350);
          }
        }
        lastCashSeen = cashNow;
      }
    }

    function mountNavigation() {
      const sidebar = document.getElementById('city-sidebar');
      if (!sidebar) return;
      let nav = document.getElementById('noir-primary-nav');
      if (!nav) {
        nav = document.createElement('nav');
        nav.id = 'noir-primary-nav';
        nav.className = 'noir-primary-nav';
        nav.setAttribute('aria-label', 'Main destinations');
        const label = document.createElement('div');
        label.className = 'noir-nav-label';
        label.textContent = 'OPERATIONS';
        nav.append(label);
        for (const [id, title, paths] of primary) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'noir-nav-item';
          button.dataset.noirTab = id;
          button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg><span>${title}</span><span class="noir-nav-arrow" aria-hidden="true">›</span>`;
          button.onclick = () => navigate(id);
          nav.append(button);
        }
        const playerCard = document.getElementById('noir-player-card');
        if (playerCard && playerCard.parentElement === sidebar) playerCard.after(nav);
        else sidebar.prepend(nav);
      }
      const tab = state().currentTab;
      const simple = Boolean(state().isSimpleMode);
      const unlocked = typeof state().isTabUnlocked === 'function' ? state().isTabUnlocked : () => true;
      const current = Object.keys(sectionTabs).find(id => sectionTabs[id].includes(tab));
      for (const button of nav.querySelectorAll('[data-noir-tab]')) {
        const key = button.dataset.noirTab;
        const active = key === current;
        const hasUnlocked = !simple || active || (sectionTabs[key] || []).some(t => unlocked(t));
        button.hidden = !hasUnlocked;
        button.classList.toggle('is-active', active);
        if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
      }
    }

    function renderPlayer() {
      const sidebar = document.getElementById('city-sidebar'), me = state().me;
      if (!sidebar || !me) return;
      let card = document.getElementById('noir-player-card');
      if (!card) {
        card = document.createElement('section');
        card.id = 'noir-player-card';
        card.className = 'noir-player-card';
        card.setAttribute('aria-label', 'Your character');
        card.innerHTML = '<div class="noir-player-identity"><span class="noir-avatar" aria-hidden="true"></span><div class="noir-player-idcopy"><div class="noir-player-name"></div><div class="noir-player-meta"></div></div></div><div class="noir-player-xp" aria-label="Level progress"><div class="noir-player-xp-row"><span class="noir-player-rank"></span><span class="noir-player-xp-val"></span></div><div class="noir-player-xp-track"><i></i></div></div><div class="noir-player-foot"><span class="noir-player-location"></span><span class="noir-player-status"></span></div>';
        sidebar.prepend(card);
      } else if (sidebar.firstElementChild !== card) {
        sidebar.prepend(card);
      }
      const avatar = card.querySelector('.noir-avatar');
      if (me.id) {
        let portrait = avatar.querySelector('img');
        if (!portrait) { portrait = document.createElement('img'); portrait.alt = ''; portrait.width = 48; portrait.height = 56; avatar.replaceChildren(portrait); }
        const source = `/v1/avatar/${encodeURIComponent(me.id)}`;
        if (portrait.getAttribute('src') !== source) portrait.src = source;
      } else text(avatar, Array.from(String(me.name || '')).slice(0, 1).join('').toUpperCase());

      text(card.querySelector('.noir-player-name'), me.name || '');
      const metaParts = [
        number(me.level) ? `Lvl ${number(me.level)}` : '',
        number(me.generation) ? `Gen ${number(me.generation)}` : '',
        me.path ? words(me.path) : '',
      ].filter(Boolean);
      text(card.querySelector('.noir-player-meta'), metaParts.join(' · '));

      const D = Number(state().rules?.pacing?.levelDivisor || 0);
      const lvl = Math.max(1, Number(me.level || 1));
      const rep = Number(me.respect || 0);
      let xpPct = 0, xpLabel = '';
      if (D > 0) {
        const floorR = D * (lvl - 1) ** 2, nextR = D * lvl ** 2;
        xpPct = Math.max(0, Math.min(100, Math.round(((rep - floorR) / Math.max(1, nextR - floorR)) * 100)));
        xpLabel = `${Math.max(0, nextR - rep).toLocaleString()} to L${lvl + 1}`;
      } else {
        xpLabel = `${rep.toLocaleString()} rep`;
      }
      text(card.querySelector('.noir-player-rank'), me.gang?.tag ? `[${me.gang.tag}]` : (me.book?.chapter?.name || 'Street Operator'));
      text(card.querySelector('.noir-player-xp-val'), xpLabel);
      const barFill = card.querySelector('.noir-player-xp-track > i');
      if (barFill) barFill.style.width = `${xpPct}%`;

      const locName = (state().rules?.districts || []).find(d => d.id === me.loc)?.name || words(me.loc);
      text(card.querySelector('.noir-player-location'), `● ${locName}`);

      const statusEl = card.querySelector('.noir-player-status');
      const statusText = me.onchainCrafting ? 'ONCHAIN'
        : Number(me.jailSeconds || 0) > 0 ? 'LOCKUP'
        : Number(me.hospSeconds || 0) > 0 ? 'DOC CARE'
        : Number(me.safeSeconds || 0) > 0 ? 'SAFEHOUSE'
        : Number(me.heat || 0) >= 65 ? `HEAT ${number(me.heat)}`
        : me.bank > 0 ? `BANK $${number(me.bank)}`
        : '';
      text(statusEl, statusText);
      if (statusEl) {
        statusEl.dataset.tone = Number(me.jailSeconds || 0) > 0 || Number(me.heat || 0) >= 65 ? 'danger'
          : Number(me.hospSeconds || 0) > 0 || Number(me.safeSeconds || 0) > 0 ? 'cold'
          : 'neutral';
      }
    }

    function renderHeading() {
      const panel = document.getElementById('tabpanel');
      if (!panel) return;
      let heading = document.getElementById('noir-screen-heading');
      if (!heading) {
        heading = document.createElement('header');
        heading.id = 'noir-screen-heading';
        heading.className = 'noir-screen-heading';
        heading.innerHTML = '<div class="noir-heading-lead"><div class="noir-screen-kicker"></div><div class="noir-heading-row"><h2></h2><a class="noir-codex-link" href="/wiki" target="_blank" rel="noopener">Codex <span aria-hidden="true">↗</span></a></div></div><nav id="aaa-hub-rail" class="aaa-hub-rail" aria-label="Section views"></nav>';
        panel.prepend(heading);
      }
      const { currentTab, me, tabs } = state(), screen = screens[currentTab];
      const section = primary.find(([id]) => sectionTabs[id].includes(currentTab));
      const sectionKey = section?.[0] || 'start';
      const locName = (state().rules?.districts || []).find(d => d.id === me?.loc)?.name || words(me?.loc);
      text(heading.querySelector('.noir-screen-kicker'), [section?.[1], locName].filter(Boolean).join(' · '));
      text(heading.querySelector('h2'), screen || tabs?.[currentTab] || words(currentTab));

      const hubRail = heading.querySelector('#aaa-hub-rail');
      if (hubRail) {
        const simple = Boolean(state().isSimpleMode);
        const unlocked = typeof state().isTabUnlocked === 'function' ? state().isTabUnlocked : () => true;
        const rawLinks = hubQuickLinks[sectionKey] || [];
        const links = simple ? rawLinks.filter(([id]) => id === currentTab || unlocked(id)) : rawLinks;
        const sig = `${sectionKey}:${currentTab}:${simple ? 1 : 0}:${links.map(([id]) => id).join(',')}`;
        if (hubRail.dataset.sig !== sig) {
          hubRail.dataset.sig = sig;
          hubRail.replaceChildren();
          for (const [id, label] of links) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'aaa-hub-pill';
            btn.dataset.hubTab = id;
            btn.textContent = label;
            if (id === currentTab) {
              btn.classList.add('is-active');
              btn.setAttribute('aria-current', 'page');
            }
            btn.onclick = () => navigate(id);
            hubRail.append(btn);
          }
        }
      }
    }

    function renderReceipt() {
      syncOwner();
      const latest = document.getElementById('operation-latest');
      if (!state().me) {
        receipt = null;
        unwrapReceipt(latest);
        return;
      }
      const result = latest?.querySelector('[data-operation-receipt]');
      if (!result) {
        unwrapReceipt(latest);
        return;
      }
      const charKey = characterKey();
      const id = result.dataset.operationReceipt;
      const isNewReceipt = !receipt || receipt.owner !== owner || receipt.charKey !== charKey || receipt.id !== id;
      if (isNewReceipt) receipt = { owner, charKey, id, tab: state().currentTab, open: false };
      let disclosure = latest.parentElement?.matches('details.noir-previous-result') ? latest.parentElement : null;
      if (state().currentTab === receipt.tab) {
        if (disclosure) disclosure.replaceWith(latest);
        return;
      }
      if (!disclosure) {
        disclosure = document.createElement('details');
        disclosure.className = 'noir-previous-result';
        const summary = document.createElement('summary');
        summary.textContent = 'Last operation · View result';
        disclosure.append(summary);
        disclosure.open = receipt.open;
        latest.before(disclosure);
        disclosure.append(latest);
        disclosure.addEventListener('toggle', () => {
          if (disclosure.isConnected && receipt && receipt.owner === owner && receipt.charKey === characterKey()) receipt.open = disclosure.open;
        });
      } else if (isNewReceipt) {
        disclosure.open = receipt.open;
      }
    }

    /* ── Interactive 3-Approach Crime Card Telemetry Preview (Mouse + Keyboard) ── */
    function wireApproachTelemetry() {
      if (approachWired) return;
      const bodies = document.getElementById('tabbodies');
      if (!bodies) return;
      approachWired = true;
      const preview = (btn) => {
        const card = btn?.closest?.('.noir-job-card');
        if (!card) return;
        const approach = btn.dataset.approach || 'standard';
        card.dataset.previewApproach = approach;
        const payEl = card.querySelector('[data-job-pay]');
        const heatEl = card.querySelector('[data-job-heat]');
        const oddsEl = card.querySelector('[data-job-odds]');
        if (payEl && btn.dataset.previewPay) payEl.textContent = btn.dataset.previewPay;
        if (heatEl && btn.dataset.previewHeat) heatEl.textContent = btn.dataset.previewHeat;
        if (oddsEl && btn.dataset.previewOdds) oddsEl.textContent = btn.dataset.previewOdds;
      };
      const reset = (card) => {
        if (!card) return;
        const defBtn = card.querySelector('.verbrow button[data-approach="standard"]');
        if (defBtn) preview(defBtn);
        else delete card.dataset.previewApproach;
      };
      bodies.addEventListener('pointerover', (e) => {
        const btn = e.target?.closest?.('.noir-job-card .verbrow button[data-approach]');
        if (btn) preview(btn);
      });
      bodies.addEventListener('focusin', (e) => {
        const btn = e.target?.closest?.('.noir-job-card .verbrow button[data-approach]');
        if (btn) preview(btn);
      });
      bodies.addEventListener('pointerout', (e) => {
        const card = e.target?.closest?.('.noir-job-card');
        if (card && !card.contains(e.relatedTarget)) reset(card);
      });
      bodies.addEventListener('focusout', (e) => {
        const card = e.target?.closest?.('.noir-job-card');
        if (card && !card.contains(e.relatedTarget)) reset(card);
      });
    }

    function watchCoach() {
      const coach = document.getElementById('coachwrap');
      if (!coach || watchedCoach === coach) return;
      coachObserver?.disconnect(); watchedCoach = coach;
      coachObserver = new MutationObserver(() => {
        if (receiptTimer) return;
        receiptTimer = setTimeout(() => { receiptTimer = null; renderReceipt(); }, 16);
      });
      coachObserver.observe(coach, { childList: true, subtree: true });
    }

    function foldKey(root) {
      const type = root.hasAttribute('data-ux-tactics') ? 'tactics'
        : root.classList.contains('ux-context-rules') ? 'screen-rules'
        : root.dataset.uxProgression ? `progression:${root.dataset.uxProgression}`
        : root.dataset.uxStory ? `story:${root.dataset.uxStory}`
        : root.dataset.investigationUx ? `investigation:${root.dataset.investigationUx}`
        : root.id || root.dataset.uxPanel || root.classList.item(0);
      return `${state().currentTab}:${type}`;
    }

    function foldNative(panel) {
      const choices = nativeChoices();
      for (const root of panel.querySelectorAll(nativeOptional)) {
        if (root.parentElement?.closest(optional) || root.querySelector(protectedContent)) continue;
        const key = foldKey(root), saved = typeof choices[key] === 'boolean' ? choices[key] : undefined;
        let record = nativePanels.get(root);
        if (!record) {
          record = { owner: '', key, saved: undefined, suppress: null };
          nativePanels.set(root, record);
          root.addEventListener('toggle', () => {
            if (!root.isConnected || record.owner !== owner) return;
            if (record.suppress !== null && record.suppress === root.open) { record.suppress = null; return; }
            record.suppress = null;
            record.saved = root.open;
            saveNative(record.key, root.open);
          });
        }
        const firstVisit = record.owner !== owner;
        const hydratedChoice = saved !== undefined && saved !== record.saved;
        if (!firstVisit && !hydratedChoice) continue;
        record.owner = owner; record.key = key; record.saved = saved;
        const open = saved === true;
        if (root.open !== open && !root.contains(document.activeElement)) {
          record.suppress = open;
          root.open = open;
        }
      }
    }

    function setFold(root, open, button) {
      const value = String(open);
      if (root.dataset.noirOpen !== value) root.dataset.noirOpen = value;
      if (button.getAttribute('aria-expanded') !== value) button.setAttribute('aria-expanded', value);
    }

    function orderSupplementary(panel) {
      const saved = layout().order?.[state().currentTab];
      const customOrder = Array.isArray(saved) ? saved : saved?.root;
      if (Array.isArray(customOrder) && customOrder.length) return;
      const children = [...panel.children];
      const tools = children.filter(root => root.matches(`${optional},${nativeOptional}`)
        && !root.querySelector(`${protectedContent},[role="alert"],[aria-invalid="true"],[aria-live="assertive"]`));
      if (!tools.length || tools.some(root => root.contains(document.activeElement))) return;
      const tail = children.slice(-tools.length);
      if (tools.every((root, index) => tail[index] === root)) return;
      for (const root of tools) panel.append(root);
    }

    function foldPanels() {
      syncOwner();
      if (!state().me) return;
      const panel = document.getElementById(`tab-${state().currentTab}`);
      if (!panel) return;
      foldNative(panel);
      const choices = panelChoices();
      for (const root of panel.querySelectorAll(optional)) {
        if (root.parentElement?.closest(optional)) continue;
        if (root.querySelector(protectedContent)) {
          root.classList.remove('noir-foldable');
          delete root.dataset.noirOpen;
          root.querySelector(':scope > .noir-panel-toggle')?.remove();
          continue;
        }
        if (root.tagName === 'DETAILS') continue;
        const key = foldKey(root);
        let button = root.querySelector(':scope > .noir-panel-toggle');
        const title = root.querySelector('h2,h3,header strong')?.textContent.trim()
          || (root.dataset.investigationUx ? `${words(root.dataset.investigationUx)} tools` : 'More about your character');
        if (!button) {
          button = document.createElement('button'); button.type = 'button'; button.className = 'noir-panel-toggle';
          const label = document.createElement('span'); label.className = 'noir-panel-title';
          const chevron = document.createElement('span'); chevron.className = 'noir-panel-chevron'; chevron.textContent = '+'; chevron.setAttribute('aria-hidden', 'true');
          button.append(label, chevron); root.prepend(button);
          button.onclick = () => { const open = root.dataset.noirOpen !== 'true'; savePanel(root.dataset.noirPanelKey || foldKey(root), open); setFold(root, open, button); };
        }
        root.classList.add('noir-foldable'); root.dataset.noirPanelKey = key;
        text(button.querySelector('.noir-panel-title'), title);
        const controlled = [...root.children].filter(child => child !== button && !child.classList.contains('ux-panel-handle'));
        for (const child of controlled) if (!child.id) child.id = `noir-panel-content-${++sequence}`;
        const controls = controlled.map(child => child.id).join(' ');
        if (button.getAttribute('aria-controls') !== controls) button.setAttribute('aria-controls', controls);
        const editing = root.contains(document.activeElement) && document.activeElement !== button;
        const invalid = !!root.querySelector('[role="alert"],[aria-invalid="true"],[aria-live="assertive"]');
        setFold(root, editing || invalid || choices[key] === true, button);
      }
      orderSupplementary(panel);
    }

    function watchPanels() {
      const bodies = document.getElementById('tabbodies');
      if (!bodies || watched === bodies) return;
      observer?.disconnect(); watched = bodies;
      observer = new MutationObserver(records => {
        if (document.hidden) return;
        const external = records.some(record => [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 && !node.classList.contains('noir-panel-toggle') && !node.closest('.noir-panel-toggle')));
        if (!external || timer) return;
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
        timer = schedule(() => { timer = null; foldPanels(); });
      });
      observer.observe(bodies, { childList: true, subtree: true });
    }

    function render() {
      syncOwner();
      if (!state().me) {
        receipt = null;
        unwrapReceipt(document.getElementById('operation-latest'));
        return;
      }
      renderAtmosphere();
      renderPlayer();
      mountNavigation();
      renderHeading();
      renderReceipt();
      foldPanels();
      watchPanels();
      watchCoach();
      wireApproachTelemetry();
    }

    return {
      render,
      beforeRender: renderReceipt,
      afterRender: render,
      reloadWorkspace: render,
      recordOperation(value) {
        syncOwner();
        receipt = { owner, charKey: characterKey(), id: String(value.id), tab: state().currentTab, open: false };
        renderReceipt();
      },
      destroy() {
        observer?.disconnect(); coachObserver?.disconnect();
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(timer);
        clearTimeout(timer); clearTimeout(receiptTimer); clearTimeout(deltaTimer);
      },
    };
  };
})();
