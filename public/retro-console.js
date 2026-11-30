
/* Presentation only. Reads the existing screen list and uses the existing navigation callback. */
(function () {
  'use strict';
  window.createOmertaRetroConsole = function ({ getState, navigate, confirmWalk, travel, loadScript }) {
    if (new URLSearchParams(location.search).get('ui') !== 'retro') return { render() {} };
    const root = document.documentElement;
    root.dataset.omertaSkin = 'retro';
    const groups = {
      start: 'Character', profile: 'Character', life: 'Character', estate: 'Character',
      streets: 'Streets', pvp: 'Streets', law: 'Streets', pen: 'Streets', wire: 'Streets',
      map: 'City', city: 'City', world: 'City', deeds: 'City', discover: 'City', desk: 'City', fieldwork: 'City',
      family: 'Family', crew: 'Family', scores: 'Family',
      kitchen: 'Enterprise', empire: 'Enterprise', business: 'Enterprise', market: 'Enterprise', garage: 'Enterprise',
      port: 'Enterprise', loans: 'Enterprise', portfolio: 'Enterprise', store: 'Enterprise',
      speakeasy: 'Venues', boxing: 'Venues', races: 'Venues', stable: 'Venues', den: 'Venues',
      deck: 'Tools',
    };
    let directory, nav, buttons = new Map(), signature = '';
    function openScreen(id) {
      directory.open = false;
      navigate(id);
      directory.querySelector('summary')?.focus?.();
    }
    function atlas(tab, districts) {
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
        key.textContent = d.name;
        key.dataset.atlasDistrict = d.id;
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

    let walking = false, walkPanel, walkHost, walkStatus, walkRetry, walkScene, walkDistrict;
    let walkActor = '', walkLoad, walkEpoch = 0, walkBusy = false, walkRecovery = null, walkArrival = null, walkPending = null, walkDistricts = [];
    const actorKey = state => state?.me?.id ? [state.me.accountId, state.me.id, state.me.generation].join(':') : '';

    const walkStorageKey = owner => 'omerta.walk.pending:' + owner;
    const walkLifetime = 20 * 60 * 60 * 1000; // below the server's 24-hour completed-key retention
    function saveWalkPending(owner, pending) {
      try { sessionStorage.setItem(walkStorageKey(owner), JSON.stringify(pending)); } catch { /* current session still recovers */ }
    }
    function clearWalkPending(owner) {
      const storedKey = walkPending?.key;
      try {
        const key = walkStorageKey(owner);
        if (!storedKey || JSON.parse(sessionStorage.getItem(key) || 'null')?.key === storedKey) sessionStorage.removeItem(key);
      } catch { /* storage unavailable */ }
      walkRecovery = walkPending = null;
    }
    function readWalkPending(owner, districts) {
      try {
        const value = JSON.parse(sessionStorage.getItem(walkStorageKey(owner)) || 'null');
        const point = p => p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 8000 && Math.abs(p.y) < 8000;
        if (!value || value.owner !== owner || !/^[0-9a-f-]{36}$/i.test(value.key)
          || !Number.isSafeInteger(value.at) || Date.now() < value.at || Date.now() - value.at >= walkLifetime
          || value.origin === value.target || !districts.some(d => d.id === value.origin) || !districts.some(d => d.id === value.target)
          || !point(value.position) || !point(value.pose)) return null;
        return value;
      } catch { return null; }
    }
    function receiptForWalk(pending, receipt) {
      if (actorKey(getState()) !== pending.owner || walkPending?.key !== pending.key) return;
      const selected = walkDistricts.find(d => d.id === pending.target);
      if (receipt.state === 'success' && getState().me?.loc === pending.target) {
        walkArrival = { district: pending.target, position: pending.position };
        clearWalkPending(pending.owner);
        showWalkReceipt('Arrived in ' + (selected?.name || pending.target) + '.');
      } else if (receipt.recovery?.sameKey || receipt.state === 'success') {
        walkRecovery = () => retryWalk(pending);
        showWalkReceipt('Fare not confirmed. Recover this crossing before trying another.');
      } else {
        clearWalkPending(pending.owner);
        showWalkReceipt(receipt.summary);
      }
      if (!walkBusy) mountWalk();
    }
    function retryWalk(pending) {
      const same = () => actorKey(getState()) === pending.owner && walkPending?.key === pending.key
        && Date.now() >= pending.at && Date.now() - pending.at < walkLifetime;
      if (!same()) {
        if (actorKey(getState()) === pending.owner) {
          clearWalkPending(pending.owner);
          showWalkReceipt('That recovery has expired. Check your current district before trying another crossing.');
        }
        return;
      }
      return travel(pending.target, {
        idempotencyKey: pending.key, beforeDispatch: same, retryBeforeDispatch: same,
        isCurrent: () => actorKey(getState()) === pending.owner,
        onReceipt: receipt => receiptForWalk(pending, receipt),
      });
    }

    function stopWalk() {
      walking = false;
      walkEpoch++;
      walkScene?.destroy();
      walkScene = walkDistrict = null;
      walkPanel?.remove();
    }
    function syncWalkActor() {
      const key = actorKey(getState());
      if (key !== walkActor) {
        stopWalk();
        walkActor = key;
        walkBusy = false;
        walkRecovery = walkArrival = walkPending = null;
      }
      return key;
    }
    function showWalkReceipt(text) {
      if (walkStatus) walkStatus.textContent = text;
      if (walkRetry) walkRetry.hidden = !walkRecovery;
      walkScene?.update({ worldRecovery: !!walkRecovery });
    }
    function mountWalk() {
      if (!walking || !walkPanel?.isConnected || !window.OmertaCityScene || !window.CityWorldLayout) return;
      const { me, rules } = getState();
      const district = walkDistricts.find(d => d.id === (walkPending ? walkPending.origin : me?.loc));
      const layout = window.CityWorldLayout;
      if (!district || !layout.getDistrict(district.id)) { showWalkReceipt('Your district could not be loaded.'); return; }
      if (walkScene && (walkDistrict === district.id || walkBusy || walkRecovery)) return;
      walkScene?.destroy();
      walkHost.replaceChildren();
      const arrival = walkArrival?.district === district.id ? walkArrival.position : null;
      const base = layout.getDistrict(district.id).origin;
      walkDistrict = district.id;
      const epoch = ++walkEpoch, owner = walkActor;
      walkScene = window.OmertaCityScene.mount(walkHost, {
        character: me, district, rules, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        worldScopeKey: owner, worldRecovery: !!walkRecovery,
        position: walkPending?.pose || (arrival ? { x: arrival.x - base.x, y: arrival.y - base.y, facing: arrival.facing } : undefined),
        onWorldTravel: (id, ctx) => crossWalk(id, ctx, owner, epoch, district.id),
        onNavigate: id => { if (Object.hasOwn((getState() || {}).tabs || {}, id)) navigate(id); },
      });
    }
    async function crossWalk(id, ctx, owner, epoch, origin) {
      const ignored = { ignored: true, code: 499 };
      const state = getState();
      const fare = state.rules?.travelCost;
      const selected = walkDistricts.find(d => d.id === id);
      const position = ctx?.worldPosition;
      const sameActor = () => actorKey(getState()) === owner;
      const current = () => sameActor() && walking && walkEpoch === epoch && getState().currentTab === 'map'
        && getState().me?.loc === origin && getState().rules?.travelCost === fare && ctx.isCurrent();
      if (walkBusy || walkRecovery || !selected || id === origin || !Number.isFinite(fare) || fare < 0 ||
          window.CityWorldLayout.regionAt(position)?.id !== id || !current()) return ignored;
      const canPay = () => Number(getState().me?.cash) >= fare && Number(getState().me?.jailSeconds || 0) <= 0;
      if (!canPay()) {
        const message = Number(state.me.jailSeconds) > 0 ? 'No travel from lockup.' : 'You cannot cover the fare.';
        showWalkReceipt(message);
        return { ...ignored, body: { message } };
      }
      walkBusy = true;
      try {
        const allowed = await confirmWalk('Ride to ' + selected.name + '?',
          'Crossing changes your district only after the server confirms the $' + fare + ' fare.',
          { yes: 'Pay $' + fare, no: 'Stay here' });
        if (!allowed || !current() || !canPay()) return ignored;
        const pending = { owner, origin, target: id, key: crypto.randomUUID(), at: Date.now(),
          position, pose: walkScene?.getState()?.position };
        walkPending = pending;
        showWalkReceipt('Waiting for the city ledger.');
        const result = await travel(id, {
          idempotencyKey: pending.key,
          beforeDispatch: () => {
            if (!current() || !canPay()) return false;
            saveWalkPending(owner, pending);
            return true;
          },
          retryBeforeDispatch: sameActor, isCurrent: sameActor,
          onReceipt: receipt => receiptForWalk(pending, receipt),
        });
        if (sameActor() && (result?.ignored || result?.code === 429)) clearWalkPending(owner);

        if (result?.code === 429) showWalkReceipt('Finish your current move before trying to cross.');
        return result?.code >= 400 ? { ...result, ignored: true } : result;
      } finally {
        if (sameActor()) { walkBusy = false; mountWalk(); }
      }
    }
    function walk(tab, districts) {
      const owner = syncWalkActor();
      if (!owner || !districts.some(d => d.id === getState().me?.loc)) return;
      walkDistricts = districts;
      if (!walkPending) {
        const pending = readWalkPending(owner, districts);
        if (pending) { walkPending = pending; walkRecovery = () => retryWalk(pending); }
      }
      const launcher = document.createElement('button');
      launcher.className = 'act';
      launcher.type = 'button';
      launcher.textContent = 'Walk the city';
      launcher.setAttribute('aria-expanded', String(walking));
      tab.prepend(launcher);
      if (walking && walkPanel) {
        if (!walkPanel.isConnected) tab.before(walkPanel);
        mountWalk();
      }
      launcher.addEventListener('click', async () => {
        if (walking || syncWalkActor() !== owner || getState().currentTab !== 'map') return;
        walking = true;
        launcher.setAttribute('aria-expanded', 'true');
        const panel = walkPanel = document.createElement('section');
        panel.setAttribute('aria-label', 'City walk');
        panel.className = 'retro-city-walk';
        const close = document.createElement('button');
        close.className = 'act';
        close.type = 'button';
        close.textContent = 'Close city walk';
        close.addEventListener('click', () => {
          stopWalk();
          const next = tab.querySelector('[data-retro-walk-launcher]');
          next?.setAttribute('aria-expanded', 'false');
          next?.focus();
        });
        walkStatus = document.createElement('p');
        walkStatus.setAttribute('role', 'status');
        walkStatus.textContent = 'Opening the city streets…';
        walkRetry = document.createElement('button');
        walkRetry.type = 'button';
        walkRetry.className = 'act';
        walkRetry.textContent = 'Recover the same crossing';
        walkRetry.hidden = !walkRecovery;
        walkRetry.addEventListener('click', async () => {
          if (!walkRecovery || walkBusy || syncWalkActor() !== owner) return;
          walkBusy = true;
          walkRetry.disabled = true;
          try { await walkRecovery(); }
          finally {
            if (actorKey(getState()) === owner) {
              walkBusy = false;
              walkRetry.disabled = false;
              mountWalk();
            }
          }
        });
        walkHost = document.createElement('div');
        panel.append(close, walkStatus, walkRetry, walkHost);
        tab.before(panel);
        close.focus();
        if (!document.querySelector('link[data-retro-walk-style]')) {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = '/city-scene.css?v=20261130';
          link.dataset.retroWalkStyle = '';
          document.head.append(link);
        }
        try {
          if (!walkLoad) walkLoad = loadScript('/city-world-layout.js?v=20261130', () => !!window.CityWorldLayout)
            .then(() => loadScript('/vendor/phaser.js', () => !!window.Phaser))
            .then(() => loadScript('/city-scene.js?v=20261130', () => !!window.OmertaCityScene))
            .catch(error => { walkLoad = null; throw error; });
          await walkLoad;
          if (!walking || panel !== walkPanel || syncWalkActor() !== owner) return;
          showWalkReceipt(walkRecovery ? 'Fare not confirmed. Recover the same crossing.' : '');
          mountWalk();
        } catch {
          if (walking && panel === walkPanel) showWalkReceipt('The city walk could not load. Close it and try again.');
        }
      });
      launcher.dataset.retroWalkLauncher = '';
    }

    function render() {
      const { me, currentTab, tabs } = getState() || {};
      const screen = document.getElementById('screen-main');
      const top = document.getElementById('top');
      if (!top || !screen) return;
      syncWalkActor(); if (walking && currentTab !== 'map') stopWalk();
      if (!me || !tabs) {
        delete screen.dataset.retroSurface;
        if (directory) { directory.open = false; directory.hidden = true; }
        return;
      }
      screen.dataset.retroSurface = currentTab || 'start';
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
      }
      directory.hidden = false;
      const next = JSON.stringify(Object.entries(tabs));
      if (next !== signature) {
        signature = next;
        nav.textContent = '';
        buttons = new Map();
        let previous, section;
        // Keep the canonical screen order as a fallback for any newly added or translated screen.
        for (const [id, label] of Object.entries(tabs)) {
          const group = groups[id] || 'Other';
          if (group !== previous) {
            previous = group;
            section = document.createElement('div');
            const heading = document.createElement('div');
            heading.className = 'retro-directory-group';
            heading.textContent = group;
            section.append(heading);
            nav.append(section);
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.retroTab = id;
          button.textContent = label;
          button.addEventListener('click', () => openScreen(id));
          buttons.set(id, button);
          section.append(button);
        }
      }
      for (const [id, button] of buttons) {
        if (id === currentTab) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
      }
    }
    return { render, afterRender: render, family, atlas, walk };
  };
}());
