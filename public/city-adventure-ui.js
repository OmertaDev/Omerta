/* City 1.5 District Adventures, Tactical PvE Drills & Resident Favors UI */
(() => {
  'use strict';

  const list = (v) => (Array.isArray(v) ? v : []);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };
  const btn = (label, onBind, handler, { cls = '', disabled = false } = {}) => {
    const b = el('button', `act ${cls}`.trim(), label);
    b.type = 'button';
    b.disabled = Boolean(disabled);
    if (typeof onBind === 'function') onBind(b, 'click', handler);
    else b.addEventListener('click', handler);
    return b;
  };

  function renderActiveDrill(enc, opts) {
    const card = el('section', 'card');
    card.dataset.cityDrill = enc.id;
    const head = el('div', 'row');
    head.append(
      el('strong', '', `${enc.title} · Turn ${enc.turn}`),
      el('span', 'chip', String(enc.status || 'active').toUpperCase()),
    );
    card.append(head);
    card.append(el('p', 'd', `${enc.enemyName} (${enc.enemyRole}) — ${enc.enemy?.telegraph || 'Reading stance…'}`));
    const stats = el('div', 'row');
    stats.append(
      el('span', 'chip good', `Drill HP ${enc.player?.hp}/${enc.player?.maxHp}`),
      el('span', 'chip', `Stamina ${enc.player?.stamina}/${enc.player?.maxStamina}`),
      el('span', 'chip bad', `${enc.enemyName} HP ${enc.enemy?.hp}/${enc.enemy?.maxHp}`),
    );
    card.append(stats);
    if (list(enc.actions).length) {
      const bar = el('div', 'row');
      bar.style.marginTop = '8px';
      for (const act of list(enc.actions)) {
        bar.append(btn(act.label, opts.onBind, () => opts.onAction?.(act), {
          cls: act.body?.move === 'strike' ? 'prime' : '',
          disabled: opts.pending || act.available === false,
        }));
      }
      card.append(bar);
    }
    if (list(enc.log).length) {
      const logList = el('ul', 'd');
      logList.style.marginTop = '8px';
      for (const entry of list(enc.log).slice(-4)) {
        logList.append(el('li', '', entry.text || ''));
      }
      card.append(logList);
    }
    return card;
  }

  function render(root, opts = {}) {
    if (!root) return;
    const wrap = el('div', 'city-adventure-panel');
    const enc = opts.encounters || {};
    const idx = opts.index || {};
    const detail = opts.detail || null;

    const topBar = el('div', 'row');
    topBar.append(
      btn('Refresh district drills', opts.onBind, () => opts.onRead?.('encounters'), { disabled: opts.pending }),
      btn('Refresh resident contacts', opts.onBind, () => opts.onRead?.('opportunities'), { disabled: opts.pending }),
    );
    if (typeof opts.onCrew === 'function') {
      topBar.append(btn('Open Crew Room', opts.onBind, () => opts.onCrew(), { disabled: opts.pending }));
    }
    wrap.append(topBar);

    const drillBox = el('div');
    drillBox.style.marginTop = '10px';
    drillBox.append(el('h4', '', `District Tactical Drills (${enc.district || idx.district || 'Current district'})`));
    if (enc.active) {
      drillBox.append(renderActiveDrill(enc.active, opts));
    } else {
      if (opts.lastEncounter && opts.lastEncounter.status && opts.lastEncounter.status !== 'active') {
        const doneCard = renderActiveDrill(opts.lastEncounter, opts);
        if (typeof opts.onDismissEncounter === 'function') {
          const foot = el('div', 'row');
          foot.style.marginTop = '8px';
          foot.append(btn('Dismiss outcome', opts.onBind, () => opts.onDismissEncounter()));
          doneCard.append(foot);
        }
        drillBox.append(doneCard);
      }
      const drills = list(enc.drills);
      if (!drills.length) {
        drillBox.append(el('p', 'd', 'No district tactical drills loaded yet.'));
      } else {
        for (const d of drills) {
          const row = el('div', 'card');
          row.style.marginTop = '6px';
          row.append(
            el('strong', '', `${d.title}${d.completed ? ' · ✓ Completed' : ''}`),
            el('div', 'd', `${String(d.district || 'city').toUpperCase()} · ${d.enemyName} (${d.enemyRole}) — ${d.summary}`),
          );
          const action = list(d.actions)[0];
          if (action) {
            const bar = el('div', 'row');
            bar.style.marginTop = '6px';
            bar.append(btn(action.available ? action.label : `Travel to ${d.district} to spar`, opts.onBind, () => opts.onAction?.(action), {
              cls: action.available ? 'prime' : '',
              disabled: opts.pending || !action.available,
            }));
            row.append(bar);
          }
          drillBox.append(row);
        }
      }
    }
    wrap.append(drillBox);

    const npcBox = el('div');
    npcBox.style.marginTop = '12px';
    npcBox.append(el('h4', '', 'District Resident Contacts & Story Arcs'));
    const npcs = list(idx.npcs);
    if (!npcs.length) {
      npcBox.append(el('p', 'd', 'No resident contacts loaded for this district yet.'));
    } else {
      for (const npc of npcs) {
        const card = el('div', 'card');
        card.style.marginTop = '6px';
        card.append(
          el('strong', '', `${npc.name} · ${npc.role}`),
          el('div', 'd', `${String(npc.district || 'city').toUpperCase()} · Resident Favor ${Number(npc.favor || 0)}/3`),
        );
        const bar = el('div', 'row');
        bar.style.marginTop = '6px';
        bar.append(btn('Inspect case file', opts.onBind, () => opts.onRead?.('opportunity-detail', { npcId: npc.id, graphRef: npc.graphRef }), {
          cls: npc.inDistrict ? 'prime' : '',
          disabled: opts.pending,
        }));
        card.append(bar);
        npcBox.append(card);
      }
    }
    wrap.append(npcBox);

    if (detail?.graph) {
      const detCard = el('section', 'card');
      detCard.style.marginTop = '10px';
      detCard.append(
        el('strong', '', `${detail.graph.title} (${detail.npc?.name || 'Contact'})`),
        el('p', 'd', detail.graph.description || ''),
      );
      if (detail.projection?.nodes?.length) {
        const ul = el('ul', 'd');
        for (const n of detail.projection.nodes) {
          const li = el('li', '');
          li.append(el('span', '', `${n.title} — ${n.status}`));
          const blocked = list(n.blockedBy).map((b) => (typeof b === 'string' ? b : b?.message || b?.reason || b?.code || '')).filter(Boolean);
          if (blocked.length) {
            const note = el('div', 'd', `Blocked: ${blocked.join(' · ')}`);
            li.append(note);
          }
          const nodeActions = list(n.uiActions || n.actions);
          if (nodeActions.length) {
            const bar = el('div', 'row');
            bar.style.marginTop = '4px';
            for (const act of nodeActions) {
              bar.append(btn(act.label, opts.onBind, () => opts.onAction?.(act), {
                cls: act.available ? 'prime' : '',
                disabled: opts.pending || !act.available,
              }));
            }
            li.append(bar);
          }
          ul.append(li);
        }
        detCard.append(ul);
      }
      for (const act of list(detail.actions)) {
        detCard.append(btn(act.label, opts.onBind, () => opts.onAction?.(act), {
          cls: act.available ? 'prime' : '',
          disabled: opts.pending || !act.available,
        }));
      }
      wrap.append(detCard);
    }

    root.append(wrap);
  }

  window.CityAdventureUi = { render };
})();
