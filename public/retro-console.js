
/* Presentation only. Reads the existing screen list and uses the existing navigation callback. */
(function () {
  'use strict';
  window.createOmertaRetroConsole = function ({ getState, navigate }) {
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

    function streets(tab, me) {
      const jobs = tab?.querySelector('.noir-job-card');
      if (!jobs || !me) return;
      let panel = tab.querySelector('.retro-street-wire');
      if (!panel) {
        panel = document.createElement('section');
        panel.className = 'retro-street-wire';
        panel.setAttribute('aria-labelledby', 'retro-street-wire-title');
        panel.innerHTML = '<div class="retro-street-live"><div><p>THE STREETS / JOB DESK</p><h2 id="retro-street-wire-title">Street Wire</h2></div>'
          + '<dl><div><dt>Nerve</dt><dd data-retro-street-nerve></dd></div><div><dt>Heat</dt><dd data-retro-street-heat></dd></div></dl></div>';
        const controls = document.createElement('nav');
        controls.setAttribute('aria-label', 'Street boards');
        for (const [label, id] of [['Street Jobs', null], ['Daily Work', 'streets-daily'], ['Training', 'streets-train'], ['Freight', 'streets-goods']]) {
          const target = id ? tab.querySelector('[data-sect="' + id + '"]') : jobs;
          const focus = id ? target?.querySelector('summary') : target;
          if (!target || !focus) continue;
          if (!id) focus.tabIndex = -1;
          const key = document.createElement('button');
          key.type = 'button';
          key.textContent = label;
          key.addEventListener('click', () => {
            if (!focus.isConnected) return;
            if (id) target.open = true;
            focus.focus({ preventScroll: true });
            focus.scrollIntoView({ block: 'start' });
          });
          controls.append(key);
        }
        panel.append(controls);
        tab.prepend(panel);
      }
      const value = number => Number.isFinite(number) ? String(number) : '—';
      panel.querySelector('[data-retro-street-nerve]').textContent = value(me.nerve) + ' / ' + value(me.maxNerve);
      panel.querySelector('[data-retro-street-heat]').textContent = value(me.heat);
    }


    function firstWeek(tab) {
      const dossier = tab?.querySelector('.start-first-week');
      if (!dossier || dossier.dataset.retroFirstWeek) return;
      dossier.dataset.retroFirstWeek = 'dossier';
      const entry = dossier.querySelector('.start-next-card [data-obgo="ob_crime"]');
      if (!entry) return;
      const strip = document.createElement('ol');
      strip.className = 'retro-first-job-steps';
      strip.setAttribute('aria-label', 'Your first street job');
      for (const label of ['Pick a job', 'Play the lock', 'Check the result']) {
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

    function render() {
      const { me, currentTab, tabs } = getState() || {};
      const screen = document.getElementById('screen-main');
      const top = document.getElementById('top');
      if (!top || !screen) return;
      if (!me || !tabs) {
        delete screen.dataset.retroSurface;
        if (directory) { directory.open = false; directory.hidden = true; }
        return;
      }
      screen.dataset.retroSurface = currentTab || 'start';
      if (currentTab === 'streets') streets(document.getElementById('tab-streets'), me);
      if (currentTab === 'start') firstWeek(document.getElementById('tab-start'));
      if (currentTab === 'profile') profile(document.getElementById('tab-profile'), me);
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
    return { render, afterRender: render, family, atlas, profile };
  };
}());
