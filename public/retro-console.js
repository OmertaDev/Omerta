
/* Presentation only. Reads the existing screen list and uses the existing navigation callback. */
(function () {
  'use strict';
  window.createOmertaRetroConsole = function ({ getState, navigate }) {
    const uiParam = new URLSearchParams(location.search).get('ui');
    const savedUiMode = (() => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem('omerta_ui_mode') : null; } catch { return null; } })();
    const retroActive = uiParam === 'retro' || (savedUiMode === 'retro' && uiParam !== 'classic');
    if (!retroActive) {
      try {
        delete document.documentElement.dataset.omertaSkin;
        delete document.documentElement.dataset.retroTheme;
      } catch { /* noop */ }
      return { render() {} };
    }
    const root = document.documentElement;
    root.dataset.omertaSkin = 'retro';
    const THEMES = [['xbox', 'Retro Phosphor'], ['winamp', 'Winamp Steel'], ['amber', 'CRT Amber']];
    const STORAGE_THEME = 'omerta_retro_theme';
    const STORAGE_PINS = 'omerta_retro_pins_v1';
    const STORAGE_SHADE = 'omerta_retro_shade_v1';
    const DEFAULT_PINS = ['streets', 'map', 'kitchen', 'market'];
    const STARTER_SCREENS = new Set(['start', 'streets', 'map', 'kitchen', 'family', 'crew', 'profile']);
    const TIER_FILTERS = [['all', 'All'], ['chapter', 'Chapter Now'], ['starter', 'Starter'], ['street', 'Street'], ['rackets', 'Rackets'], ['syndicate', 'Syndicate'], ['city', 'City']];
    const SCREEN_TIER_BUCKET = {
      start: 'street', streets: 'street', garage: 'street', life: 'street', pen: 'street', law: 'street', profile: 'street',
      kitchen: 'rackets', empire: 'rackets', business: 'rackets', market: 'rackets', port: 'rackets', loans: 'rackets', portfolio: 'rackets', store: 'rackets',
      pvp: 'syndicate', family: 'syndicate', crew: 'syndicate', scores: 'syndicate', wire: 'syndicate', discover: 'syndicate', estate: 'syndicate',
      map: 'city', city: 'city', world: 'city', deeds: 'city', desk: 'city', fieldwork: 'city', den: 'city', speakeasy: 'city', boxing: 'city', races: 'city', stable: 'city', deck: 'city',
    };
    const TAB_UNLOCK_LEVELS = {
      portfolio: 1, empire: 3, law: 5, port: 10, world: 10, desk: 10,
      business: 12, deeds: 15, wire: 18, deck: 20, speakeasy: 26, estate: 30,
    };
    const RACK_CHANNELS = [
      ['retro-street-wire', 'CH-01 // STREET WIRE'],
      ['retro-bank-counter', 'CH-02 // BANK COUNTER'],
      ['retro-atlas', 'CH-03 // DISTRICT ATLAS'],
      ['retro-switchboard', 'CH-04 // FAMILY SWITCHBOARD'],
      ['retro-crew-dispatch', 'CH-05 // CREW DISPATCH'],
      ['retro-score-ops', 'CH-06 // BIG SCORES'],
      ['retro-player-record', 'CH-07 // PLAYER RECORD'],
      ['retro-credit-ledger', 'CH-08 // CREDIT LEDGER'],
      ['retro-market-exchange', 'CH-09 // BLACK MARKET'],
      ['retro-estate-register', 'CH-10 // ESTATE REGISTRY'],
      ['retro-front-office', 'CH-11 // EMPIRE LEDGER'],
      ['retro-capital-account', 'CH-13 // CAPITAL DESK'],
      ['retro-case-docket', 'CH-14 // CASE DOCKET'],
      ['retro-pen-intake', 'CH-15 // PEN INTAKE'],
      ['retro-dossier', 'CH-16 // CITY TERMINAL'],
      ['retro-harbor-control', 'CH-12 // HARBOR CONTROL'],
    ];
    const CHORD_ROUTES = {
      s: 'streets', m: 'map', b: 'streets:bank', k: 'kitchen', f: 'family',
      c: 'crew', h: 'start', p: 'port', e: 'empire', d: 'deeds',
      l: 'law', i: 'profile', a: 'market', o: 'scores',
    };
    const safeGet = key => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null; } catch { return null; } };
    const safeSet = (key, val) => { try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, val); } catch { /* Optional storage. */ } };
    function applyTheme(next) {
      const valid = THEMES.some(([id]) => id === next) ? next : 'xbox';
      root.dataset.retroTheme = valid;
      safeSet(STORAGE_THEME, valid);
      if (themePicker && typeof themePicker.querySelectorAll === 'function') {
        for (const btn of themePicker.querySelectorAll('[data-retro-theme-choice]')) {
          btn.setAttribute('aria-pressed', String(btn.dataset.retroThemeChoice === valid));
        }
      }
      return valid;
    }
    const savedTheme = safeGet(STORAGE_THEME);
    if (THEMES.some(([id]) => id === savedTheme)) root.dataset.retroTheme = savedTheme;

    let audioCtx = null, audioComp = null, audioGestured = false;
    function retroSfxEnabled() {
      if (typeof window !== 'undefined' && window.OmertaAudio && typeof window.OmertaAudio.enabled === 'function') {
        return Boolean(window.OmertaAudio.enabled());
      }
      const raw = safeGet('omerta_sfx');
      return raw !== 'off' && raw !== '0';
    }
    function retroVolumeScale() {
      for (const key of ['omerta_feedback', 'omerta_feel_v1']) {
        try {
          const feel = JSON.parse(safeGet(key) || 'null');
          if (feel && Number.isFinite(Number(feel.volume))) return Math.max(0, Math.min(1, Number(feel.volume) / 100));
        } catch { /* default scale */ }
      }
      return 1;
    }
    function retroSfx(kind) {
      if (!audioGestured || !retroSfxEnabled() || root.dataset.omertaSkin !== 'retro') return;
      if (kind === 'chime' && typeof window !== 'undefined' && window.OmertaAudio && typeof window.OmertaAudio.recentlyPlayed === 'function' && window.OmertaAudio.recentlyPlayed('cash', 250)) return;
      const vol = retroVolumeScale();
      if (vol <= 0) return;
      // Route through the unified compressed OmertaAudio bus to prevent duplicate AudioContexts and clipping.
      if (typeof window !== 'undefined' && window.OmertaAudio && typeof window.OmertaAudio.playRetro === 'function') {
        if (window.OmertaAudio.playRetro(kind, vol)) return;
      }
      const Ctx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
      if (typeof Ctx !== 'function') return;
      try {
        if (!audioCtx) {
          audioCtx = new Ctx();
          audioComp = typeof audioCtx.createDynamicsCompressor === 'function' ? audioCtx.createDynamicsCompressor() : null;
          if (audioComp) audioComp.connect(audioCtx.destination);
        }
        if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') audioCtx.resume().catch(() => {});
        const now = audioCtx.currentTime;
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.connect(gain); gain.connect(audioComp || audioCtx.destination);
        gain.gain.setValueAtTime(0.0001, now);
        if (kind === 'pad') {
          osc.type = 'square';
          osc.frequency.setValueAtTime(520, now);
          osc.frequency.exponentialRampToValueAtTime(240, now + 0.032);
          gain.gain.linearRampToValueAtTime(Math.max(0.002, 0.045 * vol), now + 0.004);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.036);
          osc.start(now); osc.stop(now + 0.038);
        } else if (kind === 'chime') {
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(660, now);
          osc.frequency.setValueAtTime(990, now + 0.045);
          gain.gain.linearRampToValueAtTime(Math.max(0.002, 0.04 * vol), now + 0.004);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
          osc.start(now); osc.stop(now + 0.14);
        } else if (kind === 'buzz') {
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(165, now);
          gain.gain.linearRampToValueAtTime(Math.max(0.002, 0.035 * vol), now + 0.005);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
          osc.start(now); osc.stop(now + 0.085);
        } else {
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(1350, now);
          osc.frequency.exponentialRampToValueAtTime(580, now + 0.022);
          gain.gain.linearRampToValueAtTime(Math.max(0.002, 0.032 * vol), now + 0.003);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.026);
          osc.start(now); osc.stop(now + 0.028);
        }
      } catch { /* Hardware audio is optional. */ }
    }
    const groups = {
      start: 'Start & Streets', streets: 'Start & Streets', garage: 'Start & Streets', life: 'Start & Streets', profile: 'Start & Streets',
      pvp: 'Crime & Combat', scores: 'Crime & Combat', pen: 'Crime & Combat', law: 'Crime & Combat', wire: 'Crime & Combat',
      kitchen: 'Empire & Trade', empire: 'Empire & Trade', business: 'Empire & Trade', market: 'Empire & Trade',
      port: 'Empire & Trade', loans: 'Empire & Trade', portfolio: 'Empire & Trade', store: 'Empire & Trade',
      family: 'Social & Factions', crew: 'Social & Factions', discover: 'Social & Factions', deeds: 'Social & Factions',
      den: 'Vice & Sport', speakeasy: 'Vice & Sport', boxing: 'Vice & Sport', races: 'Vice & Sport', stable: 'Vice & Sport',
      map: 'City & System', city: 'City & System', world: 'City & System', desk: 'City & System',
      fieldwork: 'City & System', estate: 'City & System', deck: 'City & System',
    };
    let directory, nav, buttons = new Map(), signature = '', classicToggle = null, themePicker = null, keysOpenBtn = null, prefsOpenBtn = null, prefsDialog = null, keysDialog = null, commandDock = null, dirDock = null, historyWired = false, shortcutsWired = false, dirOutsideWired = false, restoring = false, lastHistoryTab = '', userNavigated = false, lastFocus = { tab: '', id: '', at: 0 }, prevVitals = null, chordAt = 0, activeTierFilter = 'all';
    function applyDirectoryFilter() {
      const playerLvl = Number(getState()?.me?.level || 1);
      for (const [id, button] of buttons) {
        const bucket = SCREEN_TIER_BUCKET[id] || 'city';
        const unlockLvl = TAB_UNLOCK_LEVELS[id] || 0;
        const matches = activeTierFilter === 'all'
          || (activeTierFilter === 'chapter' ? (unlockLvl === 0 || playerLvl >= unlockLvl)
          : activeTierFilter === 'starter' ? STARTER_SCREENS.has(id) : bucket === activeTierFilter);
        if (button.hidden !== !matches) button.hidden = !matches;
      }
      if (nav && Array.isArray(nav.children)) {
        for (const sec of nav.children) {
          if (!sec || sec === dirDock || sec.id === 'retro-dir-dock') continue;
          if (Array.isArray(sec.children)) {
            const hasVisible = sec.children.some((c) => c?.dataset?.retroTab && !c.hidden);
            const shouldHide = activeTierFilter !== 'all' && !hasVisible;
            if (sec.hidden !== shouldHide) sec.hidden = shouldHide;
          }
        }
      } else if (nav && typeof nav.querySelectorAll === 'function') {
        for (const sec of nav.querySelectorAll(':scope > .retro-directory-section')) {
          if (sec === dirDock || sec.id === 'retro-dir-dock') continue;
          const hasVisible = [...sec.querySelectorAll('button[data-retro-tab]')].some((b) => !b.hidden);
          const shouldHide = activeTierFilter !== 'all' && !hasVisible;
          if (sec.hidden !== shouldHide) sec.hidden = shouldHide;
        }
      }
    }
    let pendingFocus = null;
    function rememberFocus(tabEl, target) {
      if (target?.id && tabEl?.id?.startsWith('tab-')) {
        lastFocus = { tab: tabEl.id.slice(4), id: target.id, at: Date.now() };
      }
    }
    function applyPendingFocus(tabEl) {
      if (!pendingFocus || !tabEl || tabEl.id !== 'tab-' + pendingFocus.tab) return false;
      if (Date.now() - pendingFocus.at >= 5000) { pendingFocus = null; return false; }
      const el = tabEl.querySelector(pendingFocus.selector) || document.querySelector(pendingFocus.selector);
      if (el && typeof el.focus === 'function') {
        pendingFocus = null;
        el.focus({ preventScroll: true });
        el.scrollIntoView?.({ block: 'center' });
        return true;
      }
      return false;
    }
    function restoreFocus(tabEl) {
      if (applyPendingFocus(tabEl)) return;
      if (!lastFocus.id || !tabEl || tabEl.id !== 'tab-' + lastFocus.tab) return;
      if (Date.now() - lastFocus.at >= 2500 || document.activeElement !== document.body) return;
      const el = document.getElementById(lastFocus.id);
      if (el && tabEl.contains(el)) el.focus({ preventScroll: true });
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('focusin', event => {
        if (lastFocus.id && event?.target?.id !== lastFocus.id) lastFocus = { tab: '', id: '', at: 0 };
      });
    }
    function openScreen(id, opts) {
      userNavigated = true;
      if (directory) directory.open = false;
      retroSfx('click');
      if (opts?.focusSelector) pendingFocus = { tab: id, selector: opts.focusSelector, at: Date.now() };
      else pendingFocus = null;
      if (!opts?.keepFocus) lastFocus = { tab: '', id: '', at: 0 };
      navigate(id);
      if (!opts?.focusSelector && !opts?.keepFocus) {
        if (typeof document.querySelector === 'function') {
          const isFocusVisible = (el) => Boolean(
            el
            && typeof el.focus === 'function'
            && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0)
          );
          const focusScreen = () => {
            if (lastFocus.id) return;
            const active = document.activeElement;
            if (active && active !== document.body && active.closest?.(`#tab-${id}`)) return;
            const target = [
              document.querySelector('#noir-screen-heading h2'),
              document.querySelector(`#tab-${id} h2`),
              document.querySelector(`#tab-${id}`),
              directory?.querySelector?.('summary'),
            ].find(isFocusVisible);
            if (target && typeof target.focus === 'function') {
              if (!target.hasAttribute?.('tabindex') && !/^(BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|A)$/i.test(target.tagName || '')) {
                target.setAttribute?.('tabindex', '-1');
              }
              target.focus({ preventScroll: true });
            }
          };
          focusScreen();
          if (typeof setTimeout === 'function') {
            setTimeout(() => {
              const active = document.activeElement;
              const stranded = !active || active === document.body || active === document.documentElement
                || (active.closest?.('.tab') && !active.closest?.('.tab.on'));
              if (stranded) focusScreen();
            }, 30);
          }
        } else {
          directory?.querySelector?.('summary')?.focus?.();
        }
      }
    }
    function readDeepTab(tabs) {
      if (!tabs) return null;
      const hash = String(location.hash || '').replace(/^#/, '');
      const hashParams = new URLSearchParams(hash);
      const fromHash = hashParams.get('tab') || (tabs[hash] ? hash : null);
      const fromQuery = new URLSearchParams(location.search || '').get('tab');
      const candidate = fromHash || fromQuery;
      return candidate && tabs[candidate] ? candidate : null;
    }
    function syncHistory(id) {
      if (typeof history === 'undefined' || typeof history.pushState !== 'function' || !id) return;
      if (restoring || lastHistoryTab === id) return;
      const nextHash = '#tab=' + encodeURIComponent(id);
      const base = (location.pathname || '/') + (location.search || '');
      try {
        if (!lastHistoryTab || !userNavigated) {
          const keepHash = location.hash && location.hash.startsWith('#tab=') ? location.hash : '';
          const stateTab = keepHash ? (readDeepTab(getState()?.tabs) || id) : id;
          history.replaceState({ retroTab: stateTab }, '', base + keepHash);
          lastHistoryTab = stateTab;
        } else {
          if (location.hash !== nextHash) {
            history.pushState({ retroTab: id }, '', base + nextHash);
          }
          lastHistoryTab = id;
        }
      } catch { /* History updates are optional in restricted contexts. */ }
    }
    function wireHistory() {
      if (historyWired || typeof window.addEventListener !== 'function') return;
      historyWired = true;
      const markNavigated = () => { userNavigated = true; };
      window.addEventListener('pointerdown', markNavigated, { capture: true, passive: true });
      window.addEventListener('keydown', markNavigated, { capture: true });
      const restore = event => {
        const state = getState() || {};
        if (!state.me || !state.tabs) return;
        const target = event?.state?.retroTab || readDeepTab(state.tabs);
        if (!target || !state.tabs[target] || target === state.currentTab) return;
        restoring = true;
        lastHistoryTab = target;
        try { navigate(target); } finally { restoring = false; }
      };
      window.addEventListener('popstate', restore);
      window.addEventListener('hashchange', restore);
    }
    function mountClassicSwitcher() {
      if (classicToggle) return;
      const menu = document.getElementById('game-menu-content');
      if (!menu) return;
      const insertBeforeLogout = node => {
        const logout = document.getElementById('btn-logout');
        if (logout && logout.parentElement === menu && typeof logout.before === 'function') logout.before(node);
        else menu.append(node);
      };
      if (!themePicker && typeof document.createElement === 'function') {
        const picker = document.createElement('div');
        picker.id = 'retro-theme-picker';
        picker.className = 'retro-theme-picker';
        picker.setAttribute('role', 'group');
        picker.setAttribute('aria-label', 'Console finish');
        const label = document.createElement('span');
        label.className = 'game-menu-label';
        label.textContent = 'Console finish';
        const row = document.createElement('div');
        row.className = 'retro-theme-options';
        const activeTheme = root.dataset.retroTheme || 'xbox';
        for (const [id, name] of THEMES) {
          const choice = document.createElement('button');
          choice.type = 'button';
          choice.className = 'act retro-theme-btn';
          choice.dataset.retroThemeChoice = id;
          choice.setAttribute('aria-pressed', String(id === activeTheme));
          choice.textContent = name;
          choice.addEventListener('click', () => {
            applyTheme(id);
            retroSfx('click');
          });
          row.append(choice);
        }
        picker.append(label, row);
        insertBeforeLogout(picker);
        themePicker = picker;
      }
      if (!prefsOpenBtn && typeof document.createElement === 'function') {
        const pBtn = document.createElement('button');
        pBtn.type = 'button';
        pBtn.id = 'retro-prefs-open';
        pBtn.className = 'act';
        pBtn.textContent = 'Preferences (Appearance, Audio, Nav)';
        pBtn.addEventListener('click', () => {
          const menuDetails = document.getElementById('game-menu');
          const returnTarget = menuDetails?.querySelector?.(':scope > summary') || null;
          if (menuDetails) menuDetails.open = false;
          openPrefsDialog(returnTarget);
        });
        insertBeforeLogout(pBtn);
        prefsOpenBtn = pBtn;
      }
      if (!keysOpenBtn && typeof document.createElement === 'function') {
        const keysBtn = document.createElement('button');
        keysBtn.type = 'button';
        keysBtn.id = 'retro-keys-open';
        keysBtn.className = 'act';
        keysBtn.textContent = 'Keyboard shortcuts (?)';
        keysBtn.addEventListener('click', () => {
          const menuDetails = document.getElementById('game-menu');
          const returnTarget = menuDetails?.querySelector?.(':scope > summary') || null;
          if (menuDetails) menuDetails.open = false;
          toggleKeysDialog(true, returnTarget);
        });
        insertBeforeLogout(keysBtn);
        keysOpenBtn = keysBtn;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'retro-switch-classic';
      btn.className = 'act';
      btn.textContent = 'Classic Noir';
      btn.addEventListener('click', () => {
        safeSet('omerta_ui_mode', 'classic');
        const state = getState() || {};
        const params = new URLSearchParams(location.search || '');
        params.set('ui', 'classic');
        params.delete('tab');
        const hash = state.currentTab ? '#tab=' + encodeURIComponent(state.currentTab) : '';
        location.assign((location.pathname || '/') + '?' + params.toString() + hash);
      });
      insertBeforeLogout(btn);
      classicToggle = btn;
    }

    let prefsReturnFocus = null;
    function isFocusableReturnTarget(el) {
      if (!el || typeof el.focus !== 'function' || el === document.body || el === document.documentElement) return false;
      if (el.isConnected === false || el.disabled || el.hidden) return false;
      if (el.closest?.('[hidden], .hidden')) return false;
      const tabPanel = el.closest?.('.tab');
      if (tabPanel && !tabPanel.classList?.contains('on')) return false;
      const closedDetails = el.closest?.('details:not([open])');
      if (closedDetails) {
        const isOwnSummary = el.tagName?.toUpperCase?.() === 'SUMMARY' && el.parentElement === closedDetails;
        if (!isOwnSummary && el !== closedDetails.querySelector?.(':scope > summary')) return false;
      }
      if (el.closest?.('#omerta-prefs-dialog, #retro-keys-dialog')) return false;
      return true;
    }
    function resolveReturnFocus(preferred) {
      const menuSummary = () => document.querySelector?.('#game-menu > summary') || null;
      const tryTarget = (el) => {
        if (!el) return null;
        if (el.closest?.('#game-menu')) {
          const menuDetails = document.getElementById?.('game-menu');
          if (!menuDetails?.open) {
            const sum = menuSummary();
            if (isFocusableReturnTarget(sum)) return sum;
          }
        }
        return isFocusableReturnTarget(el) ? el : null;
      };
      const chosen = tryTarget(preferred) || tryTarget(document.activeElement);
      if (chosen) return chosen;
      const sum = menuSummary();
      if (isFocusableReturnTarget(sum)) return sum;
      const dirSummary = directory?.querySelector?.('summary') || null;
      return isFocusableReturnTarget(dirSummary) ? dirSummary : null;
    }

    function openPrefsDialog(returnFocus) {
      if (typeof document.createElement !== 'function' || !document.body) return;
      const returnTarget = resolveReturnFocus(returnFocus || prefsReturnFocus);
      if (prefsDialog) {
        try { prefsDialog.close?.(); } catch { /* noop */ }
        prefsDialog.remove();
      }
      prefsReturnFocus = returnTarget;
      const dlg = document.createElement('dialog');
      dlg.id = 'omerta-prefs-dialog';
      dlg.className = 'omerta-prefs-dialog';
      dlg.setAttribute('aria-labelledby', 'omerta-prefs-title');
      const activeTheme = root.dataset.retroTheme || 'xbox';
      const activeSfx = retroSfxEnabled();
      const activeVol = Math.round(retroVolumeScale() * 100);
      const activeLang = safeGet('omerta_lang') || 'en';
      dlg.innerHTML = `<div class="omerta-prefs-panel">
        <div class="retro-rack-bar"><span class="retro-rack-led" data-tone="live"></span><span class="retro-rack-ch">SYS-01 // CONSOLE PREFERENCES</span><span class="retro-rack-grooves"></span><button type="button" class="retro-shade-btn" id="prefs-close-x" aria-label="Close preferences">×</button></div>
        <h2 id="omerta-prefs-title">Preferences</h2>
        <div class="omerta-prefs-tabs" role="tablist" aria-label="Preference categories">
          <button type="button" role="tab" aria-selected="true" class="act prime" data-pref-tab="appearance">Appearance</button>
          <button type="button" role="tab" aria-selected="false" class="act" data-pref-tab="audio">Audio &amp; Haptics</button>
          <button type="button" role="tab" aria-selected="false" class="act" data-pref-tab="nav">Navigation</button>
          <button type="button" role="tab" aria-selected="false" class="act" data-pref-tab="lang">Language</button>
        </div>
        <div class="omerta-prefs-pane" data-pref-pane="appearance">
          <p class="d">Choose your console finish or switch to Classic Noir.</p>
          <div class="omerta-prefs-row">${THEMES.map(([id, label]) => `<button type="button" class="act ${id === activeTheme ? 'prime' : ''}" data-pref-theme="${id}">${label}</button>`).join('')}</div>
          <div class="omerta-prefs-row" style="margin-top:10px"><button type="button" class="act" id="prefs-switch-classic">Switch to Classic Noir</button></div>
        </div>
        <div class="omerta-prefs-pane" data-pref-pane="audio" hidden>
          <p class="d">Control unified game sound effects and master volume.</p>
          <div class="omerta-prefs-row">
            <button type="button" class="act ${activeSfx ? 'prime' : ''}" id="prefs-sfx-toggle">${activeSfx ? 'Sound Effects: ON' : 'Sound Effects: OFF'}</button>
            <label style="display:flex;align-items:center;gap:8px">Volume <input id="prefs-vol" type="range" min="0" max="100" value="${activeVol}"> <span id="prefs-vol-val">${activeVol}%</span></label>
          </div>
        </div>
        <div class="omerta-prefs-pane" data-pref-pane="nav" hidden>
          <p class="d">Manage your pinned Quick Deck slots and view keyboard shortcuts.</p>
          <div class="omerta-prefs-row">
            <button type="button" class="act" id="prefs-reset-pins">Reset Quick Deck Pins</button>
            <button type="button" class="act" id="prefs-open-keys">Keyboard Shortcuts (?)</button>
          </div>
        </div>
        <div class="omerta-prefs-pane" data-pref-pane="lang" hidden>
          <p class="d">Select interface display language (menus &amp; chrome).</p>
          <select id="prefs-lang-sel" aria-label="Display language">${(() => {
            const existing = document.querySelector('#game-menu-content select.langpick, select.langpick');
            if (existing && existing.options && existing.options.length) {
              return [...existing.options].map((o) => `<option value="${o.value}"${o.value === activeLang ? ' selected' : ''}>${o.textContent}</option>`).join('');
            }
            return [['en', 'English'], ['es', 'Español (menus)'], ['pt', 'Português (menus)'], ['fr', 'Français (menus)']]
              .map(([v, l]) => `<option value="${v}"${v === activeLang ? ' selected' : ''}>${l}</option>`).join('');
          })()}</select>
        </div>
      </div>`;
      document.body.append(dlg);
      prefsDialog = dlg;
      const close = (restore = true) => {
        try { dlg.close?.(); } catch { /* noop */ }
        dlg.remove();
        if (prefsDialog === dlg) {
          prefsDialog = null;
          prefsReturnFocus = null;
        }
        if (restore) {
          const target = resolveReturnFocus(returnTarget);
          target?.focus?.({ preventScroll: true });
        }
      };
      dlg.querySelector('#prefs-close-x')?.addEventListener('click', () => close(true));
      dlg.addEventListener('click', (e) => { if (e.target === dlg) close(true); });
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(true); });
      const tabsEls = [...dlg.querySelectorAll('[data-pref-tab]')];
      const panes = [...dlg.querySelectorAll('[data-pref-pane]')];
      for (const tb of tabsEls) {
        tb.addEventListener('click', () => {
          const id = tb.dataset.prefTab;
          for (const t of tabsEls) {
            const on = t.dataset.prefTab === id;
            t.setAttribute('aria-selected', String(on));
            t.classList.toggle('prime', on);
          }
          for (const p of panes) p.hidden = p.dataset.prefPane !== id;
        });
      }
      for (const th of dlg.querySelectorAll('[data-pref-theme]')) {
        th.addEventListener('click', () => {
          const picked = applyTheme(th.dataset.prefTheme);
          for (const b of dlg.querySelectorAll('[data-pref-theme]')) b.classList.toggle('prime', b.dataset.prefTheme === picked);
          retroSfx('click');
        });
      }
      dlg.querySelector('#prefs-switch-classic')?.addEventListener('click', () => { close(false); classicToggle?.click(); });
      dlg.querySelector('#prefs-sfx-toggle')?.addEventListener('click', (e) => {
        const next = window.OmertaAudio?.toggle ? window.OmertaAudio.toggle() : !retroSfxEnabled();
        if (!window.OmertaAudio?.toggle) safeSet('omerta_sfx', next ? 'on' : 'off');
        e.currentTarget.textContent = next ? 'Sound Effects: ON' : 'Sound Effects: OFF';
        e.currentTarget.classList.toggle('prime', Boolean(next));
      });
      dlg.querySelector('#prefs-vol')?.addEventListener('input', (e) => {
        const v = Number(e.currentTarget.value);
        const lbl = dlg.querySelector('#prefs-vol-val');
        if (lbl) lbl.textContent = v + '%';
        try {
          const cur = JSON.parse(safeGet('omerta_feedback') || '{}');
          cur.volume = v;
          safeSet('omerta_feedback', JSON.stringify(cur));
        } catch { /* noop */ }
      });
      dlg.querySelector('#prefs-reset-pins')?.addEventListener('click', () => {
        safeSet(STORAGE_PINS, JSON.stringify(DEFAULT_PINS));
        const st = getState() || {};
        if (st.me && st.tabs) syncCommandDock(st.me, st.tabs, st.currentTab);
        retroSfx('chime');
      });
      dlg.querySelector('#prefs-open-keys')?.addEventListener('click', () => { close(false); toggleKeysDialog(true, returnTarget); });
      dlg.querySelector('#prefs-lang-sel')?.addEventListener('change', (e) => {
        const next = e.currentTarget.value;
        safeSet('omerta_lang', next);
        const nativeLang = document.querySelector('#game-menu-content select.langpick, select.langpick, #ux-lang-select, [data-lang-select]');
        if (nativeLang) { nativeLang.value = next; nativeLang.dispatchEvent(new Event('change', { bubbles: true })); }
      });
      if (typeof dlg.showModal === 'function') dlg.showModal();
    }
    function atlas(tab, districts) {
      if (!tab || !districts.length || tab.querySelector('.retro-atlas')) return;
      const positions = new Map([
        ['docks',[15,22]], ['canal',[50,16]], ['neon',[85,22]],
        ['brick',[17,76]], ['foundry',[50,65]], ['cathedral',[84,76]],
      ]);
      if (!tab || !districts.length) return;
      const board = document.createElement('nav');
      board.className = 'retro-atlas';
      board.setAttribute('aria-label', 'District Atlas');
      const caption = document.createElement('h2');
      caption.textContent = 'District Atlas';
      const legend = document.createElement('p');
      legend.className = 'retro-atlas-legend';
      legend.textContent = 'Borders only. Select a district to inspect its turf and properties.';
      const graph = document.createElement('div');
      graph.className = 'retro-atlas-plot';
      const svg = name => document.createElementNS('http://www.w3.org/2000/svg',name);
      const wires = svg('svg');
      wires.setAttribute('viewBox','0 0 100 100');
      wires.setAttribute('preserveAspectRatio','none');
      wires.setAttribute('aria-hidden','true');
      graph.append(wires);
      const seen = new Set();
      const placed = new Set(districts.filter(d => positions.has(d.id)).map(d => d.id));
      for (const d of districts) {
        const p = positions.get(d.id);
        if (!placed.has(d.id)) continue;
        for (const neighbour of Array.isArray(d.neighbours) ? d.neighbours : []) {
          if (!placed.has(neighbour) || neighbour === d.id) continue;
          const edge = [d.id,neighbour].sort().join(':');
          if (seen.has(edge)) continue;
          seen.add(edge);
          const line = svg('line'), q = positions.get(neighbour);
          for (const [k,v] of Object.entries({x1:p[0],y1:p[1],x2:q[0],y2:q[1]})) line.setAttribute(k,v);
          line.setAttribute('data-atlas-edge',edge);
          wires.append(line);
        }
      }
      const other = document.createElement('div');
      other.className = 'retro-atlas-other';
      for (const d of districts) {
        const target = [...tab.querySelectorAll('[data-atlas-card]')].find(c => c.dataset.atlasCard === d.id);
        if (!target) continue;
        const key = document.createElement('button');
        key.type = 'button';
        key.className = 'retro-atlas-district';
        key.textContent = (d.isHere ? '● ' : '') + d.name + (d.flashpoint ? ' ⚡' : '');
        key.dataset.atlasDistrict = d.id;
        if (d.isHere) key.dataset.atlasHere = 'true';
        key.addEventListener('click', () => {
          target.focus();
          target.scrollIntoView({block:'nearest'});
        });
        const p = positions.get(d.id);
        if (p) {
          key.style.insetInlineStart = p[0] + '%';
          key.style.insetBlockStart = p[1] + '%';
          graph.append(key);
        } else other.append(key);
      }
      board.append(caption,legend,graph);
      if (other.childElementCount) board.append(other);
      tab.prepend(board);
    }
    function family(tab, state) {
      if (!tab || tab.querySelector('.retro-switchboard')) return;
      const panel = document.createElement('section');
      panel.className = 'retro-switchboard';
      panel.setAttribute('aria-labelledby', 'retro-family-title');
      const line = document.createElement('div');
      line.className = 'retro-switchboard-line';
      line.textContent = state === 'member' ? 'MEMBER LINE' : state === 'recruit' ? 'RECRUITMENT LINE' : 'RECORD UNAVAILABLE';
      const title = document.createElement('h2');
      title.id = 'retro-family-title';
      title.textContent = 'Family Switchboard';
      panel.append(line, title);
      const channels = [
        ['fam-war-room', 'War Room'],
        ['fam-members', 'Roster'], ['fam-roster', 'Posts'],
        ['fam-war', 'Turf'], ['fam-diplomacy', 'Diplomacy'],
        ['fam-sov', 'Strongholds'], ['fam-commission', 'Commission'],
        ['fam-foundation', 'Foundation'], ['fam-charter', 'Charter'],
        ['fam-regalia', 'Regalia'],
      ];
      const panelNav = document.createElement('nav');
      panelNav.setAttribute('aria-label', 'Family channels');
      for (const [id, label] of channels) {
        const drawer = tab.querySelector('[data-sect="' + id + '"]');
        const summary = drawer?.querySelector('summary');
        if (!summary) continue;
        drawer.id = 'retro-' + id;
        const key = document.createElement('button');
        key.type = 'button';
        key.dataset.retroFamilyChannel = id;
        key.textContent = label;
        key.setAttribute('aria-controls', drawer.id);
        const sync = () => key.setAttribute('aria-expanded', String(drawer.open));
        sync();
        drawer.addEventListener('toggle', sync);
        key.addEventListener('click', () => {
          drawer.open = true;
          sync();
          summary.focus();
          summary.scrollIntoView({ block: 'nearest' });
        });
        panelNav.append(key);
      }
      if (panelNav.childElementCount) panel.append(panelNav);
      tab.prepend(panel);
    }

    const bankOwner = new WeakMap();
    function bankDraft(tab, me) {
      const input = tab?.querySelector('#bank-amt');
      return me?.id && input && document.activeElement === input && bankOwner.get(input) === me.id ? input.value : null;
    }

    function bankCounter(tab, me) {
      const amount = tab?.querySelector('#bank-amt'), panel = amount?.parentElement;
      if (!panel || !me) return;
      bankOwner.set(amount, me.id);
      let detail = panel.querySelector('.retro-bank-readings');
      if (!detail) {
        panel.classList.add('retro-bank-counter');
        const title = panel.querySelector('.t');
        if (title) {
          title.id = 'retro-bank-title';
          panel.setAttribute('role', 'region');
          panel.setAttribute('aria-labelledby', title.id);
        }
        detail = document.createElement('div');
        detail.className = 'retro-bank-readings';
        detail.innerHTML = '<dl>'
          + '<div><dt>Pocket cash</dt><dd data-retro-bank-cash></dd></div>'
          + '<div><dt>Total banked</dt><dd data-retro-bank-bank></dd></div>'
          + '<div><dt>Cleared</dt><dd data-retro-bank-cleared></dd></div>'
          + '<div><dt>In transit</dt><dd data-retro-bank-transit></dd></div>'
          + '</dl><p class="retro-bank-courier"></p>';
        title?.after(detail);
      }
      const { cash, bank, bankInTransit: transit } = me;
      for (const [key, value] of [['cash',cash], ['bank',bank], ['cleared',Number.isFinite(bank) && Number.isFinite(transit) ? Math.max(0,bank-transit) : null], ['transit',transit]]) {
        detail.querySelector('[data-retro-bank-' + key + ']').textContent =
          Number.isFinite(value) ? '$' + value.toLocaleString('en-US') : 'Unavailable';
      }
      detail.querySelector('.retro-bank-courier').textContent = !Number.isFinite(transit) ? 'Courier status unavailable.'
        : transit > 0 ? 'Courier out. Lootable until it clears.' : 'No cash in transit.';
      restoreFocus(tab);
    }

    function streets(tab, me) {
      const jobs = tab?.querySelector('.noir-job-card');
      if (!jobs || !me) return;
      bankCounter(tab, me);
      let panel = tab.querySelector('.retro-street-wire');
      if (!panel) {
        panel = document.createElement('section');
        panel.className = 'retro-street-wire';
        panel.setAttribute('aria-labelledby', 'retro-street-wire-title');
        panel.innerHTML = '<div class="retro-street-live"><div><p>THE STREETS / JOB DESK</p><h2 id="retro-street-wire-title">Street Wire</h2></div>'
          + '<dl><div><dt>Nerve</dt><dd data-retro-street-nerve></dd></div><div><dt>Heat</dt><dd data-retro-street-heat></dd></div><div><dt>Tip-Off</dt><dd data-retro-street-pity></dd></div></dl></div>';
        const controls = document.createElement('nav');
        controls.setAttribute('aria-label', 'Street boards');
        for (const [label, id] of [['Street Jobs', null], ['Daily Work', 'streets-daily'], ['Training', 'streets-train'], ['Freight', 'streets-goods']]) {
          const target = id ? tab.querySelector('[data-sect="' + id + '"]') : jobs;
          const focus = id ? target?.querySelector('summary') : target;
          if (!target || !focus) continue;
          if (!focus.id) focus.id = id ? ('retro-sect-' + id) : 'retro-street-jobs';
          if (!id) focus.tabIndex = -1;
          const key = document.createElement('button');
          key.type = 'button';
          key.textContent = label;
          key.addEventListener('click', () => {
            const liveTarget = id ? tab.querySelector('[data-sect="' + id + '"]') : tab.querySelector('.noir-job-card');
            const liveFocus = id ? liveTarget?.querySelector('summary') : liveTarget;
            if (!liveTarget || !liveFocus?.isConnected) return;
            if (!liveFocus.id) liveFocus.id = id ? ('retro-sect-' + id) : 'retro-street-jobs';
            if (id) liveTarget.open = true;
            else liveFocus.tabIndex = -1;
            rememberFocus(tab, liveFocus);
            liveFocus.focus({ preventScroll: true });
            liveFocus.scrollIntoView({ block: 'start' });
          });
          controls.append(key);
        }
        if (tab.querySelector('#st-hotloot-toggle')) {
          const hlBtn = document.createElement('button');
          hlBtn.type = 'button';
          hlBtn.textContent = 'Hot Loot & Temper';
          hlBtn.addEventListener('click', () => {
            const btn = tab.querySelector('#st-hotloot-toggle');
            if (!btn) return;
            rememberFocus(tab, btn);
            btn.focus({ preventScroll: true });
            btn.closest('#hot-loot-strip')?.scrollIntoView({ block: 'center' });
          });
          controls.append(hlBtn);
        }
        const catJump = document.createElement('button');
        catJump.type = 'button';
        catJump.textContent = 'Workshop & Catalyst';
        catJump.addEventListener('click', () => navigate('garage'));
        controls.append(catJump);
        const toolJump = document.createElement('button');
        toolJump.type = 'button';
        toolJump.textContent = 'Tools & Repair';
        toolJump.addEventListener('click', () => navigate('content'));
        controls.append(toolJump);
        if (tab.querySelector('#bank-amt')) {
          const bank = document.createElement('button');
          bank.type = 'button';
          bank.textContent = 'Bank Counter';
          bank.addEventListener('click', () => {
            const input = tab.querySelector('#bank-amt');
            if (!input) return;
            rememberFocus(tab, input);
            input.focus({ preventScroll: true });
            input.closest('.retro-bank-counter')?.scrollIntoView({ block: 'center' });
          });
          controls.append(bank);
        }
        panel.append(controls);
        tab.prepend(panel);
      }
      const value = number => Number.isFinite(number) ? String(number) : '—';
      panel.querySelector('[data-retro-street-nerve]').textContent = value(me.nerve) + ' / ' + value(me.maxNerve);
      const pityEl = panel.querySelector('[data-retro-street-pity]');
      if (pityEl) {
        const hl = me.hotLoot;
        pityEl.textContent = hl ? `${value(hl.pity)}/${value(hl.pityMax)} · ${value(hl.slotsUsed)}/${value(hl.slotsMax)} hot` : '—';
      }
      panel.querySelector('[data-retro-street-heat]').textContent = value(me.heat);
      const sigSummary = window.OmertaInterconnect?.buildSignalSummary?.(me, 'streets') || [];
      let sigLine = panel.querySelector('[data-retro-street-bridges]');
      if (sigSummary.length) {
        if (!sigLine) {
          sigLine = document.createElement('p');
          sigLine.className = 'retro-street-bridges';
          sigLine.dataset.retroStreetBridges = '1';
          sigLine.style.cssText = 'margin:6px 0 0;font-size:11px;opacity:.9';
          panel.append(sigLine);
        }
        sigLine.textContent = 'ACTIVE BRIDGES: ' + sigSummary.join(' · ');
      } else if (sigLine) {
        sigLine.remove();
      }
    }


    function firstWeek(tab) {
      const dossier = tab?.querySelector('.start-first-week');
      if (!dossier || dossier.dataset.retroFirstWeek) return;
      dossier.dataset.retroFirstWeek = 'dossier';
      if (tab.querySelector('#start-first-job-card')) return;
      const entry = dossier.querySelector('.start-next-card [data-obgo="ob_crime"]');
      if (!entry) return;
      const strip = document.createElement('ol');
      strip.className = 'retro-first-job-steps';
      strip.setAttribute('aria-label', 'Your first street job');
      for (const label of ['Pick a job', 'Pull the job', 'Check the result']) {
        const step = document.createElement('li');
        step.textContent = label;
        strip.append(step);
      }
      entry.before(strip);
      entry.textContent = 'Choose a street job';
    }


    function profile(tab, me) {
      if (!tab?.querySelector('.msp-banner') || !me?.id) return;
      let panel = tab.querySelector('.retro-player-record');
      if (!panel) {
        panel = document.createElement('section');
        panel.className = 'retro-player-record';
        panel.setAttribute('aria-labelledby', 'retro-player-record-title');
        panel.innerHTML = '<p class="retro-record-kicker">PERSONAL FILE / CURRENT STATUS</p><h2 id="retro-player-record-title">Player Record</h2>'
          + '<p class="retro-record-status"></p><dl class="retro-record-readings"></dl><nav aria-label="Profile tools"></nav>';
        const readings = panel.querySelector('dl');
        for (const [id, label] of [['health','Health'], ['energy','Energy'], ['nerve','Nerve']]) {
          const group = document.createElement('div'), name = document.createElement('dt'), data = document.createElement('dd');
          const value = document.createElement('span'), bar = document.createElement('meter');
          name.textContent = label;
          bar.dataset.retroPlayerStat = id;
          bar.setAttribute('aria-label', label);
          data.append(value, bar);
          group.append(name, data);
          readings.append(group);
        }
        const controls = panel.querySelector('nav');
        for (const [label, action] of [
          ['Edit my story', () => { const bio = tab.querySelector('#prof-bio'); bio?.focus(); }],
          ['View estate', () => navigate('estate')],
        ]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.addEventListener('click', action);
          controls.append(button);
        }
        tab.prepend(panel);
      }
      const identity = Number(me.jailSeconds) > 0 ? 'In lockup' : Number(me.hospSeconds) > 0 ? 'Recovering in hospital' : '';
      const wallet = me.wallet ? 'Wallet linked' : 'Wallet not linked';
      panel.querySelector('.retro-record-status').textContent = [identity,wallet].filter(Boolean).join(' · ');
      for (const [id, cap] of [['health',null],['energy','maxEnergy'],['nerve','maxNerve']]) {
        const meter = panel.querySelector('[data-retro-player-stat="' + id + '"]');
        const amount = me[id], limit = cap ? me[cap] : 100, known = Number.isFinite(amount) && Number.isFinite(limit) && limit > 0;
        meter.hidden = !known;
        meter.previousElementSibling.textContent = known ? amount + ' / ' + limit : 'Unavailable';
        if (known) { meter.max = limit; meter.value = amount; meter.setAttribute('aria-valuetext', amount + ' of ' + limit); }
        else { meter.removeAttribute('value'); meter.removeAttribute('max'); meter.removeAttribute('aria-valuetext'); }
      }
    }

    function loans(tab, board, me) {
      const offerTitle = tab.querySelector('[data-retro-loan-target="offers"]');
      const bookTitle = tab.querySelector('[data-retro-loan-target="book"]');
      const amount = tab.querySelector('#ln-amt');
      if (!offerTitle || !bookTitle || !amount || !me || tab.querySelector('.retro-credit-ledger')) return;
      const section = document.createElement('section');
      section.className = 'retro-credit-ledger';
      section.setAttribute('aria-labelledby','retro-credit-ledger-title');
      section.innerHTML = '<p class="retro-record-kicker">LENDING DESK / IN-GAME CASH</p>'
        + '<h2 id="retro-credit-ledger-title">Credit Ledger</h2><dl>'
        + '<div><dt>You owe</dt><dd data-retro-loan-debt></dd></div>'
        + '<div><dt>Owed to you</dt><dd data-retro-loan-receivable></dd></div>'
        + '<div><dt>Listed offers</dt><dd data-retro-loan-offers></dd></div>'
        + '</dl><p class="retro-credit-note"></p><nav aria-label="Lending desk shortcuts"></nav>';
      const active = Array.isArray(board?.active) ? board.active : null;
      const sum = role => active?.filter(loan=>loan.role===role).reduce(
        (total, loan) => total + (Number.isFinite(Number(loan?.owed)) ? Number(loan.owed) : 0), 0);
      const cash = value => Number.isFinite(value) ? '$'+value.toLocaleString('en-US') : 'Unavailable';
      section.querySelector('[data-retro-loan-debt]').textContent = cash(sum('borrower'));
      section.querySelector('[data-retro-loan-receivable]').textContent = cash(sum('lender'));
      section.querySelector('[data-retro-loan-offers]').textContent = Array.isArray(board?.offers)
        ? String(board.offers.length) : 'Unavailable';
      const overdue = active?.filter(loan=>loan.role==='borrower' && loan.overdue).length;
      section.querySelector('.retro-credit-note').textContent = overdue
        ? 'Overdue player debt: '+overdue+'. Check Your Book.'
        : 'Player loans only. House markers are shown separately.';
      offerTitle.id = 'retro-loan-offers';
      bookTitle.id = 'retro-loan-book';
      const paper = tab.querySelector('[data-retro-loan-target="paper"]');
      for (const [label,target] of [['Browse offers',offerTitle],['Post an offer',amount],['View your book',bookTitle],['Paper market',paper]]) {
        if (!target) continue;
        if (target.tagName === 'H2') target.tabIndex = -1;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click',()=>{
          if (!target.isConnected) return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        section.querySelector('nav').append(button);
      }
      for (const [id,label] of [['ln-amt','Loan principal'],['ln-rate','Interest rate as a decimal'],['ln-hours','Term in hours'],['ln-to','Offer recipient'],['ln-coll','Minimum car value'],['ln-collomr','OMR collateral'],['house-amt','House marker amount']]) {
        tab.querySelector('#'+id)?.setAttribute('aria-label',label);
      }
      tab.classList.add('retro-loans');
      if ((me.wanted || me.welsher) && tab.firstElementChild) tab.firstElementChild.after(section);
      else tab.prepend(section);
    }

    function market(tab, board, listings, me) {
      const filter = tab.querySelector('#market-kind'), header = tab.querySelector('[data-retro-market-target="listings"]');
      if (!filter || !header || !me || tab.querySelector('.retro-market-exchange')) return;
      const panel = document.createElement('section');
      panel.className = 'retro-market-exchange';
      panel.setAttribute('aria-labelledby','retro-market-title');
      panel.innerHTML = '<div class="retro-market-header"><div><p class="retro-record-kicker">DISTRICT TRADE / IN-GAME CASH</p>'
        + '<h2 id="retro-market-title">Black Market Exchange</h2></div>'
        + '<dl><div><dt>Your district</dt><dd data-retro-market-district></dd></div>'
        + '<div><dt>Matching listings</dt><dd data-retro-market-shown></dd></div>'
        + '<div><dt>Local goods &amp; orders</dt><dd data-retro-market-local></dd></div></dl></div>'
        + '<p class="retro-market-note">Trade goods at the listed district. Set a quantity for the total before you buy or sell.</p>'
        + '<nav aria-label="Market shortcuts"></nav>';
      const loc = typeof me.loc === 'string' ? me.loc : '';
      panel.querySelector('[data-retro-market-district]').textContent =
        loc ? loc.replace(/(^|[-_ ])([a-z])/g,(_,sp,ch)=>(sp?' ':'')+ch.toUpperCase()) : 'Unavailable';
      const available = Array.isArray(board?.listings);
      panel.querySelector('[data-retro-market-shown]').textContent = available ? String(listings.length) : 'Unavailable';
      panel.querySelector('[data-retro-market-local]').textContent = available && loc
        ? String(listings.filter(item=>item.district===loc && (item.kind==='good' || item.kind==='order')).length) : 'Unavailable';
      for (const [label,target] of [['Browse listings',filter],['List goods',tab.querySelector('[data-retro-market-target="goods"]')],['Post a buy order',tab.querySelector('[data-retro-market-target="order"]')]]) {
        if (!target) continue;
        if(target.tagName==='H2')target.tabIndex=-1;
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.addEventListener('click',()=>{
          if(!target.isConnected)return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.classList.add('retro-market');
      filter.parentElement?.parentElement?.classList.add('retro-market-filters');
      header.nextElementSibling?.classList.add('retro-market-results');
      tab.prepend(panel);
    }

    function estate(tab, ledger) {
      const property = tab.querySelector('[data-retro-estate-target="property"]');
      if (!property || tab.querySelector('.retro-estate-register')) return;
      const panel = document.createElement('section');
      panel.className = 'retro-estate-register';
      panel.setAttribute('aria-labelledby','retro-estate-title');
      panel.innerHTML = '<div class="retro-estate-header"><p class="retro-record-kicker">ACCOUNT PROPERTY / IN-GAME OMR</p>'
        + '<h2 id="retro-estate-title">Estate Register</h2><p class="retro-estate-status"></p></div><dl>'
        + '<div><dt>Estate spend</dt><dd data-retro-estate-spent></dd></div>'
        + '<div><dt>Next tier cost</dt><dd data-retro-estate-next></dd></div>'
        + '<div><dt>Wages owed</dt><dd data-retro-estate-wages></dd></div>'
        + '</dl><nav aria-label="Estate sections"></nav>';
      const known = Number.isInteger(ledger?.tier), tier = known ? ledger.tier : null;
      const amount = value => Number.isFinite(value)
        ? Math.floor(value).toLocaleString('en-US') + ' OMR' : 'Unavailable';
      panel.querySelector('.retro-estate-status').textContent = !known ? 'Estate record unavailable'
        : tier === 0 ? 'No estate yet' : ledger.tierName || 'Tier '+tier;
      panel.querySelector('[data-retro-estate-spent]').textContent = known ? amount(ledger.spent) : 'Unavailable';
      panel.querySelector('[data-retro-estate-next]').textContent = !known ? 'Unavailable'
        : ledger.nextTier ? amount(ledger.nextTier.omr) : 'Top tier';
      if (known && ledger.nextTier?.cashAllowed && Number.isFinite(ledger.nextTier.cashCost)) {
        const cashItem = document.createElement('div');
        cashItem.innerHTML = '<dt>Cash dual-rail</dt><dd data-retro-estate-next-cash></dd>';
        cashItem.querySelector('[data-retro-estate-next-cash]').textContent = '$' + Math.floor(ledger.nextTier.cashCost).toLocaleString('en-US');
        panel.querySelector('dl')?.append(cashItem);
      }
      panel.querySelector('[data-retro-estate-wages]').textContent = known && !tier ? 'No household' : amount(ledger?.household?.owed);
      for (const [id,label] of [['property','View property'],['household','View household'],['wings','View wings'],['auction','View auction']]) {
        const target = tab.querySelector('[data-retro-estate-target="'+id+'"]');
        if (!target) continue;
        target.id='retro-estate-'+id;
        target.tabIndex=-1;
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.addEventListener('click',()=>{
          if (!target.isConnected) return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.classList.add('retro-estate');
      tab.prepend(panel);
    }

    function empire(tab, owned, grounded) {
      const fronts=tab.querySelector('[data-retro-empire-target="fronts"]');
      if(!fronts || tab.querySelector('.retro-front-office'))return;
      const panel=document.createElement('section');
      panel.className='retro-front-office';
      panel.setAttribute('aria-labelledby','retro-empire-title');
      panel.innerHTML='<p class="retro-record-kicker">OPERATING FRONTS / IN-GAME CASH</p>'
        + '<h2 id="retro-empire-title">Front Office</h2><dl>'
        + '<div><dt>Cash in tills</dt><dd data-retro-empire-pending></dd></div>'
        + '<div><dt>Upkeep owed</dt><dd data-retro-empire-upkeep></dd></div>'
        + '<div><dt>Posted hourly rate</dt><dd data-retro-empire-rate></dd></div>'
        + '</dl><p class="retro-empire-note"></p><nav aria-label="Empire sections"></nav>';
      const rows=Array.isArray(owned)?owned:null;
      const effectiveRate = front => {
        if (!Number.isFinite(front.incomePerHr)) return NaN;
        if (front.cold || front.torched) return 0;
        const pct = Number.isFinite(front.standingEfficiencyPct) ? front.standingEfficiencyPct : 100;
        return front.incomePerHr * (pct / 100);
      };
      const total=field=>rows?.reduce((sum,front)=>{
        const val = field === 'incomePerHr' ? effectiveRate(front) : (Number.isFinite(front[field]) ? front[field] : NaN);
        return sum + val;
      },0);
      for(const [label,field] of [['pending','pending'],['upkeep','upkeepOwed'],['rate','incomePerHr']]){
        const amount=total(field);
        panel.querySelector('[data-retro-empire-'+label+']').textContent=Number.isFinite(amount)
          ? '$'+Math.floor(amount).toLocaleString('en-US'):'Unavailable';
      }
      const empBridges = window.OmertaInterconnect?.buildSignalSummary?.(getState()?.me, 'empire') || [];
      const baseEmpNote = !rows?'Front records could not be read.'
        : !rows.length?'No fronts owned. Browse the catalog for level and upkeep requirements.'
        : grounded?'Collection is locked while you’re in a safehouse. Cash in tills is not pocket cash.'
        : 'Cash in tills is not pocket cash. Upkeep can reduce what you collect.';
      panel.querySelector('.retro-empire-note').textContent = empBridges.length
        ? `${baseEmpNote} Active bridges: ${empBridges.join(' · ')}.`
        : baseEmpNote;
      for(const [key,label] of [['fronts','View fronts'],['catalog','Browse catalog'],['assets','View assets']]){
        const target=tab.querySelector('[data-retro-empire-target="'+key+'"]');
        if(!target)continue;
        target.id='retro-empire-'+key;
        target.tabIndex=-1;
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.addEventListener('click',()=>{
          if(!target.isConnected)return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.querySelector(':scope > .hband')?.remove();
      tab.classList.add('retro-empire');
      tab.prepend(panel);
    }

    function port(tab, board) {
      const fleetTitle=tab.querySelector('[data-retro-port-target="fleet"]');
      if(!fleetTitle || tab.querySelector('.retro-harbor-control'))return;
      const panel=document.createElement('section');
      panel.className='retro-harbor-control';
      panel.setAttribute('aria-labelledby','retro-harbor-title');
      panel.innerHTML='<p class="retro-record-kicker">PORT DISPATCH / IN-GAME CASH</p>'
        + '<h2 id="retro-harbor-title">Harbor Control</h2><p class="retro-harbor-location"></p><dl>'
        + '<div><dt>Docked</dt><dd data-retro-port-docked></dd></div>'
        + '<div><dt>At sea</dt><dd data-retro-port-at_sea></dd></div>'
        + '<div><dt>Back to collect</dt><dd data-retro-port-arrived></dd></div>'
        + '</dl><nav aria-label="Harbor sections"></nav>';
      const fleet=Array.isArray(board?.fleet)?board.fleet:null;
      panel.querySelector('.retro-harbor-location').textContent=board?.atDocks===true?'At the docks'
        : board?.atDocks===false?'Away from the docks':'Port location unavailable';
      for(const status of ['docked','at_sea','arrived']){
        panel.querySelector('[data-retro-port-'+status+']').textContent=fleet
          ? String(fleet.filter(boat=>boat.status===status).length):'Unavailable';
      }
      for(const [key,label] of [['fleet','View fleet'],['lanes','View sea lanes'],['yard','View boatyard'],['warehouse','View warehouse']]){
        const target=tab.querySelector('[data-retro-port-target="'+key+'"]');
        if(!target)continue;
        target.id='retro-port-'+key;
        target.tabIndex=-1;
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.addEventListener('click',()=>{
          if(!target.isConnected)return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.classList.add('retro-port');
      tab.prepend(panel);
    }

    function crewDispatch(tab, board) {
      if(tab.querySelector('.retro-crew-dispatch'))return;
      const crew=board?.crew, invites=board?.invites;
      const members=Array.isArray(crew?.members)?crew.members:null;
      const panel=document.createElement('section');
      panel.className='retro-crew-dispatch';
      panel.setAttribute('aria-labelledby','retro-crew-title');
      panel.innerHTML='<p class="retro-record-kicker">CREW FREQUENCY / MEMBER BOARD</p>'
        + '<h2 id="retro-crew-title">Crew Dispatch</h2><p class="retro-crew-status"></p><dl>'
        + '<div><dt>Members</dt><dd data-retro-crew-roster></dd></div>'
        + '<div><dt>Pending invites to you</dt><dd data-retro-crew-invites></dd></div>'
        + '<div><dt>Weekly job</dt><dd data-retro-crew-job></dd></div>'
        + '</dl><nav aria-label="Crew sections"></nav>';
      const known=Boolean(board && typeof board==='object' && Object.hasOwn(board,'crew'));
      panel.querySelector('.retro-crew-status').textContent=!known?'Crew records unavailable'
        :crew?crew.leader?'Crew leader':'Crew member':'No crew yet';
      panel.querySelector('[data-retro-crew-roster]').textContent=members && Number.isInteger(board.maxMembers)
        ? members.length+' / '+board.maxMembers:known&&!crew?'Not in crew':'Unavailable';
      panel.querySelector('[data-retro-crew-invites]').textContent=Array.isArray(invites)?String(invites.length):'Unavailable';
      const job=crew?.objective;
      panel.querySelector('[data-retro-crew-job]').textContent=job?.done?'Complete'
        :Number.isFinite(job?.pct)?job.pct+'%':known?'No job shown':'Unavailable';
      const records=[['invites','View invites',tab.querySelector('[data-retro-crew-target="invites"]')],
        ['roster','View roster',tab.querySelector('[data-retro-crew-target="roster"]')],
        ['room','Open crew room',tab.querySelector('#crew-say')],
        ['start','Start a crew',tab.querySelector('#crew-name')]];
      for(const [key,label,target] of records){
        if(!target)continue;
        if(target.tagName!=='INPUT'){target.id='retro-crew-'+key;target.tabIndex=-1;}
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.addEventListener('click',()=>{
          if(!target.isConnected)return;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.querySelector('#crew-say')?.setAttribute('aria-label','Message to the crew');
      tab.querySelector('#crew-name')?.setAttribute('aria-label','Crew name');
      tab.classList.add('retro-crew');
      tab.prepend(panel);
    }

    function capital(tab, me) {
      const overview=tab.querySelector('#capital-overview'), nav=overview?.querySelector('.capital-nav');
      if(!nav || !me || overview.querySelector('.retro-capital-account'))return;
      const panel=document.createElement('section');
      panel.className='retro-capital-account';
      panel.setAttribute('aria-labelledby','retro-capital-account-title');
      panel.innerHTML='<h3 id="retro-capital-account-title">Game OMR and wallet status</h3><dl>'
        + '<div><dt>In-game OMR</dt><dd data-retro-capital-omr></dd></div>'
        + '<div><dt>Wallet</dt><dd data-retro-capital-wallet></dd></div>'
        + '<div><dt>Character NFT</dt><dd data-retro-capital-character></dd></div>'
        + '</dl><p>A game balance is not a wallet balance. Wallet linking or minting alone does not open extraction.</p>';
      const omr=Number(me.omr);
      panel.querySelector('[data-retro-capital-omr]').textContent=me.omr!=null && Number.isFinite(omr)
        ? Math.floor(omr).toLocaleString('en-US')+' OMR':'Unavailable';
      panel.querySelector('[data-retro-capital-wallet]').textContent=me.wallet?'Linked':'Not linked';
      panel.querySelector('[data-retro-capital-character]').textContent=me.minted?'Mint recorded':'Not minted';
      const labels=[['a[href="#capital-wallet"]','Character status'],['[data-capital-tab="deeds"]','Deed status'],
        ['a[href="#capital-chain"]','Extraction status'],['a[href="#capital-eth-staking"]','ETH staking status']];
      for(const [selector,label] of labels){
        const link=nav.querySelector(selector);
        if(link)link.textContent=label;
      }
      overview.classList.add('retro-capital');
      nav.before(panel);
    }

    function scores(tab, heists, convoys, me) {
      const solo=tab.querySelector('[data-retro-scores-target="solo"]');
      if(!solo || tab.querySelector('.retro-score-ops'))return;
      const panel=document.createElement('section');
      panel.className='retro-harbor-control retro-score-ops';
      panel.setAttribute('aria-labelledby','retro-scores-title');
      const hasFp = Boolean(tab.querySelector('[data-retro-scores-target="flashpoint"]'));
      panel.innerHTML='<p class="retro-record-kicker">ACTIVE JOBS / CITY OPERATIONS</p>'
        + '<h2 id="retro-scores-title">Score Operations</h2><dl>'
        + (hasFp ? '<div><dt>Flashpoint</dt><dd data-score-flashpoint></dd></div>' : '')
        + '<div><dt>Solo score</dt><dd data-score-solo></dd></div>'
        + '<div><dt>Crew heist</dt><dd data-score-crew></dd></div>'
        + '<div><dt>Your convoy</dt><dd data-score-convoy></dd></div>'
        + '</dl><nav aria-label="Score sections"></nav>';
      if (hasFp) {
        const fpChip = tab.querySelector('#scores-flashpoint-coop .chip');
        panel.querySelector('[data-score-flashpoint]').textContent = (fpChip?.textContent || 'Active 2h co-op').trim();
      }
      const job=heists?.mine, cargo=convoys?.mine;
      const scoreCd = Math.max(Number(me?.heistSeconds) || 0, Number(me?.crewHeistSeconds) || 0);
      panel.querySelector('[data-score-solo]').textContent=Number.isFinite(me?.heistSeconds)
        ?scoreCd>0?'On cooldown':'No cooldown':'Unavailable';
      panel.querySelector('[data-score-crew]').textContent=job
        ?job.expired?'Plan expired':job.crewReady?'Crew ready':job.crewNeeded>0
          ?job.crewNeeded+' crew seat'+(job.crewNeeded===1?'':'s')+' open':'Crew not ready'
        :(heists && typeof heists==='object' && Object.hasOwn(heists,'mine'))?'No crew heist':'Unavailable';
      const statuses={loading:'Loading cargo',in_transit:'On the road',transit:'On the road',arrived:'Ready to collect'};
      panel.querySelector('[data-score-convoy]').textContent=cargo
        ?statuses[cargo.status]||'Check shipment':(convoys && typeof convoys==='object' && Object.hasOwn(convoys,'mine'))?'No active shipment':'Unavailable';
      for(const [key,label] of [['flashpoint','View flashpoint'],['solo','View solo score'],['heists','View crew heists'],['convoys','View convoys']]){
        const target=tab.querySelector('[data-retro-scores-target="'+key+'"]');
        if(!target)continue;
        target.id='retro-scores-'+key;target.tabIndex=-1;
        const button=document.createElement('button');button.type='button';button.textContent=label;
        button.addEventListener('click',()=>{
          if(!target.isConnected)return;
          target.focus({preventScroll:true});target.scrollIntoView({block:'start'});
        });
        panel.querySelector('nav').append(button);
      }
      tab.classList.add('retro-scores');
      tab.prepend(panel);
    }

    function dossier(tab, kind, title, kicker, body, shortcuts) {
      if (typeof tab.querySelectorAll === 'function') {
        for (const existing of tab.querySelectorAll('.retro-' + kind)) existing.remove();
      }
      const panel=document.createElement('section');
      panel.className='retro-harbor-control retro-dossier retro-'+kind;
      panel.setAttribute('aria-labelledby','retro-'+kind+'-title');
      const label=document.createElement('p'),heading=document.createElement('h2'),nav=document.createElement('nav');
      label.className='retro-record-kicker';label.textContent=kicker;
      heading.id='retro-'+kind+'-title';heading.textContent=title;
      nav.setAttribute('aria-label',title+' sections');
      for(const [key,name] of shortcuts){
        const target=tab.querySelector('[data-retro-dossier-target="'+key+'"]');
        if(!target)continue;
        target.id='retro-'+key;target.tabIndex=-1;
        const button=document.createElement('button');button.type='button';button.textContent=name;
        button.addEventListener('click',()=>{
          const liveTarget=target.isConnected?target:tab.querySelector('[data-retro-dossier-target="'+key+'"]');
          if(!liveTarget)return;
          rememberFocus(tab,liveTarget);
          liveTarget.focus({preventScroll:true});liveTarget.scrollIntoView({block:'start'});
        });
        nav.append(button);
      }
      panel.append(label,heading,body);
      if(nav.childElementCount)panel.append(nav);
      tab.prepend(panel);
      decorateRacks(tab, getState()?.me);
      restoreFocus(tab);
    }
    function law(tab, record) {
      const body=document.createElement('div');
      body.innerHTML='<dl><div><dt>Case stage</dt><dd data-retro-law-stage></dd></div>'
        +'<div><dt>Counsel</dt><dd data-retro-law-counsel></dd></div></dl>'
        +'<div class="retro-dossier-meter"><label for="retro-law-exposure">Case exposure</label>'
        +'<meter id="retro-law-exposure" min="0"></meter><span></span></div>';
      const numOr=(v,fb)=>(v!=null&&v!==''&&Number.isFinite(Number(v)))?Number(v):fb;
      const thresholds=record?.thresholds||{};
      const meter=body.querySelector('meter'),limit=numOr(thresholds.indict,100),exposure=numOr(record?.exposure,0);
      body.querySelector('[data-retro-law-stage]').textContent=record?.stage??'Unknown';
      body.querySelector('[data-retro-law-counsel]').textContent=record?.retainer?.active?'On retainer':'Not on retainer';
      meter.max=Math.max(1,limit,exposure);
      meter.low=numOr(thresholds.watched,0);
      meter.high=numOr(thresholds.investigation,limit);
      meter.optimum=0;meter.value=exposure;
      meter.setAttribute('aria-valuetext',exposure+' exposure; indictment threshold '+limit);
      body.querySelector('.retro-dossier-meter span').textContent=exposure+' exposure · indictment at '+limit;
      dossier(tab,'case-docket','Case Docket','BUREAU RECORD / CITY LAW',body,[['law-counsel','View counsel'],['law-case','View filed case']]);
    }
    function pen(tab, record, focused) {
      if (focused) lastFocus = { tab: '', id: '', at: 0 };
      const body=document.createElement('div');
      body.innerHTML='<dl><div><dt>Custody</dt><dd data-retro-pen-custody></dd></div>'
        +'<div><dt>Sentence remaining</dt><dd data-retro-pen-sentence></dd></div></dl>';
      const inside=record?.inside;
      body.querySelector('[data-retro-pen-custody]').textContent=inside===true?'In custody':inside===false?'Outside custody':'Custody unknown';
      const duration=body.querySelector('[data-retro-pen-sentence]');
      const seconds=record?.sentenceSeconds;
      if(inside && Number.isFinite(seconds)){
        const time=document.createElement('time');
        time.dateTime='PT'+seconds+'S';time.dataset.sentenceSeconds=String(seconds);
        time.className='cdt';time.dataset.until=String(Date.now()+seconds*1000);
        time.textContent=Math.ceil(seconds/60)+' min';
        duration.append(time);
      }else duration.textContent=inside===false?'None':'Unavailable';
      dossier(tab,'pen-intake','Pen Intake','CUSTODY RECORD / THE YARD',body,
        [['pen-exits','View release options'],['pen-work','View yard work'],['pen-supply','View commissary']]);
      if (focused && document.activeElement === document.body) {
        const target = document.getElementById('retro-'+focused);
        if (target && tab.contains(target)) target.focus({preventScroll:true});
      }
    }

    function switchboard(tab, key, title, kicker, rows, targets) {
      const body=document.createElement('dl');
      for(const [name,value] of rows){
        const tile=document.createElement('div'),term=document.createElement('dt'),detail=document.createElement('dd');
        term.textContent=name;detail.textContent=value;tile.append(term,detail);body.append(tile);
      }
      for(const [name, selector] of targets) {
        const control=tab.querySelector(selector);
        const target=control?.closest('.card') || (control?.parentElement===tab ? null : control?.parentElement);
        if(target) target.dataset.retroDossierTarget=name;
      }
      dossier(tab,key,title,kicker,body,targets.map(([name,,label])=>[name,label]));
    }
    function discover(tab, account, looking, crews, restore) {
      if (restore) lastFocus = { tab: '', id: '', at: 0 };
      switchboard(tab,'player-switchboard','Player Switchboard','DISCOVERY / PEOPLE AND CREWS',[
        ['Your crew signal',account.lfg ? 'Looking for a crew' : 'Off'],
        ['Players looking',String(looking.length)],
        ['Crews recruiting',account.inCrew ? 'Already in a crew' : String(crews.length)]
      ],[['discover-signal','#lfg-toggle','Crew signal'],['discover-filter','#disc-district','District filter'],['discover-mentor','#seek-toggle, #mentor-claim, [data-maccept]','Mentor offers']]);
      const filter=tab.querySelector('#disc-district');
      if(filter) filter.setAttribute('aria-label','Filter players by district');
      if(restore && document.activeElement === document.body) tab.querySelector('#'+restore)?.focus({preventScroll:true});
    }
    function wire(tab, feed, secrets) {
      const known=Number.isInteger(feed.bugsOnYou),bugs=feed.bugsOnYou;
      switchboard(tab,'wire-room','Wire Room','INTELLIGENCE / STREET WIRE',[
        ['Your taps',(feed.taps || []).length+' / '+(feed.tapMax ?? '?')],
        ['Taps on you',known ? (bugs ? String(bugs) : 'Lines clear') : 'Unknown'],
        ['Pressure notices',Array.isArray(secrets.onMe) ? String(secrets.onMe.length) : 'Unavailable']
      ],[['wire-sources','#wire-target','Run a wire'],['wire-defense','#wire-trace','Sweep and trace'],['wire-premium','[data-do="POST /v1/wire/subscribe"]','Premium passes']]);
      const urgent=tab.querySelector('[data-secpay]')?.closest('.grid');
      if(urgent?.parentElement===tab) urgent.after(tab.querySelector('.retro-wire-room'));
    }

    function venueRoster(tab, kind, board, roster, fit, level) {
      const boxing=kind==='boxing', limit=board.stableMax, entry=board.minLevel;
      const title=boxing?'Fight Office':'Stable Office';
      const intake=boxing?'#bx-sign':'#st-buy', table=boxing?'[data-fid][data-train]':'[data-rid][data-train]';
      switchboard(tab,boxing?'fight-office':'stable-office',title,boxing?'VENUES / FIGHT CIRCUIT':'VENUES / ANIMAL CIRCUIT',[
        [boxing?'Fighters signed':'Racers owned',roster.length+' / '+(limit ?? '?')],
        ['Not injured',String(fit.length)],
        ['Signing gate',Number.isFinite(entry)?(level>=entry?'Level '+entry+' met':'Requires level '+entry):'Unavailable']
      ],[[kind+'-intake',intake,boxing?'Sign a contender':'Buy a racer'],[kind+'-training',table,'View training'],[kind+'-standings',boxing?'#bx-lb':'#st-lb','Find standings']]);
      tab.querySelector(boxing?'#bx-name':'#st-name')?.setAttribute('aria-label',boxing?'Fighter name':'Racer name');
      tab.querySelector('#st-kind')?.setAttribute('aria-label','Racer type and price');
    }

    function speakeasy(tab, feed, account, district) {
      const local=feed.clubs?.find(club=>club.district===account.loc), owned=account.speakeasy;
      const vacant=feed.open?.includes(account.loc), min=feed.minLevel;
      const eligible=Number.isFinite(min) && account.level>=min;
      const intake=tab.querySelector('#sp-open');
      const reason=!eligible&&Number.isFinite(min)?'Requires level '+min:account.made===false?'Made status required':null;
      const cash=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
      switchboard(tab,'nightlife-office','Nightlife Office','VENUES / THE SPEAKEASY',[
        ['Your district',district || 'Unknown'],
        ['Local room',local?(local.shut?'Shuttered':(local.name || local.tierName || 'Open')):(vacant?'No club yet':'Unavailable')],
        [owned?'Uncollected bar take':'Open a club',owned?(Number.isFinite(owned.pending)?cash.format(owned.pending)+' game cash':'Unavailable')
          :(vacant?(reason || (Number.isFinite(feed.openCost)?cash.format(feed.openCost)+' game cash':'Unavailable')):'District occupied')]
      ],[['club-work','[data-do="POST /v1/speakeasy/collect"], #sp-open',owned?'View your house':'View opening terms'],['club-reputation','#sp-nl','Find nightlife board']]);
      if(intake && reason){
        intake.disabled=true;
        const note=document.createElement('p');
        note.className='retro-club-note';note.id='retro-club-requirement';
        note.textContent=reason+'.';intake.setAttribute('aria-describedby',note.id);intake.after(note);
      }
    }

    function races(tab, board) {
      const content=document.createElement('dl');
      const fill=(title,value)=>{const tile=document.createElement('div'),name=document.createElement('dt'),label=document.createElement('dd');
        name.textContent=title;label.textContent=value;tile.append(name,label);content.append(tile);};
      fill('Garage',Array.isArray(board.cars)?String(board.cars.length):'Unavailable');
      fill('Circuit',Number.isFinite(board.cooldownSeconds)?(board.cooldownSeconds>0?'Cooling down':'No cooldown'):'Unavailable');
      fill('Driver record',Number.isFinite(board.legend?.wins)?String(board.legend.wins)+' wins':'Unavailable');
      dossier(tab,'race-pit','Pit Console','VENUES / STREET RACES',content,[['race-garage','View garage'],['race-circuit','View circuit'],['race-prix','View Grand Prix']]);
      tab.querySelector('#rc-car')?.setAttribute('aria-label','Choose a circuit car');
    }
    function den(tab, board) {
      const bounds=board.dice, values=document.createElement('div');
      const rules=document.createElement('p');rules.className='retro-den-rules';rules.textContent='Game cash only. These shortcuts open the game rules and controls; they do not place a bet.';
      const price=document.createElement('p');price.className='retro-den-range';
      const fmt=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
      price.textContent=Number.isFinite(bounds?.minBet)&&Number.isFinite(bounds?.maxBet)
        ? 'Street Craps · '+fmt.format(bounds.minBet)+' to '+fmt.format(bounds.maxBet)+' · Neon only'
        : 'Street Craps limits unavailable';
      values.append(rules,price);
      dossier(tab,'den-board','The Den','VENUES / GAME TABLES',values,[['den-craps','Street Craps'],['den-numbers','The Numbers'],['den-blackjack','Blackjack']]);
      for(const [selector,name] of [['#dice-amt','Street Craps stake'],['#num-pick','Numbers pick'],['#num-amt','Numbers stake'],['#bj-amt','Blackjack stake']])
        tab.querySelector(selector)?.setAttribute('aria-label',name);
    }

    function kitchen(tab, player, lab) {
      const body=document.createElement('dl');
      const money=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
      for(const [label,value] of [
        ['Lab',player.lab ? (lab?.name || 'Tier unavailable'):'No lab'],
        ['Batch',player.batch ? (player.batch.readySeconds>0?'In progress':'Ready to collect'):'None running'],
        ['Crew wages due',Number.isFinite(player.crewWageOwed)?money.format(player.crewWageOwed)+' game cash':'Unavailable']
      ]){
        const tile=document.createElement('div'),name=document.createElement('dt'),detail=document.createElement('dd');
        name.textContent=label;detail.textContent=value;tile.append(name,detail);body.append(tile);
      }
      const heat=document.createElement('p');heat.className='retro-kitchen-heat';
      heat.textContent=Number.isFinite(player.heat)?'Street heat: '+player.heat+' / 100':'Street heat unavailable';
      const content=document.createElement('div');content.append(body,heat);
      const wage=tab.querySelector('[data-do="POST /v1/kitchen/crew/wages"]')?.closest('details');
      const crest=wage?.querySelector('summary');if(crest)crest.dataset.retroDossierTarget='kitchen-wages';
      dossier(tab,'kitchen-control','Kitchen Control','ENTERPRISE / WORKSPACE',content,[['kitchen-lab','View lab'],['kitchen-batch','View batch'],['kitchen-wages','View wages']]);
      const form=tab.querySelector('#cook-qty');
      if(form)form.setAttribute('aria-label','Batch size; leave blank for maximum');
    }

    function life(tab, player, skills, mastery) {
      const content=document.createElement('dl');
      for(const [label,value] of [
        ['Available skill points',Number.isFinite(skills.points?.available)?String(skills.points.available):'Unavailable'],
        ['Bloodline schooling',Number.isFinite(mastery.legend?.total)?mastery.legend.total.toLocaleString('en-US')+' XP':'Unavailable'],
        ['Street standing',player.honor?.tier || 'Unavailable']
      ]){
        const tile=document.createElement('div'),name=document.createElement('dt'),detail=document.createElement('dd');
        name.textContent=label;detail.textContent=value;tile.append(name,detail);content.append(tile);
      }
      dossier(tab,'progress-console','Progress Console','CHARACTER / SKILLS AND LEGACY',content,[['life-skills','View skill tree'],['life-trades','View trades'],['life-bloodline','View bloodline']]);
      const learning=new Map((skills.tree || []).map(skill=>[skill.id,skill.name]));
      for(const button of tab.querySelectorAll('[data-learn], [data-respec1]')){
        const name=learning.get(button.dataset.learn || button.dataset.respec1);
        if(name)button.setAttribute('aria-label',button.dataset.learn?'Learn '+name:'Unlearn '+name+' ('+button.textContent.trim()+')');
      }
    }

    function pvp(tab, player, contracts, hunt) {
      const content=document.createElement('div'), body=document.createElement('dl');
      const money=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
      const sheltered=player.safeSeconds>0;
      for(const [label,value] of [
        ['Safehouse',sheltered?'In shelter':Number.isFinite(player.safehouseCost)?money.format(player.safehouseCost)+' game cash':'Unavailable'],
        ['Contracts on you',String(contracts)],
        ['Your search',hunt?'Active':'None']
      ]){
        const tile=document.createElement('div'),name=document.createElement('dt'),detail=document.createElement('dd');
        name.textContent=label;detail.textContent=value;tile.append(name,detail);body.append(tile);
      }
      const note=document.createElement('p');note.className='retro-shelter-note';
      note.textContent=sheltered?'Income keeps accruing. Collection waits until you leave shelter.':'Review what shelter blocks before you spend.';
      content.append(body,note);
      dossier(tab,'protection-board','Protection Board','STREETS / DEFENSE',content,[['pvp-defense','View defenses'],['pvp-hunt','View your search']]);
      const urgent=tab.querySelector('.card.threat');
      if(contracts&&urgent?.parentElement===tab)urgent.after(tab.querySelector('.retro-protection-board'));
    }

    function city(tab, board, shipment, raids) {
      const body=document.createElement('dl');
      const forecast=Array.isArray(board.forecast)?board.forecast.length:null;
      for(const [label,value] of [
        ['Forecast',forecast==null?'Unavailable':forecast+' bulletins'],
        ['Shipment shared stock',shipment?.material && Number.isFinite(shipment.cityLeft)?shipment.cityLeft+' crates left':shipment && !shipment.material?'No shipment listed':'Unavailable'],
        ['Crew raids',Array.isArray(raids?.raids)?raids.raids.length+' on board':'Unavailable']
      ]){
        const tile=document.createElement('div'),name=document.createElement('dt'),detail=document.createElement('dd');
        name.textContent=label;detail.textContent=value;tile.append(name,detail);body.append(tile);
      }
      dossier(tab,'city-wire','City Wire','CITY / PRICE AND CIVIC BULLETINS',body,[['city-prices','View district prices'],['city-forecast','View forecast'],['city-raids','View crew raids']]);
    }

    function store(tab, data, inGame) {
      const body=document.createElement('dl');
      for(const [label,value] of [['Game OMR',Number.isFinite(inGame)?new Intl.NumberFormat('en-US',{maximumFractionDigits:6}).format(inGame):'Unavailable'],
        ['ETH checkout','Inactive'],['Recorded mint credits',Number.isFinite(data.owned?.mintCredits)?String(data.owned.mintCredits):'Unavailable']]){
        const tile=document.createElement('div'),name=document.createElement('dt'),detail=document.createElement('dd');
        name.textContent=label;detail.textContent=value;tile.append(name,detail);body.append(tile);
      }
      dossier(tab,'store-counter','Store Counter','ENTERPRISE / ENTITLEMENTS',body,[['store-owned','View entitlements'],['store-shelf','View shelf']]);
    }
    function toolShelf(tab,group,route,body,button) {
      const header=tab.firstElementChild;
      if(!header)return;
      const title=document.createElement('h2');title.textContent='Tools Console';title.className='retro-tools-heading';
      header.prepend(title);header.classList.add('retro-tools-mast');
      const note=document.createElement('p');note.textContent='Reads inspect game data. Commands can change the signed-in account. Use the regular game screens when possible.';
      header.append(note);
      group.setAttribute('aria-label','Tool category');route.setAttribute('aria-label','Game API route');
      body.setAttribute('aria-label','Command request body');button.classList.add('retro-tools-submit');
    }

    function syncCountdowns(rootNode) {
      if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return;
      const now = Date.now();
      for (const node of rootNode.querySelectorAll('.cdt[data-until]')) {
        if (node.textContent && node.textContent.trim()) continue;
        const rawUntil = node.dataset.until;
        if (!rawUntil || !String(rawUntil).trim()) continue;
        const until = Number(rawUntil);
        if (!Number.isFinite(until)) continue;
        const left = Math.max(0, Math.floor((until - now) / 1000));
        if (left <= 0) {
          node.textContent = node.dataset.ready || 'READY';
          node.classList?.add?.('cd-ready');
        } else {
          const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
          node.textContent = h > 0 ? h + 'h ' + m + 'm' : m > 0 ? m + ':' + String(s).padStart(2, '0') : s + 's';
        }
      }
    }

    function loadPins(tabs) {
      let raw = null;
      try { raw = JSON.parse(safeGet(STORAGE_PINS) || 'null'); } catch { raw = null; }
      const list = Array.isArray(raw) ? raw.filter(id => tabs && tabs[id]) : [];
      const unique = [];
      for (const id of [...list, ...DEFAULT_PINS, ...Object.keys(tabs || {})]) {
        if (tabs && tabs[id] && !unique.includes(id)) unique.push(id);
        if (unique.length >= 4) break;
      }
      return unique;
    }

    function togglePin(tabId, tabs) {
      if (!tabs || !tabs[tabId]) return;
      const pins = loadPins(tabs);
      const idx = pins.indexOf(tabId);
      let next;
      if (idx >= 0) {
        next = pins.filter(id => id !== tabId);
        for (const fallback of [...DEFAULT_PINS, ...Object.keys(tabs)]) {
          if (fallback !== tabId && tabs[fallback] && !next.includes(fallback)) next.push(fallback);
          if (next.length >= 4) break;
        }
      } else {
        next = [tabId, ...pins.slice(0, 3)];
      }
      safeSet(STORAGE_PINS, JSON.stringify(next));
      retroSfx('click');
      render();
    }

    function loadShades() {
      try {
        const parsed = JSON.parse(safeGet(STORAGE_SHADE) || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch { return {}; }
    }

    function setShade(key, shaded) {
      const map = loadShades();
      if (shaded) map[key] = 1;
      else delete map[key];
      safeSet(STORAGE_SHADE, JSON.stringify(map));
    }

    const activeDeltas = new Map();
    let deltaSeq = 0;
    let syncingVitals = false, vitalsObserved = false;
    function recordDelta(key, text, positive) {
      activeDeltas.set(key, { id: String(++deltaSeq), text, positive, until: Date.now() + 2400 });
    }
    function mountActiveDeltas(vitals) {
      if (!vitals || typeof document.createElement !== 'function') return;
      const now = Date.now();
      for (const [key, item] of activeDeltas) {
        if (item.until <= now) { activeDeltas.delete(key); continue; }
        const selector = key === 'cash' ? '.v-cash' : '[data-stathelp="' + key + '"]';
        const anchor = vitals.querySelector(selector);
        if (!anchor) continue;
        const existing = anchor.querySelector('.retro-delta');
        if (existing) {
          if (existing.dataset?.deltaId === item.id) continue;
          existing.remove();
        }
        const badge = document.createElement('span');
        badge.className = 'retro-delta ' + (item.positive ? 'is-pos' : 'is-neg');
        badge.setAttribute('aria-hidden', 'true');
        if (badge.dataset) badge.dataset.deltaId = item.id;
        badge.textContent = item.text;
        anchor.append(badge);
        if (typeof setTimeout === 'function') {
          setTimeout(() => { if (badge.isConnected) badge.remove(); }, Math.max(100, item.until - Date.now()));
        }
      }
    }

    function syncVitals(me) {
      const vitals = document.getElementById('vitals');
      if (!vitals || typeof vitals.querySelector !== 'function' || !me?.id || syncingVitals) return;
      if (!vitalsObserved && typeof MutationObserver === 'function') {
        vitalsObserved = true;
        new MutationObserver(() => {
          if (syncingVitals) return;
          const latest = getState()?.me;
          if (latest) syncVitals(latest);
        }).observe(vitals, { childList: true });
      }
      syncingVitals = true;
      try {
        const specs = [
          ['health', Number(me.health), 100, false],
          ['energy', Number(me.energy), Math.max(1, Number(me.maxEnergy) || 100), false],
          ['nerve', Number(me.nerve), Math.max(1, Number(me.maxNerve) || 20), false],
          ['heat', Number(me.heat), 100, true],
        ];
        for (const [key, val, max, invert] of specs) {
          const host = vitals.querySelector('[data-stathelp="' + key + '"]');
          if (!host || !Number.isFinite(val)) continue;
          const ratio = Math.max(0, Math.min(1, val / Math.max(1, max)));
          const lit = Math.round(ratio * 10);
          let bar = host.querySelector('.retro-led-bar');
          if (!bar) {
            bar = document.createElement('span');
            bar.className = 'retro-led-bar';
            bar.setAttribute('aria-hidden', 'true');
            for (let i = 0; i < 10; i++) {
              const seg = document.createElement('i');
              bar.append(seg);
            }
            host.append(bar);
          }
          const tone = invert
            ? (ratio >= 0.7 ? 'hot' : ratio >= 0.35 ? 'warn' : 'ok')
            : (ratio <= 0.2 ? 'hot' : ratio <= 0.45 ? 'warn' : 'ok');
          bar.dataset.tone = tone;
          const segs = bar.children;
          for (let i = 0; i < segs.length; i++) {
            segs[i].className = i < lit ? 'on' : '';
          }
        }
        const numOrNull = value => (value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
        const curCash = numOrNull(me.cash);
        const curHealth = numOrNull(me.health);
        const curEnergy = numOrNull(me.energy);
        const curNerve = numOrNull(me.nerve);
        const curHeat = numOrNull(me.heat);
        if (prevVitals && prevVitals.id === me.id) {
          const cashDiff = curCash !== null && prevVitals.cash !== null ? Math.round(curCash - prevVitals.cash) : 0;
          const hpDiff = curHealth !== null && prevVitals.health !== null ? Math.round(curHealth - prevVitals.health) : 0;
          const enrDiff = curEnergy !== null && prevVitals.energy !== null ? Math.round(curEnergy - prevVitals.energy) : 0;
          const nrvDiff = curNerve !== null && prevVitals.nerve !== null ? Math.round(curNerve - prevVitals.nerve) : 0;
          const heatDiff = curHeat !== null && prevVitals.heat !== null ? Math.round(curHeat - prevVitals.heat) : 0;
          if (cashDiff !== 0) {
            const fmtCash = (cashDiff > 0 ? '+$' : '-$') + Math.abs(cashDiff).toLocaleString('en-US');
            recordDelta('cash', fmtCash, cashDiff > 0);
            if (cashDiff > 0) retroSfx('chime');
          }
          if (hpDiff !== 0) recordDelta('health', (hpDiff > 0 ? '+' : '') + hpDiff + 'hp', hpDiff > 0);
          if (enrDiff !== 0) recordDelta('energy', (enrDiff > 0 ? '+' : '') + enrDiff + 'nrg', enrDiff > 0);
          if (nrvDiff !== 0) recordDelta('nerve', (nrvDiff > 0 ? '+' : '') + nrvDiff + 'nrv', nrvDiff > 0);
          if (heatDiff !== 0) recordDelta('heat', (heatDiff > 0 ? '+' : '') + heatDiff + 'h', heatDiff < 0);
        } else {
          activeDeltas.clear();
        }
        mountActiveDeltas(vitals);
        prevVitals = {
          id: me.id,
          cash: curCash,
          health: curHealth,
          energy: curEnergy,
          nerve: curNerve,
          heat: curHeat,
        };
      } finally {
        syncingVitals = false;
      }
    }

    function collectReadinessSignals(me, tabs) {
      const items = [];
      const seen = new Set();
      if (Number(me?.jailSeconds) > 0 && tabs?.pen) {
        const s = Math.ceil(Number(me.jailSeconds));
        const m = Math.floor(s / 60), r = s % 60;
        items.push({ tab: 'pen', label: 'Pen', state: 'blocked', value: m > 0 ? m + ':' + String(r).padStart(2, '0') : r + 's' });
        seen.add('pen');
      }
      if (Number(me?.hospSeconds) > 0 && tabs?.life) {
        const s = Math.ceil(Number(me.hospSeconds));
        const m = Math.floor(s / 60), r = s % 60;
        items.push({ tab: 'life', label: 'Hospital', state: 'blocked', value: m > 0 ? m + ':' + String(r).padStart(2, '0') : r + 's' });
        seen.add('life');
      }
      if (Number(me?.heat) >= 70 && tabs?.law && !seen.has('law')) {
        items.push({ tab: 'law', label: 'Heat', state: 'waiting', value: String(me.heat) + '%' });
        seen.add('law');
      }
      const strip = document.getElementById('action-readiness');
      if (strip && typeof strip.querySelectorAll === 'function') {
        for (const btn of strip.querySelectorAll('[data-readiness-tab]')) {
          const tab = btn.dataset.readinessTab;
          if (!tab || seen.has(tab) || !tabs?.[tab]) continue;
          const state = btn.dataset.state || 'ready';
          const stateText = btn.querySelector('.readiness-state')?.textContent?.trim() || '';
          const rawLabel = (btn.querySelector('.readiness-label')?.textContent || btn.getAttribute('aria-label') || tabs[tab] || tab).trim();
          const cleanLabel = rawLabel.split(/[·:–-]/)[0].trim().replace(/^The\s+/i, '').replace(/^Big\s+/i, '').replace(/^Start\s+Here$/i, 'Start');
          const shortLabel = cleanLabel.slice(0, 10) || tabs[tab];
          if (stateText) {
            items.push({ tab, label: shortLabel, state, value: stateText.slice(0, 10) });
            seen.add(tab);
          }
          if (items.length >= 3) break;
        }
      }
      return items.slice(0, 3);
    }

    function buildCommandDockContents(container, me, tabs, currentTab, compact) {
      const pins = loadPins(tabs);
      const pinSig = pins.join(',') + '|' + (currentTab && tabs[currentTab] ? currentTab : '') + '|' + (compact ? '1' : '0');
      const existingPinGroup = typeof container.querySelector === 'function' ? container.querySelector(':scope > .retro-quick-pins') : null;
      const pinMatches = existingPinGroup && existingPinGroup.dataset?.pinSig === pinSig;
      if (!pinMatches) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        let restorePinKind = '', restorePinTab = '';
        if (existingPinGroup && activeEl && typeof existingPinGroup.contains === 'function' && existingPinGroup.contains(activeEl)) {
          const pinControl = activeEl.dataset?.retroPinCurrent || activeEl.dataset?.retroPinTab
            ? activeEl
            : activeEl.closest?.('[data-retro-pin-current], [data-retro-pin-tab]');
          if (pinControl?.dataset?.retroPinCurrent) {
            restorePinKind = 'current';
          } else if (pinControl?.dataset?.retroPinTab) {
            restorePinKind = 'tab';
            restorePinTab = pinControl.dataset.retroPinTab;
          }
        }
        const pinGroup = document.createElement('div');
        pinGroup.className = 'retro-quick-pins';
        pinGroup.dataset.pinSig = pinSig;
        pinGroup.setAttribute('role', 'group');
        pinGroup.setAttribute('aria-label', 'Pinned quick deck');
        pins.forEach((tabId, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'retro-pin-btn';
          btn.dataset.retroPinSlot = String(idx + 1);
          btn.dataset.retroPinTab = tabId;
          btn.setAttribute('aria-pressed', String(tabId === currentTab));
          if (tabId === currentTab) btn.classList.add('is-active');
          if (!compact) {
            const kbd = document.createElement('kbd');
            kbd.className = 'retro-kbd';
            kbd.textContent = String(idx + 1);
            btn.append(kbd);
          }
          const lbl = document.createElement('span');
          const rawLabel = tabs[tabId] || (tabId ? tabId.charAt(0).toUpperCase() + tabId.slice(1) : '');
          lbl.textContent = rawLabel;
          btn.append(lbl);
          btn.addEventListener('click', () => openScreen(tabId));
          pinGroup.append(btn);
        });
        if (currentTab && tabs[currentTab]) {
          const isPinned = pins.includes(currentTab);
          const star = document.createElement('button');
          star.type = 'button';
          star.className = 'retro-pin-toggle';
          star.dataset.retroPinCurrent = currentTab;
          star.setAttribute('aria-pressed', String(isPinned));
          star.title = isPinned ? 'Unpin current screen from Quick Deck' : 'Pin current screen to Quick Deck (slot 1)';
          star.setAttribute('aria-label', star.title);
          star.textContent = isPinned ? '★' : '☆';
          star.addEventListener('click', () => togglePin(currentTab, tabs));
          pinGroup.append(star);
        }
        if (existingPinGroup && typeof existingPinGroup.replaceWith === 'function') existingPinGroup.replaceWith(pinGroup);
        else { container.textContent = ''; container.append(pinGroup); }
        if (restorePinKind && typeof pinGroup.querySelector === 'function') {
          const replacement = restorePinKind === 'current'
            ? pinGroup.querySelector('[data-retro-pin-current]')
            : ([...(pinGroup.querySelectorAll?.('[data-retro-pin-tab]') || [])].find((b) => b.dataset?.retroPinTab === restorePinTab)
              || pinGroup.querySelector('[data-retro-pin-current]')
              || pinGroup.querySelector('.retro-pin-btn'));
          replacement?.focus?.({ preventScroll: true });
        }
      } else {
        for (const btn of existingPinGroup.querySelectorAll?.('[data-retro-pin-tab]') || []) {
          const active = btn.dataset.retroPinTab === currentTab;
          btn.setAttribute('aria-pressed', String(active));
          btn.classList?.toggle?.('is-active', active);
        }
      }

      const ready = collectReadinessSignals(me, tabs).slice(0, compact ? 4 : 2);
      const readyTabsSig = ready.map((item) => item.tab).join(',');
      const existingLcd = typeof container.querySelector === 'function' ? container.querySelector(':scope > .retro-ready-lcd') : null;
      if (ready.length) {
        if (existingLcd && existingLcd.dataset?.readyTabsSig === readyTabsSig) {
          const pills = existingLcd.querySelectorAll?.('[data-retro-ready-tab]') || [];
          ready.forEach((item, idx) => {
            const pill = pills[idx];
            if (!pill) return;
            if (pill.dataset.state !== item.state) pill.dataset.state = item.state;
            const nameEl = pill.querySelector?.('.retro-ready-name');
            if (nameEl && nameEl.textContent !== item.label) nameEl.textContent = item.label;
            const valEl = pill.querySelector?.('.retro-ready-val');
            if (valEl && valEl.textContent !== item.value) valEl.textContent = item.value;
          });
        } else {
          const lcd = document.createElement('div');
          lcd.className = 'retro-ready-lcd';
          lcd.dataset.readyTabsSig = readyTabsSig;
          lcd.setAttribute('role', 'group');
          lcd.setAttribute('aria-label', 'Live readiness clocks');
          for (const item of ready) {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'retro-ready-pill';
            pill.dataset.state = item.state;
            pill.dataset.retroReadyTab = item.tab;
            const dot = document.createElement('span');
            dot.className = 'retro-led-dot';
            dot.setAttribute('aria-hidden', 'true');
            const name = document.createElement('span');
            name.className = 'retro-ready-name';
            name.textContent = item.label;
            const val = document.createElement('span');
            val.className = 'retro-ready-val';
            val.textContent = item.value;
            pill.append(dot, name, val);
            pill.addEventListener('click', () => openScreen(item.tab));
            lcd.append(pill);
          }
          if (existingLcd && typeof existingLcd.replaceWith === 'function') existingLcd.replaceWith(lcd);
          else {
            const tierEl = typeof container.querySelector === 'function' ? container.querySelector(':scope > .retro-dir-tier-pills') : null;
            if (tierEl && typeof tierEl.before === 'function') tierEl.before(lcd);
            else container.append(lcd);
          }
        }
      } else if (existingLcd) {
        existingLcd.remove();
      }
      if (compact) {
        const existingTierBar = typeof container.querySelector === 'function' ? container.querySelector(':scope > .retro-dir-tier-pills') : null;
        if (existingTierBar) {
          for (const p of existingTierBar.querySelectorAll?.('[data-retro-tier-filter]') || []) {
            const pressed = String(p.dataset.retroTierFilter === activeTierFilter);
            if (p.getAttribute('aria-pressed') !== pressed) p.setAttribute('aria-pressed', pressed);
          }
        } else {
          const tierBar = document.createElement('div');
          tierBar.className = 'retro-dir-tier-pills';
          tierBar.setAttribute('role', 'group');
          tierBar.setAttribute('aria-label', 'Filter directory tiers');
          for (const [tierId, tierLabel] of TIER_FILTERS) {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'retro-tier-pill';
            pill.dataset.retroTierFilter = tierId;
            pill.setAttribute('aria-pressed', String(activeTierFilter === tierId));
            pill.textContent = tierLabel;
            pill.addEventListener('click', () => {
              activeTierFilter = tierId;
              for (const p of tierBar.querySelectorAll?.('[data-retro-tier-filter]') || []) {
                p.setAttribute('aria-pressed', String(p.dataset.retroTierFilter === activeTierFilter));
              }
              applyDirectoryFilter();
              retroSfx('click');
            });
            tierBar.append(pill);
          }
          container.append(tierBar);
        }
      }
    }

    function syncCommandDock(me, tabs, currentTab) {
      const strips = document.getElementById('status-strips');
      if (strips && typeof strips.append === 'function' && typeof document.createElement === 'function') {
        if (!commandDock) {
          commandDock = document.createElement('div');
          commandDock.id = 'retro-command-dock';
          commandDock.className = 'retro-command-dock';
          strips.append(commandDock);
        }
        commandDock.hidden = false;
        buildCommandDockContents(commandDock, me, tabs, currentTab, false);
      }
      if (directory && nav && typeof document.createElement === 'function') {
        if (!dirDock) {
          dirDock = document.createElement('div');
          dirDock.id = 'retro-dir-dock';
          dirDock.className = 'retro-dir-dock';
        }
        if (dirDock.parentElement !== nav && typeof nav.prepend === 'function') {
          nav.prepend(dirDock);
        }
        if (dirDock.parentElement === nav || dirDock.isConnected) {
          buildCommandDockContents(dirDock, me, tabs, currentTab, true);
        }
      }
    }

    function decorateRacks(panel, me) {
      if (!panel || typeof panel.querySelectorAll !== 'function' || typeof document.createElement !== 'function') return;
      const selector = RACK_CHANNELS.map(([cls]) => '.' + cls).join(', ');
      const racks = panel.querySelectorAll(selector);
      if (!racks.length) return;
      const shades = loadShades();
      for (const rack of racks) {
        const match = RACK_CHANNELS.find(([cls]) => rack.classList?.contains(cls));
        if (!match) continue;
        const [rackCls, channelLabel] = match;
        const key = (panel.id || 'tab') + ':' + rackCls;
        const statusTone = Number(me?.jailSeconds) > 0 || Number(me?.hospSeconds) > 0
          ? 'locked'
          : (Number(me?.heat) >= 60 && (rackCls === 'retro-street-wire' || rackCls === 'retro-case-docket') ? 'warn' : 'live');
        const statusLabel = statusTone === 'locked' ? 'LOCKED' : statusTone === 'warn' ? 'HOT' : 'LIVE';
        const summaryParts = [];
        const dds = rack.querySelectorAll('dl > div');
        for (let i = 0; i < Math.min(2, dds.length); i++) {
          const dt = dds[i].querySelector('dt')?.textContent?.trim();
          const dd = dds[i].querySelector('dd')?.textContent?.trim();
          if (dt && dd) summaryParts.push(dt + ': ' + dd);
        }
        const summaryText = summaryParts.join(' · ') || statusLabel;

        let bar = rack.querySelector(':scope > .retro-rack-bar');
        if (!bar) {
          bar = document.createElement('div');
          bar.className = 'retro-rack-bar';
          const led = document.createElement('span');
          led.className = 'retro-rack-led';
          led.setAttribute('aria-hidden', 'true');
          const ch = document.createElement('span');
          ch.className = 'retro-rack-ch';
          ch.textContent = channelLabel;
          const grooves = document.createElement('span');
          grooves.className = 'retro-rack-grooves';
          grooves.setAttribute('aria-hidden', 'true');
          const sum = document.createElement('span');
          sum.className = 'retro-rack-summary';
          const shadeBtn = document.createElement('button');
          shadeBtn.type = 'button';
          shadeBtn.className = 'retro-shade-btn';
          shadeBtn.dataset.retroShadeToggle = key;
          shadeBtn.addEventListener('click', () => {
            const nextShaded = !rack.classList.contains('is-shaded');
            rack.classList.toggle('is-shaded', nextShaded);
            shadeBtn.setAttribute('aria-expanded', String(!nextShaded));
            shadeBtn.textContent = nextShaded ? '▢' : '_';
            shadeBtn.setAttribute('aria-label', nextShaded ? 'Expand ' + channelLabel : 'Shade ' + channelLabel);
            setShade(key, nextShaded);
            retroSfx('click');
          });
          bar.append(led, ch, grooves, sum, shadeBtn);
          rack.prepend(bar);
          rack.dataset.retroRackKey = key;
        }
        const isShaded = Boolean(shades[key]);
        if (rack.classList.contains('is-shaded') !== isShaded) rack.classList.toggle('is-shaded', isShaded);
        const led = bar.querySelector('.retro-rack-led');
        if (led && led.dataset.tone !== statusTone) led.dataset.tone = statusTone;
        const sum = bar.querySelector('.retro-rack-summary');
        if (sum && sum.textContent !== summaryText) sum.textContent = summaryText;
        const shadeBtn = bar.querySelector('.retro-shade-btn');
        if (shadeBtn) {
          const expStr = String(!isShaded);
          const btnTxt = isShaded ? '▢' : '_';
          const btnLbl = isShaded ? 'Expand ' + channelLabel : 'Shade ' + channelLabel;
          if (shadeBtn.getAttribute('aria-expanded') !== expStr) shadeBtn.setAttribute('aria-expanded', expStr);
          if (shadeBtn.textContent !== btnTxt) shadeBtn.textContent = btnTxt;
          if (shadeBtn.getAttribute('aria-label') !== btnLbl) shadeBtn.setAttribute('aria-label', btnLbl);
        }
      }
    }

    function enhanceActionTelemetry(panel, me) {
      if (!panel || !me || typeof panel.querySelectorAll !== 'function' || typeof document.createElement !== 'function') return;
      for (const old of panel.querySelectorAll('.retro-remedy-bar')) old.remove();
      const cards = panel.querySelectorAll('.noir-job-card');
      if (!cards.length) return;
      for (const card of cards) {
        const disabledPrime = card.querySelector('button[data-do][disabled]');
        if (!disabledPrime) continue;
        let reason = '', actionLabel = '', targetTab = '';
        if (Number(me.jailSeconds) > 0) {
          reason = 'Blocked: in lockup'; actionLabel = 'Open Pen'; targetTab = 'pen';
        } else if (Number(me.hospSeconds) > 0) {
          reason = 'Blocked: in hospital'; actionLabel = 'Open Life'; targetTab = 'life';
        } else if (Number(me.streetActionSeconds) > 0) {
          reason = 'Street cooling (' + Math.ceil(Number(me.streetActionSeconds)) + 's)';
          if (Number(me.level || 1) >= 4) { actionLabel = 'Run Kitchen'; targetTab = 'kitchen'; }
          else { actionLabel = 'Trade Market'; targetTab = 'market'; }
        } else {
          const descId = disabledPrime.getAttribute('aria-describedby');
          const termsText = (descId && document.getElementById(descId)?.textContent) || card.querySelector('.operation-action-terms')?.textContent || '';
          const blockedMatch = termsText.match(/BLOCKED:\s*([\s\S]*)$/i);
          const blockedText = blockedMatch ? blockedMatch[1] : termsText;
          const lvlMatch = blockedText.match(/level\s+(\d+)/i);
          const nerveMatch = termsText.match(/(?:COST|Needs)\s*(\d+)\s*nerve/i) || termsText.match(/(\d+)\s*nerve/i);
          const energyMatch = termsText.match(/(?:COST|Needs)\s*(\d+)\s*energy/i) || termsText.match(/(\d+)\s*energy/i);
          if (lvlMatch && Number.isFinite(me.level) && Number(me.level) < Number(lvlMatch[1])) {
            reason = 'Need Level ' + lvlMatch[1];
            actionLabel = 'Start Here';
            targetTab = 'start';
          } else if (nerveMatch && Number.isFinite(me.nerve) && Number(me.nerve) < Number(nerveMatch[1])) {
            const need = Number(nerveMatch[1]) - Number(me.nerve);
            reason = 'Need ' + need + ' more Nerve';
            if (Number(me.level || 1) >= 5) { actionLabel = 'Fieldwork & Intel'; targetTab = 'fieldwork'; }
            else if (Number(me.level || 1) >= 4) { actionLabel = 'Run Kitchen'; targetTab = 'kitchen'; }
            else { actionLabel = 'Missions & Trade'; targetTab = 'start'; }
          } else if (energyMatch && Number.isFinite(me.energy) && Number(me.energy) < Number(energyMatch[1])) {
            const need = Number(energyMatch[1]) - Number(me.energy);
            reason = 'Need ' + need + ' more Energy';
            if (Number(me.nerve || 0) >= 2) { actionLabel = 'Street Jobs'; targetTab = 'streets'; }
            else { actionLabel = 'Trade Market'; targetTab = 'market'; }
          } else if (Number(me.heat) >= 80) {
            reason = 'High Bureau heat (' + me.heat + ')';
            actionLabel = 'Open Law';
            targetTab = 'law';
          }
        }
        if (!reason || !targetTab) continue;
        const bar = document.createElement('div');
        bar.className = 'retro-remedy-bar';
        const txt = document.createElement('span');
        txt.textContent = reason;
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'act retro-remedy-go';
        go.textContent = actionLabel + ' →';
        go.addEventListener('click', () => openScreen(targetTab));
        bar.append(txt, go);
        card.append(bar);
      }
    }

    let keysReturnFocus = null;
    function toggleKeysDialog(forceOpen, returnFocus) {
      if (typeof document.createElement !== 'function' || !document.body) return;
      if (!keysDialog) {
        keysDialog = document.createElement('div');
        keysDialog.id = 'retro-keys-dialog';
        keysDialog.className = 'retro-keys-backdrop hidden';
        keysDialog.setAttribute('role', 'dialog');
        keysDialog.setAttribute('aria-modal', 'true');
        keysDialog.setAttribute('aria-labelledby', 'retro-keys-title');
        const box = document.createElement('div');
        box.className = 'retro-keys-panel';
        const bar = document.createElement('div');
        bar.className = 'retro-rack-bar';
        const led = document.createElement('span'); led.className = 'retro-rack-led'; led.dataset.tone = 'live';
        const ch = document.createElement('span'); ch.className = 'retro-rack-ch'; ch.textContent = 'SYS-00 // CONSOLE KEYBOARD';
        const grooves = document.createElement('span'); grooves.className = 'retro-rack-grooves';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button'; closeBtn.className = 'retro-shade-btn'; closeBtn.textContent = '×';
        closeBtn.setAttribute('aria-label', 'Close keyboard shortcuts');
        closeBtn.addEventListener('click', () => toggleKeysDialog(false));
        bar.append(led, ch, grooves, closeBtn);

        const title = document.createElement('h2');
        title.id = 'retro-keys-title';
        title.textContent = 'Console Shortcuts';
        const dl = document.createElement('dl');
        dl.className = 'retro-keys-grid';
        const rows = [
          ['1 – 4', 'Jump to Pinned Quick Deck slot 1–4'],
          ['/', 'Open Quick Jump search'],
          ['R', 'Refresh live game state'],
          ['G then S', 'Streets'],
          ['G then M', 'District Atlas'],
          ['G then B', 'Bank Counter'],
          ['G then K', 'Kitchen'],
          ['G then A', 'Black Market'],
          ['G then F / C', 'Family Switchboard / Crew Dispatch'],
          ['G then P / E / D', 'Harbor / Empire / Street Deeds'],
          ['G then L / I / O', 'Law / Player Record / Big Scores'],
          ['Q / S / L', 'Quiet / Standard / Loud on focused job card'],
          ['?', 'Toggle this keyboard legend'],
        ];
        for (const [keys, desc] of rows) {
          const item = document.createElement('div');
          const dt = document.createElement('dt'); dt.textContent = keys;
          const dd = document.createElement('dd'); dd.textContent = desc;
          item.append(dt, dd);
          dl.append(item);
        }
        const foot = document.createElement('div');
        foot.className = 'retro-keys-foot';
        const done = document.createElement('button');
        done.type = 'button'; done.className = 'act prime'; done.textContent = 'Close (Esc)';
        done.addEventListener('click', () => toggleKeysDialog(false));
        foot.append(done);
        box.append(bar, title, dl, foot);
        keysDialog.append(box);
        keysDialog.addEventListener('click', event => { if (event.target === keysDialog) toggleKeysDialog(false); });
        keysDialog.addEventListener('keydown', event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            toggleKeysDialog(false);
            return;
          }
          if (event.key === 'Tab') {
            const focusables = [...keysDialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
              .filter(el => !el.disabled && el.offsetParent !== null);
            if (!focusables.length) return;
            const first = focusables[0], last = focusables[focusables.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
          }
        });
        document.body.append(keysDialog);
      }
      const wasOpen = !keysDialog.classList.contains('hidden');
      const open = typeof forceOpen === 'boolean' ? forceOpen : !wasOpen;
      if (open && !wasOpen) keysReturnFocus = resolveReturnFocus(returnFocus);
      keysDialog.classList.toggle('hidden', !open);
      if (open) {
        retroSfx('click');
        keysDialog.querySelector('.retro-keys-foot button')?.focus?.();
      } else if (wasOpen) {
        const ret = resolveReturnFocus(keysReturnFocus);
        keysReturnFocus = null;
        if (ret && typeof ret.focus === 'function') ret.focus({ preventScroll: true });
      }
    }

    function wireShortcuts() {
      if (shortcutsWired || typeof window.addEventListener !== 'function') return;
      shortcutsWired = true;
      const unlockAudio = () => { audioGestured = true; };
      window.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
      window.addEventListener('keydown', unlockAudio, { capture: true });
      window.addEventListener('click', event => {
        if (event.target?.closest?.('.crime-lock-pad')) retroSfx('pad');
      }, { capture: true });
      // Error toasts already play SFX.play('bad') in the main runtime; avoid double-buzzing on top of it.
      window.addEventListener('keydown', event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
        const target = event.target;
        const tag = target?.tagName?.toLowerCase?.() || '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
        if (keysDialog && !keysDialog.classList.contains('hidden')) {
          if (event.key === 'Escape' || event.key === '?') {
            event.preventDefault();
            toggleKeysDialog(false);
          }
          return;
        }
        const openModal = typeof document.querySelector === 'function'
          && document.querySelector('dialog[open], .modal-bg:not(.hidden), .fieldwork-confirm, [role="alertdialog"]');
        if (openModal) return;
        const state = getState() || {};
        if (!state.me || !state.tabs) return;
        const key = String(event.key || '');
        const lower = key.toLowerCase();
        const now = Date.now();

        if (key === '?') {
          event.preventDefault();
          toggleKeysDialog(true);
          return;
        }
        if (chordAt && now - chordAt < 2500) {
          chordAt = 0;
          const dest = CHORD_ROUTES[lower];
          if (dest) {
            event.preventDefault();
            if (dest === 'streets:bank') openScreen('streets', { focusSelector: '#bank-amt' });
            else if (state.tabs[dest]) openScreen(dest);
            return;
          }
        }
        if (lower === 'g') {
          chordAt = now;
          return;
        }
        chordAt = 0;

        if (key >= '1' && key <= '4') {
          const pins = loadPins(state.tabs);
          const pinTab = pins[Number(key) - 1];
          if (pinTab && state.tabs[pinTab]) {
            event.preventDefault();
            openScreen(pinTab);
          }
          return;
        }
        if (lower === 'r') {
          const refresh = document.getElementById('btn-refresh');
          if (refresh && !refresh.disabled && typeof refresh.click === 'function') {
            event.preventDefault();
            retroSfx('click');
            refresh.click();
          }
          return;
        }
        if (state.currentTab === 'streets' && (lower === 'q' || lower === 's' || lower === 'l')) {
          const card = target?.closest?.('.noir-job-card');
          if (card) {
            const mode = lower === 'q' ? 'quiet' : lower === 's' ? 'standard' : 'loud';
            const btn = card.querySelector('[data-operation-label$=": ' + mode + '"]:not([disabled])');
            if (btn) {
              event.preventDefault();
              retroSfx('pad');
              btn.click();
            }
          }
        }
      });
    }

    function render() {
      const { me, currentTab, tabs } = getState() || {};
      const screen = document.getElementById('screen-main');
      const top = document.getElementById('top');
      if (!top || !screen) return;
      if (!me || !tabs) {
        delete screen.dataset.retroSurface;
        if (directory) { directory.open = false; directory.hidden = true; }
        if (commandDock) commandDock.hidden = true;
        if (keysDialog && !keysDialog.classList.contains('hidden')) toggleKeysDialog(false);
        return;
      }
      screen.dataset.retroSurface = currentTab || 'start';
      wireHistory();
      wireShortcuts();
      mountClassicSwitcher();
      const currentPanel = document.getElementById('tab-' + currentTab);
      if (currentTab && (currentPanel?.classList?.contains('on') || !document.getElementById('tabbodies'))) syncHistory(currentTab);
      syncCountdowns(currentPanel);
      syncVitals(me);
      if (currentTab === 'streets') streets(document.getElementById('tab-streets'), me);
      if (currentTab === 'start') firstWeek(document.getElementById('tab-start'));
      if (currentTab === 'profile') profile(document.getElementById('tab-profile'), me);
      decorateRacks(currentPanel, me);
      enhanceActionTelemetry(currentPanel, me);
      restoreFocus(currentPanel);
      if (!directory) {
        directory = document.createElement('details');
        directory.id = 'retro-city-directory';
        const summary = document.createElement('summary');
        summary.textContent = 'City directory';
        nav = document.createElement('nav');
        nav.setAttribute('aria-label', 'Retro game screens');
        directory.addEventListener('keydown', event => {
          if (event.key !== 'Escape' || !directory.open) return;
          event.preventDefault(); event.stopPropagation();
          directory.open = false; summary.focus();
        });
        directory.append(summary, nav);
        top.prepend(directory);
        // Keep #leftcol (#character-sheet: The Sheet, Check-in, Heal, Last Word) accessible in Retro mode
        // while #city-directory itself is hidden to eliminate duplicate navigation.
        const sidebar = document.getElementById('city-sidebar');
        const leftcol = document.getElementById('leftcol');
        if (sidebar && leftcol && leftcol.parentElement !== sidebar) sidebar.append(leftcol);
        if (!dirOutsideWired && typeof document.addEventListener === 'function') {
          dirOutsideWired = true;
          document.addEventListener('pointerdown', (event) => {
            if (directory?.open && typeof directory.contains === 'function' && !directory.contains(event.target)) {
              directory.open = false;
            }
          });
        }
      }
      directory.hidden = false;
      const WORKSPACE_ORDER = ['Start & Streets', 'Crime & Combat', 'Empire & Trade', 'Social & Factions', 'Vice & Sport', 'City & System', 'Other'];
      const WORKSPACE_BRIDGES = {
        streets: { label: 'Street Hub', tabs: ['start', 'streets', 'garage', 'life', 'profile'] },
        casework: { label: 'Casework Workspace', tabs: ['desk', 'fieldwork', 'world', 'deeds'] },
        enterprise: { label: 'Empire Workspace', tabs: ['empire', 'business', 'kitchen', 'market', 'loans', 'portfolio'] },
        operations: { label: 'Syndicate Ops', tabs: ['family', 'crew', 'scores', 'discover'] },
        vice: { label: 'Vice & Track', tabs: ['den', 'speakeasy', 'boxing', 'races', 'stable'] },
        city: { label: 'City & Intel', tabs: ['map', 'city', 'wire', 'pvp', 'law', 'pen'] },
      };
      const next = JSON.stringify(Object.entries(tabs));
      if (next !== signature) {
        signature = next;
        nav.textContent = '';
        if (dirDock && typeof nav.prepend === 'function') nav.prepend(dirDock);
        buttons = new Map();
        const grouped = new Map();
        for (const [id, label] of Object.entries(tabs)) {
          const group = groups[id] || 'Other';
          if (!grouped.has(group)) grouped.set(group, []);
          grouped.get(group).push([id, label]);
        }
        for (const group of WORKSPACE_ORDER) {
          const items = grouped.get(group);
          if (!items || !items.length) continue;
          const section = document.createElement('div');
          section.className = 'retro-directory-section';
          const heading = document.createElement('div');
          heading.className = 'retro-directory-group';
          heading.textContent = group;
          section.append(heading);
          for (const [id, label] of items) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.retroTab = id;
            button.textContent = label;
            button.addEventListener('click', () => openScreen(id));
            buttons.set(id, button);
            section.append(button);
          }
          nav.append(section);
        }
      }
      if (currentPanel && typeof currentPanel.prepend === 'function') {
        const bridgeEntry = Object.values(WORKSPACE_BRIDGES).find((w) => w.tabs.includes(currentTab));
        let bridge = currentPanel.querySelector(':scope > .retro-workspace-bridge');
        if (bridgeEntry) {
          const available = bridgeEntry.tabs.filter((id) => tabs[id]);
          if (available.length > 1) {
            if (!bridge) {
              bridge = document.createElement('nav');
              bridge.className = 'retro-workspace-bridge';
              bridge.setAttribute('aria-label', bridgeEntry.label);
              currentPanel.prepend(bridge);
            }
            const bridgeSig = bridgeEntry.label + '|' + currentTab + '|' + available.map((id) => id + ':' + tabs[id]).join(',');
            if (bridge.dataset.bridgeSig !== bridgeSig) {
              bridge.dataset.bridgeSig = bridgeSig;
              bridge.textContent = '';
              const tag = document.createElement('span');
              tag.className = 'retro-workspace-tag';
              tag.textContent = bridgeEntry.label;
              bridge.append(tag);
              for (const id of available) {
                const pill = document.createElement('button');
                pill.type = 'button';
                pill.className = 'retro-workspace-pill';
                pill.dataset.retroWorkspaceTab = id;
                pill.textContent = tabs[id];
                if (id === currentTab) pill.setAttribute('aria-current', 'page');
                pill.addEventListener('click', () => openScreen(id));
                bridge.append(pill);
              }
            }
          }
        } else if (bridge) {
          bridge.remove();
        }
      }
      const CORE_PILLAR_SCREENS = new Set([
        'start', 'streets', 'garage', 'kitchen', 'den', 'pvp', 'family', 'crew', 'map', 'profile',
        'life', 'pen', 'law', 'discover', 'fieldwork', 'market', 'empire', 'scores', 'loans',
        'city', 'races', 'boxing', 'port', 'stable',
      ]);
      const starterCue = Number(me.level || 1) <= 3;
      const playerLvl = Number(me.level || 1);
      for (const [id, button] of buttons) {
        if (id === currentTab) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
        if (starterCue && STARTER_SCREENS.has(id)) button.dataset.retroStarter = 'true';
        else delete button.dataset.retroStarter;
        const unlockLvl = TAB_UNLOCK_LEVELS[id] || (!CORE_PILLAR_SCREENS.has(id) ? 20 : 0);
        if (unlockLvl > 0 && playerLvl < unlockLvl) {
          button.dataset.retroTier = 'made';
          button.dataset.retroUnlockLvl = 'LVL ' + unlockLvl + '+';
        } else {
          delete button.dataset.retroTier;
          delete button.dataset.retroUnlockLvl;
        }
      }
      applyDirectoryFilter();
      syncCommandDock(me, tabs, currentTab);
    }
    return { render, afterRender: render, family, atlas, profile, streets, bankDraft, loans, market, estate, empire, port, crewDispatch, capital, scores, law, pen, discover, wire, venueRoster, speakeasy, races, den, kitchen, life, pvp, city, store, toolShelf };
  };
}());
