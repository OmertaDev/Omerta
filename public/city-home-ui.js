/* City 1.5 Deed Home Directory, Invitations, Custody Recovery & Activity History UI */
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

  function render(root, opts = {}) {
    if (!root) return;
    const wrap = el('div', 'city-home-panel');
    const homesBoard = opts.homes || {};
    const board = opts.board || null;
    const invs = opts.invitations || {};
    const recovery = opts.recovery || {};
    const history = opts.history || {};
    const actors = list(opts.actors);

    const nav = el('div', 'row');
    nav.append(
      btn('Refresh district homes', opts.onBind, () => opts.onRead?.('home-list'), { disabled: opts.pending }),
      btn('Invitations', opts.onBind, () => opts.onRead?.('home-invitations'), { disabled: opts.pending }),
      btn('Activity history', opts.onBind, () => opts.onRead?.('home-history'), { disabled: opts.pending }),
      btn('Custody recovery', opts.onBind, () => opts.onRead?.('home-recovery'), { disabled: opts.pending }),
    );
    wrap.append(nav);

    // 1. District homes list
    const homesSec = el('section', 'card');
    homesSec.style.marginTop = '8px';
    homesSec.append(el('strong', '', `Deed Homes in ${homesBoard.district || 'district'} (${list(homesBoard.homes).length})`));
    const homeList = list(homesBoard.homes);
    if (!homeList.length) {
      homesSec.append(el('p', 'd', 'No claimed street deed homes in this district yet.'));
    } else {
      for (const h of homeList) {
        const row = el('div', 'row');
        row.style.marginTop = '6px';
        row.append(el('span', 'd', `${h.name} (${h.ownerName})${h.activated ? ' · Active room' : ' · Unactivated'}${h.mine ? ' · Yours' : ''}`));
        row.append(btn('Inspect room', opts.onBind, () => opts.onRead?.('home-interior', { homeKey: h.key }), {
          cls: board?.home?.key === h.key ? 'prime' : '',
          disabled: opts.pending,
        }));
        homesSec.append(row);
      }
    }
    wrap.append(homesSec);

    // 2. Selected home interior
    if (board?.home) {
      const intSec = el('section', 'card');
      intSec.style.marginTop = '8px';
      intSec.append(
        el('strong', '', `${board.home.name} (${board.home.district})`),
        el('p', 'd', board.room
          ? `Furnishings: ${list(board.room.furnishings).join(', ') || 'standard'} · Layout rev ${board.room.layoutRevision}`
          : 'Room interior is not yet activated.'),
      );
      if (board.home.mine && board.room) {
        const inviteRow = el('div', 'row');
        inviteRow.style.marginTop = '6px';
        const input = el('input');
        input.type = 'text';
        input.placeholder = 'Living player name to invite';
        input.maxLength = 32;
        const humanActors = actors.filter((a) => a && !a.npc && !a.isNpc && a.id && a.name);
        let select = null;
        if (humanActors.length) {
          select = el('select');
          const blank = el('option', '', 'Pick a street player…');
          blank.value = '';
          select.append(blank);
          for (const a of humanActors.slice(0, 20)) {
            const o = el('option', '', a.name);
            o.value = a.id;
            select.append(o);
          }
          select.addEventListener('change', () => { if (select.value) input.value = ''; });
          input.addEventListener('input', () => { if (input.value.trim() && select) select.value = ''; });
          inviteRow.append(select);
        }
        inviteRow.append(input);
        inviteRow.append(btn('Invite guest', opts.onBind, () => {
          const typed = input.value.trim();
          const picked = select ? select.value : '';
          if (!typed && !picked) return;
          const payload = typed ? { guestName: typed } : { guestCharacterId: picked };
          if (board.home.key) payload.homeKey = board.home.key;
          opts.onAction?.({ method: 'POST', path: '/v1/city/home/invitations' }, payload);
        }, { cls: 'prime', disabled: opts.pending }));
        intSec.append(inviteRow);
      }
      wrap.append(intSec);
    }

    // 3. Invitations
    const invSec = el('section', 'card');
    invSec.style.marginTop = '8px';
    invSec.append(el('strong', '', 'Guest Invitations'));
    const incoming = list(invs.incoming);
    const outgoing = list(invs.outgoing);
    if (!incoming.length && !outgoing.length) {
      invSec.append(el('p', 'd', 'No incoming or outgoing deed room invitations.'));
    } else {
      for (const inv of incoming) {
        const row = el('div', 'row');
        row.style.marginTop = '6px';
        row.append(el('span', 'd', `From ${inv.hostName} · ${inv.streetName} (${inv.district}) · ${inv.status}`));
        if (inv.status === 'pending') {
          row.append(
            btn('Accept', opts.onBind, () => opts.onAction?.({ method: 'POST', path: `/v1/city/home/invitations/${encodeURIComponent(inv.id)}/respond`, body: { accept: true } }), { cls: 'prime', disabled: opts.pending }),
            btn('Decline', opts.onBind, () => opts.onAction?.({ method: 'POST', path: `/v1/city/home/invitations/${encodeURIComponent(inv.id)}/respond`, body: { accept: false } }), { disabled: opts.pending }),
          );
        }
        invSec.append(row);
      }
      for (const inv of outgoing) {
        const row = el('div', 'row');
        row.style.marginTop = '6px';
        row.append(el('span', 'd', `Invited ${inv.guestName} · ${inv.status}`));
        if (inv.status === 'pending' || inv.status === 'accepted') {
          row.append(btn('Revoke', opts.onBind, () => opts.onAction?.({ method: 'POST', path: `/v1/city/home/invitations/${encodeURIComponent(inv.id)}/respond`, body: { revoke: true } }), { disabled: opts.pending }));
        }
        invSec.append(row);
      }
    }
    wrap.append(invSec);

    // 4. Activity history & custody recovery
    const histSec = el('section', 'card');
    histSec.style.marginTop = '8px';
    histSec.append(el('strong', '', 'Hosted Briefings & Custody Recovery'));
    histSec.append(el('p', 'd', `Hosted briefings: ${list(history.hosted).length} · Completed briefings: ${list(history.solved).length}`));
    histSec.append(el('p', 'd', recovery.message || 'No archived room items require custody recovery.'));
    const recoveredItems = list(recovery.items);
    if (recoveredItems.length) {
      const itemList = el('ul', 'd');
      for (const item of recoveredItems) {
        const label = item?.title || item?.templateId || item?.id || 'Archived item';
        const state = item?.state ? ` · ${item.state}` : '';
        itemList.append(el('li', '', `${label}${state}`));
      }
      histSec.append(itemList);
    }
    const recoverableCases = list(recovery.recoverableCases);
    if (recoverableCases.length) {
      histSec.append(el('p', 'd', `Recoverable canceled cases (${recoverableCases.length}):`));
      const caseList = el('ul', 'd');
      for (const c of recoverableCases) {
        const label = c?.title || c?.graphId || c?.instanceId || 'Canceled case';
        const idPart = c?.instanceId ? ` · ${c.instanceId}` : '';
        caseList.append(el('li', '', `${label}${idPart}`));
      }
      histSec.append(caseList);
    }
    wrap.append(histSec);

    root.append(wrap);
  }

  window.CityHomeUi = { render };
})();
