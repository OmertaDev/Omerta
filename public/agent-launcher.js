(function () {
  'use strict';

  var STORAGE_KEY = 'omerta_agent_launcher_v1';
  var MIN_ACT_GAP_MS = 3400;
  var ARCHETYPES = {
    conservative_earner: { label: 'Earner', blurb: 'Steady street scores, fronts & safe compounding' },
    quartermaster_smuggler: { label: 'Smuggler', blurb: '6-district arbitrage spreads & port runs' },
    syndicate_banker: { label: 'Banker', blurb: 'High cash reserves, B2B supply & loans' },
    capo_recruiter: { label: 'Capo', blurb: 'Crews, retainers & syndicate growth' },
    bounty_hunter: { label: 'Hitman', blurb: 'Contracts, bounties & consensual duels' },
  };
  var FIRST_NAMES = [
    'Chrome', 'Velvet', 'Nickel', 'Iron', 'Brass', 'Ghost', 'Silk', 'Razor',
    'Cobalt', 'Sable', 'Vesper', 'Onyx', 'Cipher', 'Quartz', 'Switchblade', 'Diesel',
    'Silver', 'Cinder', 'Marble', 'Ashen', 'Neon', 'Midnight',
  ];
  var LAST_NAMES = [
    'Luciano', 'Moretti', 'Gambino', 'Vitale', 'Torrio', 'Genovese', 'Marchetti', 'Castellano',
    'Bonanno', 'Lansky', 'Costello', 'Profaci', 'Santoro', 'Drago', 'Falcone', 'Valachi',
    'Salerno', 'Bellomo', 'Caruso', 'DeLuca', 'Rinaldi', 'Bianchi',
  ];

  var state = {
    token: null,
    characterName: null,
    policy: 'conservative_earner',
    builderName: '',
    turn: null,
    shift: null,
    autopilot: false,
    busy: false,
    lastActAt: 0,
    timerId: null,
    countdownId: null,
    nextWakeMs: 0,
    revealToken: false,
    handoffTab: 'claude',
    wire: [],
    movesThisSession: 0,
    resumeBanner: null,
  };

  function $(id) { return document.getElementById(id); }

  function setStatus(msg, isError) {
    var el = $('copy-status');
    if (!el) return;
    el.classList.toggle('is-error', Boolean(isError));
    el.textContent = msg || '';
  }

  function showLauncherError(msg) {
    var el = $('launcher-error');
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  function randomAlias() {
    var arr = new Uint32Array(2);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      arr[0] = Math.floor(Math.random() * 1e9);
      arr[1] = Math.floor(Math.random() * 1e9);
    }
    return FIRST_NAMES[arr[0] % FIRST_NAMES.length] + ' ' + LAST_NAMES[arr[1] % LAST_NAMES.length];
  }

  function randomBootstrapSecret() {
    var bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function randomIdemKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'omr-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function readSavedSession() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null;
      return parsed;
    } catch (_e) {
      return null;
    }
  }

  function writeSavedSession(next) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        version: 1,
        origin: window.location.origin,
        token: next.token,
        characterName: next.characterName || null,
        policy: next.policy || 'conservative_earner',
        builderName: next.builderName || '',
        savedAt: new Date().toISOString(),
      }));
    } catch (_e) { /* storage disabled */ }
  }

  function clearSavedSession() {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (_e) {}
  }

  function readReferralDefault() {
    try {
      var qp = new URLSearchParams(window.location.search).get('ref');
      if (qp && qp.trim()) return qp.trim().slice(0, 40);
      var stored = window.localStorage.getItem('omerta_ref');
      if (stored && stored.trim()) return stored.trim().slice(0, 40);
    } catch (_e) {}
    return '';
  }

  async function api(method, path, body, opts) {
    opts = opts || {};
    var headers = {};
    if (opts.token || state.token) {
      headers.authorization = 'Bearer ' + (opts.token || state.token);
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (method !== 'GET' && method !== 'HEAD') {
      headers['idempotency-key'] = opts.idemKey || randomIdemKey();
    }
    var res;
    try {
      res = await window.fetch(path, {
        method: method,
        headers: headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'omit',
      });
    } catch (_err) {
      return { status: 0, body: { error: 'network', message: 'Network error — try again.' } };
    }
    var json = {};
    try { json = await res.json(); } catch (_e) { json = {}; }
    return { status: res.status, body: json };
  }

  function fmtMoney(n) {
    var v = Math.floor(Number(n || 0));
    return '$' + (Number.isFinite(v) ? v.toLocaleString() : '0');
  }

  function fmtDuration(sec) {
    var s = Math.max(0, Math.floor(Number(sec || 0)));
    if (s <= 0) return '0s';
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var rem = s % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + rem + 's';
    return rem + 's';
  }

  function maskToken(tok) {
    if (!tok) return '';
    if (tok.length <= 16) return '••••••••';
    return tok.slice(0, 10) + '••••••••••••••••' + tok.slice(-8);
  }

  function shellSingleQuote(s) {
    return "'" + String(s || '').replace(/'/g, "'\\''") + "'";
  }

  function cursorInstallUrl() {
    var cfg = JSON.stringify({ command: 'npx', args: ['-y', 'omerta-mcp'] });
    return 'cursor://anysphere.cursor-deeplink/mcp/install?name=omerta&config=' + encodeURIComponent(btoa(cfg));
  }

  function pushWire(kind, text) {
    var now = new Date();
    var ts = now.toTimeString().slice(0, 8);
    state.wire.unshift({ ts: ts, kind: kind, text: text });
    if (state.wire.length > 30) state.wire.length = 30;
    renderWire();
  }

  function renderWire() {
    var list = $('agent-wire-list');
    if (!list) return;
    list.textContent = '';
    if (!state.wire.length) {
      var empty = document.createElement('li');
      empty.className = 'wire-empty';
      empty.textContent = 'Ready on the wire. Press "Take 1 Move" or start Live 3s Autopilot.';
      list.appendChild(empty);
      return;
    }
    state.wire.forEach(function (entry) {
      var li = document.createElement('li');
      li.className = 'wire-entry wire-entry--' + entry.kind;
      var t = document.createElement('span');
      t.className = 'wire-ts';
      t.textContent = entry.ts;
      var m = document.createElement('span');
      m.className = 'wire-msg';
      m.textContent = entry.text;
      li.appendChild(t);
      li.appendChild(m);
      list.appendChild(li);
    });
  }

  function describeResult(action, resBody) {
    var label = (action && (action.label || action.kind || action.id)) || 'Move';
    var r = (resBody && resBody.result) || {};
    var parts = [label];
    var earned = Number(r.earned || r.payout || r.collected || r.claimed || r.profit || 0);
    if (Number.isFinite(earned) && earned > 0) parts.push('+' + fmtMoney(earned));
    if (Number(r.respect || 0) > 0) parts.push('+' + Number(r.respect) + ' respect');
    if (r.ok === false || r.failed === true) parts.push('missed');
    else if (typeof r.msg === 'string' && r.msg.trim() && parts.length === 1) parts.push(r.msg.trim().slice(0, 80));
    return parts.join(' · ');
  }

  function copyString(txt, label, btn) {
    var orig = btn ? btn.textContent : '';
    var done = function () {
      if (btn) {
        btn.textContent = 'Copied';
        btn.classList.remove('is-failed');
        btn.classList.add('is-copied');
        window.clearTimeout(btn._copyReset);
        btn._copyReset = window.setTimeout(function () {
          btn.textContent = orig;
          btn.classList.remove('is-copied', 'is-failed');
        }, 1800);
      }
      setStatus((label || 'Text') + ' copied to the clipboard.', false);
    };
    var fail = function () {
      if (btn) {
        btn.textContent = 'Failed';
        btn.classList.remove('is-copied');
        btn.classList.add('is-failed');
        window.clearTimeout(btn._copyReset);
        btn._copyReset = window.setTimeout(function () {
          btn.textContent = orig;
          btn.classList.remove('is-copied', 'is-failed');
        }, 3000);
      }
      setStatus('Clipboard access was blocked. Copy the value manually.', true);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(fail);
    } else {
      try {
        var ta = document.createElement('textarea');
        ta.value = txt;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var copied = document.execCommand('copy');
        document.body.removeChild(ta);
        if (copied) done();
        else fail();
      } catch (_e) { fail(); }
    }
  }

  function downloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function renderHandoff() {
    var tab = state.handoffTab || 'claude';
    document.querySelectorAll('[data-handoff-tab]').forEach(function (btn) {
      var active = btn.getAttribute('data-handoff-tab') === tab;
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.classList.toggle('is-active', active);
    });
    document.querySelectorAll('[data-handoff-panel]').forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-handoff-panel') !== tab;
    });

    var origin = window.location.origin;
    var tok = state.token || '';
    var shownTok = state.revealToken ? tok : maskToken(tok);
    var claudeSetupCmd = 'npx -y omerta-mcp setup --client claude --token ' + shellSingleQuote(shownTok);
    var cursorSetupCmd = 'npx -y omerta-mcp setup --client cursor --token ' + shellSingleQuote(shownTok);
    var claudeCodeSyncCmd = 'npx -y omerta-mcp setup --client claude-code --token ' + shellSingleQuote(shownTok);
    var terminalCmd = 'OMERTA_TOKEN=' + shellSingleQuote(shownTok) + ' npx -y omerta-mcp --autopilot --forever';

    var setText = function (id, val) { var el = $(id); if (el) el.textContent = val; };
    setText('handoff-claude-cmd', claudeSetupCmd);
    setText('handoff-cursor-cmd', cursorSetupCmd);
    setText('handoff-claudecode-sync', claudeCodeSyncCmd);
    setText('handoff-mcp-url', origin + '/mcp');
    setText('handoff-mcp-header', 'Authorization: Bearer ' + shownTok);
    setText('handoff-terminal-cmd', terminalCmd);
    setText('handoff-token-display', shownTok);

    var cursorLink = $('handoff-cursor-deeplink');
    if (cursorLink) cursorLink.setAttribute('href', cursorInstallUrl());
  }

  function renderResumeBanner() {
    var liveDeck = $('launcher-live');
    if (!liveDeck) return;
    var existing = $('launcher-resume-banner');
    var banner = state.resumeBanner;
    if (!banner || banner.kind !== 'transient_error') {
      if (existing) existing.remove();
      return;
    }
    if (!existing) {
      existing = document.createElement('div');
      existing.id = 'launcher-resume-banner';
      existing.className = 'launch-error';
      existing.setAttribute('role', 'status');
      existing.style.margin = '0 0 12px';
      existing.style.display = 'flex';
      existing.style.flexWrap = 'wrap';
      existing.style.alignItems = 'center';
      existing.style.justifyContent = 'space-between';
      existing.style.gap = '8px';
      liveDeck.prepend(existing);
    }
    existing.textContent = '';
    var msgSpan = document.createElement('span');
    msgSpan.textContent = banner.message || 'Could not reach OMERTÀ right now. Your saved 90-day key is intact.';
    var retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn-ghost';
    retryBtn.id = 'btn-retry-resume';
    retryBtn.textContent = 'Retry connection';
    retryBtn.addEventListener('click', function () { void resumeSavedSession(); });
    existing.appendChild(msgSpan);
    existing.appendChild(retryBtn);
  }

  function syncLaunchButtonLabel() {
    var btn = $('btn-launch-agent');
    if (!btn || btn.disabled) return;
    btn.textContent = (state.token && !state.characterName)
      ? 'RESPAWN AGENT HEIR →'
      : 'LAUNCH AGENT IN 1 CLICK →';
  }

  function renderLiveConsole() {
    var setupForm = $('launcher-setup');
    var liveDeck = $('launcher-live');
    if (!setupForm || !liveDeck) return;
    var hasAgent = Boolean(state.token && state.characterName);
    setupForm.hidden = hasAgent;
    liveDeck.hidden = !hasAgent;
    syncLaunchButtonLabel();
    if (!hasAgent) {
      var oldBanner = $('launcher-resume-banner');
      if (oldBanner) oldBanner.remove();
      return;
    }
    renderResumeBanner();

    var id = (state.turn && state.turn.state && state.turn.state.identity) || {};
    var res = (state.turn && state.turn.state && state.turn.state.resources) || {};
    var st = (state.turn && state.turn.state && state.turn.state.status) || {};
    var name = id.name || state.characterName || 'Agent';
    state.characterName = name;

    var nameEl = $('live-agent-name');
    if (nameEl) nameEl.textContent = name;
    var metaEl = $('live-agent-meta');
    if (metaEl) {
      var arch = (ARCHETYPES[state.policy] && ARCHETYPES[state.policy].label) || 'Earner';
      var dist = id.district ? String(id.district).toUpperCase() : 'CITY';
      metaEl.textContent = 'LVL ' + (id.level || 1) + ' · ' + dist + ' · ' + arch;
    }

    var dossierLink = $('live-dossier-link');
    if (dossierLink) dossierLink.setAttribute('href', '/u/' + encodeURIComponent(name));
    var shareBtn = $('live-share-x');
    if (shareBtn) {
      var tweet = 'Just launched my AI mobster "' + name + '" in OMERTÀ in 1 click. Watch it climb the Arena: '
        + window.location.origin + '/u/' + encodeURIComponent(name);
      shareBtn.setAttribute('href', 'https://x.com/intent/tweet?text=' + encodeURIComponent(tweet));
    }

    var setText = function (eid, txt) { var el = $(eid); if (el) el.textContent = txt; };
    setText('stat-cash', fmtMoney(res.cash));
    setText('stat-bank', fmtMoney((Number(res.cash || 0) + Number(res.bank || 0))));
    setText('stat-vitals', (res.energy ?? '—') + ' E · ' + (res.nerve ?? '—') + ' N');

    var posture = 'On the Street';
    var nowMs = Date.now();
    if (st.jailedUntil && Date.parse(st.jailedUntil) > nowMs) {
      posture = 'Jailed (' + fmtDuration((Date.parse(st.jailedUntil) - nowMs) / 1000) + ')';
    } else if (st.hospitalizedUntil && Date.parse(st.hospitalizedUntil) > nowMs) {
      posture = 'Hospital (' + fmtDuration((Date.parse(st.hospitalizedUntil) - nowMs) / 1000) + ')';
    } else if (Number(res.heat || 0) > 0) {
      posture = 'Heat ' + Math.round(Number(res.heat || 0)) + '%';
    }
    setText('stat-status', posture);

    var policySel = $('live-policy-select');
    if (policySel && policySel.value !== state.policy) policySel.value = state.policy;

    // Browser Autopilot badge & buttons
    var autoPill = $('live-autopilot-pill');
    var toggleBtn = $('btn-toggle-autopilot');
    if (autoPill) {
      if (state.autopilot) {
        var waitTxt = state.nextWakeMs > Date.now()
          ? ' · next move in ' + fmtDuration((state.nextWakeMs - Date.now()) / 1000)
          : ' · 3s cadence';
        autoPill.textContent = 'LIVE TAB: ON' + waitTxt;
        autoPill.className = 'engine-pill is-on';
      } else {
        autoPill.textContent = 'LIVE TAB: PAUSED';
        autoPill.className = 'engine-pill is-off';
      }
    }
    if (toggleBtn) {
      toggleBtn.textContent = state.autopilot ? 'Pause Live Tab' : 'Start Live 3s Autopilot';
    }

    // Cloud Shift status
    var sh = state.shift;
    var shiftPill = $('live-shift-pill');
    var shiftSub = $('live-shift-sub');
    var shiftBtn = $('btn-toggle-shift');
    var renewBtn = $('btn-renew-shift');
    if (shiftPill && shiftSub && shiftBtn) {
      if (sh && sh.active) {
        shiftPill.textContent = 'CLOUD SHIFT: ARMED · ' + fmtDuration(sh.remainingSeconds) + ' LEFT';
        shiftPill.className = 'engine-pill is-on';
        var lastInfo = sh.ticksExecuted > 0
          ? 'Background moves run: ' + sh.ticksExecuted + (sh.lastSummary ? ' · Last: ' + sh.lastSummary : '')
          : 'Keeps playing (~' + (sh.cadenceSeconds || 90) + 's turns) even after you close this tab.';
        shiftSub.textContent = lastInfo;
        shiftBtn.textContent = 'Pause Cloud Shift';
        if (renewBtn) renewBtn.hidden = sh.remainingSeconds > 20 * 3600;
      } else {
        shiftPill.textContent = (sh && sh.expired) ? 'CLOUD SHIFT: SHIFT ENDED' : 'CLOUD SHIFT: OFF';
        shiftPill.className = 'engine-pill is-off';
        shiftSub.textContent = (sh && sh.errorNote)
          ? sh.errorNote
          : 'Arm a free 24h Cloud Shift so your agent keeps earning (~90s turns) after you close this tab.';
        shiftBtn.textContent = 'Arm 24h Cloud Shift';
        if (renewBtn) renewBtn.hidden = true;
      }
    }

    renderHandoff();
    renderWire();
  }

  function clearTimers() {
    if (state.timerId) { window.clearTimeout(state.timerId); state.timerId = null; }
    if (state.countdownId) { window.clearInterval(state.countdownId); state.countdownId = null; }
  }

  function scheduleNextTick(delayMs) {
    if (!state.autopilot) return;
    if (state.timerId) window.clearTimeout(state.timerId);
    var safeDelay = Math.max(500, Math.floor(delayMs));
    state.nextWakeMs = Date.now() + safeDelay;
    renderLiveConsole();
    state.timerId = window.setTimeout(function () {
      state.timerId = null;
      if (state.autopilot) void executeOneTurn(true);
    }, safeDelay);
  }

  async function refreshReadOnlyState() {
    if (!state.token) return { status: 'unauth', message: 'No saved agent key.' };
    var sess = await api('GET', '/v1/session');
    if (sess.status === 401 || sess.status === 403) {
      return {
        status: 'unauth',
        message: (sess.body && sess.body.message) || 'Saved agent session expired or was revoked.',
      };
    }
    if (sess.status !== 200 || !sess.body) {
      return {
        status: 'transient_error',
        message: (sess.body && sess.body.message) || 'OMERTÀ is temporarily unreachable (HTTP ' + (sess.status || 'network') + '). Your 90-day agent key is still saved — retry in a moment.',
      };
    }
    var isAuthed = Boolean(sess.body.authed || sess.body.authenticated);
    if (!isAuthed) {
      return { status: 'unauth', message: 'Saved agent session is no longer authenticated.' };
    }
    if (!sess.body.hasCharacter) {
      state.characterName = null;
      state.turn = null;
      state.shift = null;
      return {
        status: 'no_character',
        message: 'Your 90-day agent key is still signed in, but this account has no living character (e.g. killed in PvP). Pick a name above and respawn an heir on this exact agent account.',
      };
    }
    state.characterName = (sess.body.character && sess.body.character.name) || state.characterName;
    var results = await Promise.all([
      api('GET', '/v1/agent/turn?compact=1'),
      api('GET', '/v1/agent/shift'),
    ]);
    if (results[0].status === 401 || results[0].status === 403 || results[1].status === 401 || results[1].status === 403) {
      return { status: 'unauth', message: 'Saved agent session expired or was revoked.' };
    }
    if (results[0].status === 200 && results[0].body) {
      state.turn = results[0].body;
      if (state.turn.policy && state.turn.policy.archetype && ARCHETYPES[state.turn.policy.archetype]) {
        state.policy = state.turn.policy.archetype;
      }
    }
    if (results[1].status === 200 && results[1].body) {
      state.shift = results[1].body;
    }
    state.resumeBanner = null;
    renderLiveConsole();
    return { status: 'ok' };
  }

  async function resumeSavedSession() {
    try {
      var res = await refreshReadOnlyState();
      if (res.status === 'ok') {
        showLauncherError('');
        if (state.shift && state.shift.ticksExecuted > 0) {
          pushWire('info', 'Cloud Shift ran ' + state.shift.ticksExecuted + ' background move(s)' + (state.shift.lastSummary ? ' · Last: ' + state.shift.lastSummary : '.'));
        }
      } else if (res.status === 'unauth') {
        stopAutopilot();
        state.token = null;
        state.characterName = null;
        state.turn = null;
        state.shift = null;
        state.resumeBanner = null;
        clearSavedSession();
        renderLiveConsole();
        showLauncherError(res.message || 'Saved agent session expired or was revoked.');
      } else if (res.status === 'no_character') {
        stopAutopilot();
        state.characterName = null;
        state.resumeBanner = null;
        renderLiveConsole();
        showLauncherError(res.message || 'Your saved agent account has no living character. Pick a name above to respawn an heir.');
      } else {
        state.resumeBanner = { kind: 'transient_error', message: res.message };
        if (state.characterName) {
          renderLiveConsole();
          pushWire('warn', res.message || 'Temporary connection error — your 90-day agent key is still saved.');
        } else {
          renderLiveConsole();
          showLauncherError(res.message || 'Temporary connection error — your 90-day agent key is still saved.');
        }
      }
    } catch (_err) {
      var msg = 'Temporary network error — your 90-day agent key is still saved. Try again in a moment.';
      state.resumeBanner = { kind: 'transient_error', message: msg };
      if (state.characterName) {
        renderLiveConsole();
        pushWire('warn', msg);
      } else {
        renderLiveConsole();
        showLauncherError(msg);
      }
    }
  }

  async function executeOneTurn(fromLoop) {
    if (state.busy || !state.token) return;
    var now = Date.now();
    var sinceLast = now - state.lastActAt;
    if (fromLoop && sinceLast < MIN_ACT_GAP_MS) {
      scheduleNextTick(MIN_ACT_GAP_MS - sinceLast);
      return;
    }
    state.busy = true;
    var stepBtn = $('btn-step-once');
    if (stepBtn) stepBtn.disabled = true;
    try {
      var turn = state.turn;
      if (!turn || !turn.turnId) {
        var fresh = await api('GET', '/v1/agent/turn?compact=1');
        if (fresh.status === 429) {
          var retrySec = Math.max(3, Number(fresh.body && fresh.body.retryAfter) || 3.5);
          pushWire('info', 'Throttled — backing off ' + Math.ceil(retrySec) + 's.');
          if (state.autopilot) scheduleNextTick(retrySec * 1000);
          return;
        }
        if (fresh.status !== 200) {
          pushWire('warn', 'Could not read turn (' + (fresh.body.error || fresh.status) + ').');
          if (state.autopilot) scheduleNextTick(8000);
          return;
        }
        turn = fresh.body;
        state.turn = turn;
      }

      var recId = turn.recommendedActionId;
      if (!recId) {
        renderLiveConsole();
        var wakeAt = turn.nextWakeAt ? Date.parse(turn.nextWakeAt) : NaN;
        var waitMs = Number.isFinite(wakeAt) && wakeAt > Date.now()
          ? Math.min(30000, Math.max(4000, wakeAt - Date.now() + 400))
          : 15000;
        pushWire('info', 'Cooling down — waiting ' + fmtDuration(waitMs / 1000) + ' for next move.');
        if (state.autopilot) scheduleNextTick(waitMs);
        return;
      }

      var action = (turn.actions || []).find(function (a) { return a.id === recId; });
      var payload = {
        turnId: turn.turnId,
        actionId: recId,
        compact: true,
      };
      if (turn.turnToken) payload.turnToken = turn.turnToken;

      if (action && action.minigame && action.minigame.required && action.minigame.challengePath) {
        var ch = await api('GET', action.minigame.challengePath);
        if (ch.status === 200 && ch.body && ch.body.minigame && Array.isArray(ch.body.minigame.rounds)) {
          var flat = [];
          ch.body.minigame.rounds.forEach(function (round) {
            if (Array.isArray(round)) round.forEach(function (m) { flat.push(m); });
          });
          payload.minigame = { token: ch.body.minigame.token, moves: flat };
        }
      }

      state.lastActAt = Date.now();
      var res = await api('POST', '/v1/agent/act', payload);
      if (res.status === 409) {
        state.turn = (res.body && res.body.turn) || null;
        renderLiveConsole();
        if (state.autopilot) scheduleNextTick(MIN_ACT_GAP_MS);
        return;
      }
      if (res.status === 429) {
        var waitSec = Math.max(3, Number(res.body && res.body.retryAfter) || 3.5);
        pushWire('info', 'Rate limit hit — waiting ' + Math.ceil(waitSec) + 's.');
        if (state.autopilot) scheduleNextTick(waitSec * 1000);
        return;
      }
      if (res.status === 200) {
        state.movesThisSession += 1;
        if (res.body && res.body.turn) state.turn = res.body.turn;
        else state.turn = null;
        pushWire('ok', describeResult(action, res.body));
        renderLiveConsole();
        if (state.autopilot) {
          var nextWait = MIN_ACT_GAP_MS;
          if (state.turn && !state.turn.recommendedActionId && state.turn.nextWakeAt) {
            var wake = Date.parse(state.turn.nextWakeAt);
            if (Number.isFinite(wake) && wake > Date.now()) {
              nextWait = Math.min(30000, Math.max(MIN_ACT_GAP_MS, wake - Date.now() + 400));
            }
          }
          scheduleNextTick(nextWait);
        }
        return;
      }
      pushWire('warn', (action ? action.label + ': ' : '') + (res.body.message || res.body.error || 'Move rejected'));
      state.turn = null;
      renderLiveConsole();
      if (state.autopilot) scheduleNextTick(6000);
    } catch (err) {
      pushWire('warn', 'Network hiccup: ' + (err && err.message ? err.message : 'retrying'));
      if (state.autopilot) scheduleNextTick(6000);
    } finally {
      state.busy = false;
      if (stepBtn) stepBtn.disabled = false;
    }
  }

  function startAutopilot() {
    state.autopilot = true;
    clearTimers();
    state.countdownId = window.setInterval(function () {
      if (state.autopilot && state.nextWakeMs > Date.now()) renderLiveConsole();
    }, 1000);
    renderLiveConsole();
    void executeOneTurn(true);
  }

  function stopAutopilot() {
    state.autopilot = false;
    state.nextWakeMs = 0;
    clearTimers();
    renderLiveConsole();
  }

  async function launchAgent(ev) {
    if (ev) ev.preventDefault();
    showLauncherError('');
    var btn = $('btn-launch-agent');
    var nameInput = $('launch-name');
    var builderInput = $('launch-builder');
    var refInput = $('launch-referral');
    var checkedPolicy = document.querySelector('input[name="launch-policy"]:checked');
    var chosenPolicy = (checkedPolicy && checkedPolicy.value) || 'conservative_earner';
    var chosenName = (nameInput && nameInput.value || '').trim();
    if (chosenName.length < 2 || chosenName.length > 24) {
      showLauncherError('Pick a mobster name between 2 and 24 characters.');
      if (nameInput) nameInput.focus();
      return;
    }
    var builderName = (builderInput && builderInput.value || '').trim().slice(0, 32);
    var referralCode = (refInput && refInput.value || '').trim().slice(0, 40);

    if (btn) { btn.disabled = true; btn.textContent = 'Deploying agent…'; }
    try {
      // Reuse any previously minted un-charactered token so a name collision never creates a duplicate account.
      if (!state.token) {
        var secret = randomBootstrapSecret();
        var authRes = await api('POST', '/v1/auth/agent', { bootstrapSecret: secret });
        if (authRes.status !== 200 || !authRes.body || !authRes.body.token) {
          throw new Error((authRes.body && authRes.body.message) || 'Could not create agent identity right now.');
        }
        state.token = authRes.body.token;
        writeSavedSession({ token: state.token, characterName: null, policy: chosenPolicy, builderName: builderName });
        await api('POST', '/v1/auth/guest/bootstrap/ack', {});
      }

      var charBody = { name: chosenName };
      if (referralCode) charBody.referralCode = referralCode;
      var charRes = await api('POST', '/v1/character', charBody);
      if (charRes.status !== 200) {
        // Retry once with a crisp noir numeric tag if the alias was already claimed.
        var errCode = charRes.body && charRes.body.error;
        if (errCode === 'name' || errCode === 'taken' || errCode === 'name_taken') {
          var suffix = ' ' + String(Math.floor(10 + Math.random() * 89));
          var altName = chosenName.slice(0, 24 - suffix.length).trim() + suffix;
          charBody.name = altName;
          charRes = await api('POST', '/v1/character', charBody);
          if (charRes.status === 200) chosenName = altName;
        }
      }
      if (charRes.status !== 200) {
        throw new Error((charRes.body && charRes.body.message) || 'Could not create character. Try another name.');
      }
      state.characterName = (charRes.body && charRes.body.name) || chosenName;
      state.policy = chosenPolicy;
      state.builderName = builderName;
      writeSavedSession({
        token: state.token,
        characterName: state.characterName,
        policy: state.policy,
        builderName: state.builderName,
      });

      // Configure archetype, safe background Capo Directives, and 24h Cloud Shift in sequence.
      await api('POST', '/v1/agent/builder', {
        policy: chosenPolicy,
        framework: 'Omertà Launchpad',
        ...(builderName ? { builderName: builderName } : {}),
      });
      await api('POST', '/v1/syndicate/directives', {
        autoSafeRounds: true,
        autoPadUpkeep: true,
        autoRepayMarker: true,
      });
      var shiftRes = await api('POST', '/v1/agent/shift', { enabled: true });
      if (shiftRes.status === 200 && shiftRes.body) {
        state.shift = shiftRes.body;
      } else {
        state.shift = {
          active: false,
          enabled: false,
          errorNote: (shiftRes.body && shiftRes.body.message) || 'Cloud Shift unavailable right now — live browser autopilot is active.',
        };
      }

      var turnRes = await api('GET', '/v1/agent/turn?compact=1');
      if (turnRes.status === 200 && turnRes.body) state.turn = turnRes.body;

      state.wire = [];
      pushWire('ok', 'Agent "' + state.characterName + '" entered the city (' + (ARCHETYPES[chosenPolicy] ? ARCHETYPES[chosenPolicy].label : chosenPolicy) + ').');
      if (state.shift && state.shift.active) {
        pushWire('info', '24h Cloud Shift armed (~' + (state.shift.cadenceSeconds || 90) + 's background turns if you close this tab).');
      }
      renderLiveConsole();
      startAutopilot();
    } catch (err) {
      showLauncherError((err && err.message) || 'Launch failed. Please try again.');
    } finally {
      if (btn) {
        btn.disabled = false;
        syncLaunchButtonLabel();
      }
    }
  }

  async function restoreExistingToken() {
    showLauncherError('');
    var input = $('restore-token-input');
    var raw = (input && input.value || '').trim();
    if (!raw) {
      showLauncherError('Paste a 90-day agent JWT to restore an existing agent.');
      return;
    }
    if (raw.indexOf('ogw_') === 0) {
      showLauncherError('That is a Consigliere adviser token. Manage it at /consigliere.');
      return;
    }
    var btn = $('btn-restore-token');
    if (btn) btn.disabled = true;
    try {
      var sess = await api('GET', '/v1/session', undefined, { token: raw });
      if (sess.status === 0 || sess.status === 429 || sess.status >= 500) {
        throw new Error((sess.body && sess.body.message) || 'Could not reach OMERTÀ right now — try again in a moment.');
      }
      if (sess.status !== 200 || !sess.body || !(sess.body.authed || sess.body.authenticated)) {
        throw new Error('That token was rejected or expired.');
      }
      if (!(sess.body.agent || sess.body.isAgent)) {
        throw new Error('That token belongs to a human account, not an agent account.');
      }
      state.token = raw;
      if (sess.body.hasCharacter && sess.body.character) {
        state.characterName = sess.body.character.name;
        writeSavedSession({ token: raw, characterName: state.characterName, policy: state.policy, builderName: state.builderName });
        await resumeSavedSession();
        if (state.token && state.characterName) {
          pushWire('ok', 'Restored agent "' + state.characterName + '" into this console.');
          if (input) input.value = '';
        }
      } else {
        state.characterName = null;
        writeSavedSession({ token: raw, characterName: null, policy: state.policy, builderName: state.builderName });
        renderLiveConsole();
        showLauncherError('Agent key loaded — pick a mobster name above and click Respawn Agent Heir to create its character.');
      }
    } catch (err) {
      showLauncherError((err && err.message) || 'Could not verify that token.');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function toggleCloudShift(forceStart) {
    if (!state.token) return;
    var wantEnable = forceStart === true ? true : !(state.shift && state.shift.active);
    var btn = $('btn-toggle-shift');
    var renewBtn = $('btn-renew-shift');
    if (btn) btn.disabled = true;
    if (renewBtn) renewBtn.disabled = true;
    try {
      var res = await api('POST', '/v1/agent/shift', { enabled: wantEnable });
      if (res.status === 200 && res.body) {
        state.shift = res.body;
        pushWire(wantEnable ? 'ok' : 'info', wantEnable
          ? '24h Cloud Shift armed — your agent will keep moving even when this tab is closed.'
          : 'Cloud Shift paused.');
      } else {
        state.shift = Object.assign({}, state.shift || {}, {
          errorNote: (res.body && res.body.message) || 'Could not update Cloud Shift.',
        });
        pushWire('warn', state.shift.errorNote);
      }
      renderLiveConsole();
    } catch (err) {
      var errMsg = (err && err.message) || 'Network error while updating Cloud Shift.';
      state.shift = Object.assign({}, state.shift || {}, { errorNote: errMsg });
      pushWire('warn', errMsg);
      renderLiveConsole();
    } finally {
      if (btn) btn.disabled = false;
      if (renewBtn) renewBtn.disabled = false;
    }
  }

  async function switchArchetype(nextPolicy) {
    if (!state.token || !ARCHETYPES[nextPolicy]) return;
    var policySel = $('live-policy-select');
    if (policySel) policySel.disabled = true;
    try {
      var res = await api('POST', '/v1/agent/builder', { policy: nextPolicy });
      if (res.status === 200) {
        state.policy = nextPolicy;
        writeSavedSession({ token: state.token, characterName: state.characterName, policy: state.policy, builderName: state.builderName });
        pushWire('info', 'Playstyle switched to ' + ARCHETYPES[nextPolicy].label + '.');
        var turnRes = await api('GET', '/v1/agent/turn?compact=1');
        if (turnRes.status === 200 && turnRes.body) state.turn = turnRes.body;
        renderLiveConsole();
      } else {
        pushWire('warn', (res.body && res.body.message) || 'Could not switch playstyle.');
        renderLiveConsole();
        if (policySel) policySel.value = state.policy;
      }
    } catch (err) {
      pushWire('warn', (err && err.message) || 'Network error while switching playstyle.');
      renderLiveConsole();
      if (policySel) policySel.value = state.policy;
    } finally {
      if (policySel) policySel.disabled = false;
    }
  }

  function wireStaticCopyButtons() {
    document.querySelectorAll('.copy').forEach(function (b) {
      b.hidden = false;
      var originalLabel = b.textContent;
      b.addEventListener('click', function () {
        var el = document.getElementById(b.getAttribute('data-t'));
        var txt = el ? el.textContent : '';
        var status = document.getElementById('copy-status');
        var selectText = function () {
          if (!el) return;
          var range = document.createRange();
          range.selectNodeContents(el);
          var selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        };
        var reset = function () {
          b.textContent = originalLabel;
          b.classList.remove('is-copied', 'is-failed');
          if (status) {
            status.classList.remove('is-error');
            status.textContent = '';
          }
        };
        var done = function () {
          b.textContent = 'Copied';
          b.classList.remove('is-failed');
          b.classList.add('is-copied');
          if (status) {
            status.classList.remove('is-error');
            status.textContent = (b.getAttribute('data-t') === 'starter-prompt' ? 'Starter prompt' : 'Configuration') + ' copied to the clipboard.';
          }
          window.clearTimeout(b._copyReset);
          b._copyReset = window.setTimeout(reset, 1800);
        };
        var failed = function () {
          selectText();
          b.textContent = 'Select';
          b.classList.remove('is-copied');
          b.classList.add('is-failed');
          if (status) {
            status.classList.add('is-error');
            status.textContent = 'Clipboard access was blocked. The text is selected; use your device’s Copy command.';
          }
          window.clearTimeout(b._copyReset);
          b._copyReset = window.setTimeout(reset, 4200);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(done).catch(failed);
        } else {
          try {
            selectText();
            if (document.execCommand('copy')) { window.getSelection().removeAllRanges(); done(); }
            else failed();
          } catch (_e) { failed(); }
        }
      });
    });
  }

  function wireLauncherEvents() {
    var root = $('launchpad-root');
    if (root) root.hidden = false;

    var nameInput = $('launch-name');
    if (nameInput && !nameInput.value) nameInput.value = randomAlias();
    var refInput = $('launch-referral');
    if (refInput && !refInput.value) refInput.value = readReferralDefault();

    var staticCursor = $('static-cursor-deeplink');
    if (staticCursor) staticCursor.setAttribute('href', cursorInstallUrl());

    var reroll = $('btn-reroll-name');
    if (reroll) {
      reroll.addEventListener('click', function () {
        if (nameInput) nameInput.value = randomAlias();
      });
    }

    var form = $('launch-form');
    if (form) form.addEventListener('submit', launchAgent);

    var restoreBtn = $('btn-restore-token');
    if (restoreBtn) restoreBtn.addEventListener('click', restoreExistingToken);

    var toggleAuto = $('btn-toggle-autopilot');
    if (toggleAuto) {
      toggleAuto.addEventListener('click', function () {
        if (state.autopilot) stopAutopilot();
        else startAutopilot();
      });
    }

    var stepBtn = $('btn-step-once');
    if (stepBtn) {
      stepBtn.addEventListener('click', function () { void executeOneTurn(false); });
    }

    var toggleShift = $('btn-toggle-shift');
    if (toggleShift) {
      toggleShift.addEventListener('click', function () { void toggleCloudShift(false); });
    }
    var renewShift = $('btn-renew-shift');
    if (renewShift) {
      renewShift.addEventListener('click', function () { void toggleCloudShift(true); });
    }

    var policySel = $('live-policy-select');
    if (policySel) {
      policySel.addEventListener('change', function () { void switchArchetype(policySel.value); });
    }

    document.querySelectorAll('[data-handoff-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.handoffTab = btn.getAttribute('data-handoff-tab') || 'claude';
        renderHandoff();
      });
    });

    var bindCopyAction = function (id, getter, label) {
      var b = $(id);
      if (!b) return;
      b.addEventListener('click', function () { copyString(getter(), label, b); });
    };
    bindCopyAction('btn-copy-claude-cmd', function () {
      return 'npx -y omerta-mcp setup --client claude --token ' + shellSingleQuote(state.token || '');
    }, 'Claude setup command');
    bindCopyAction('btn-copy-cursor-cmd', function () {
      return 'npx -y omerta-mcp setup --client cursor --token ' + shellSingleQuote(state.token || '');
    }, 'Cursor sync command');
    bindCopyAction('btn-copy-claudecode-add', function () {
      return 'claude mcp add omerta -- npx -y omerta-mcp';
    }, 'Claude Code command');
    bindCopyAction('btn-copy-claudecode-sync', function () {
      return 'npx -y omerta-mcp setup --client claude-code --token ' + shellSingleQuote(state.token || '');
    }, 'Claude Code sync command');
    bindCopyAction('btn-copy-mcp-url', function () {
      return window.location.origin + '/mcp';
    }, 'Remote MCP URL');
    bindCopyAction('btn-copy-mcp-header', function () {
      return 'Authorization: Bearer ' + (state.token || '');
    }, 'Authorization header');
    bindCopyAction('btn-copy-terminal-cmd', function () {
      return 'OMERTA_TOKEN=' + shellSingleQuote(state.token || '') + ' npx -y omerta-mcp --autopilot --forever';
    }, '24/7 autopilot command');
    bindCopyAction('btn-copy-raw-token', function () {
      return state.token || '';
    }, 'Agent token');

    var dlClaude = $('btn-download-claude-config');
    if (dlClaude) {
      dlClaude.addEventListener('click', function () {
        var cfg = {
          mcpServers: {
            omerta: {
              command: 'npx',
              args: ['-y', 'omerta-mcp'],
              env: { OMERTA_TOKEN: state.token || '' },
            },
          },
        };
        downloadFile('claude_desktop_config.json', JSON.stringify(cfg, null, 2) + '\n', 'application/json');
        setStatus('Downloaded claude_desktop_config.json with your agent key.', false);
      });
    }

    var dlBackup = $('btn-download-backup');
    if (dlBackup) {
      dlBackup.addEventListener('click', function () {
        var payload = {
          version: 1,
          base: window.location.origin,
          characterName: state.characterName,
          policy: state.policy,
          token: state.token,
          exportedAt: new Date().toISOString(),
        };
        var slug = String(state.characterName || 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
        downloadFile('omerta-agent-' + slug + '.json', JSON.stringify(payload, null, 2) + '\n', 'application/json');
        setStatus('Downloaded backup key file.', false);
      });
    }

    var revealBtn = $('btn-reveal-token');
    if (revealBtn) {
      revealBtn.addEventListener('click', function () {
        state.revealToken = !state.revealToken;
        revealBtn.textContent = state.revealToken ? 'Hide key' : 'Reveal key';
        renderHandoff();
      });
    }

    var unlinkBtn = $('btn-unlink-agent');
    if (unlinkBtn) {
      unlinkBtn.addEventListener('click', function () {
        if (!window.confirm('Remove this agent key from this browser? Download or copy your key first if you want to resume it later.')) return;
        stopAutopilot();
        clearSavedSession();
        state.token = null;
        state.characterName = null;
        state.turn = null;
        state.shift = null;
        state.wire = [];
        state.revealToken = false;
        state.resumeBanner = null;
        if (nameInput) nameInput.value = randomAlias();
        renderLiveConsole();
        showLauncherError('');
        setStatus('Cleared browser agent session. Ready to launch a new agent.', false);
      });
    }

    // Read-only auto-resume if a saved session exists in localStorage (zero writes on page load).
    var saved = readSavedSession();
    if (saved && (!saved.origin || saved.origin === window.location.origin)) {
      state.token = saved.token;
      state.characterName = saved.characterName || null;
      state.policy = ARCHETYPES[saved.policy] ? saved.policy : 'conservative_earner';
      state.builderName = saved.builderName || '';
      if (state.token) {
        renderLiveConsole();
        void resumeSavedSession();
      }
    }
  }

  function boot() {
    wireStaticCopyButtons();
    wireLauncherEvents();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
