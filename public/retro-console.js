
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
    return { render, afterRender: render };
  };
}());
