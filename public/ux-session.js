// "The city sleeps" — graceful end-of-session recap when energy & nerve are spent (Track B6).
(() => {
  const STORE_KEY = 'omerta_session_recap_v1';
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const emptyRecap = (scope = '') => ({ scope, cash: 0, rep: 0, crates: 0, actions: 0, dismissedAt: 0 });
  const keyFor = (scope) => (scope ? `${STORE_KEY}:${scope}` : STORE_KEY);
  const load = (scope = '') => {
    try {
      const raw = JSON.parse(sessionStorage.getItem(keyFor(scope)) || 'null');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return {
          scope,
          cash: num(raw.cash),
          rep: num(raw.rep),
          crates: num(raw.crates),
          actions: Math.floor(num(raw.actions)),
          dismissedAt: num(raw.dismissedAt),
        };
      }
    } catch { /* ignore */ }
    return emptyRecap(scope);
  };
  const save = (st) => {
    try { sessionStorage.setItem(keyFor(st.scope), JSON.stringify(st)); } catch { /* ignore */ }
  };
  const scopeOf = (st) => {
    const me = st?.me;
    const acctId = st?.account?.id ?? st?.accountId ?? me?.accountId ?? me?.account_id ?? '';
    const charId = me?.id ?? '';
    return (acctId || charId) ? `${acctId}:${charId}` : '';
  };
  function create({ getState, navigate }) {
    let recap = emptyRecap('');
    let cardEl = null;

    function syncScope() {
      const st = typeof getState === 'function' ? getState() : {};
      const scope = scopeOf(st);
      if (!scope) {
        if (recap.scope) recap = emptyRecap('');
        if (cardEl) { cardEl.remove(); cardEl = null; }
      } else if (recap.scope !== scope) {
        if (!recap.scope && recap.actions > 0) {
          recap = { ...recap, scope };
          save(recap);
        } else {
          recap = load(scope);
          if (cardEl) { cardEl.remove(); cardEl = null; }
        }
      }
      return st;
    }

    function recordOutcome(body) {
      if (!body || typeof body !== 'object') return;
      syncScope();
      const take = num(body.take || body.pay || body.cash || 0);
      const rep = num(body.rep || 0);
      const crates = num(body.crates || 0);
      if (take > 0 || rep > 0 || crates > 0) {
        recap.cash += take;
        recap.rep += rep;
        recap.crates += crates;
        recap.actions += 1;
        save(recap);
      }
    }

    function nextComeback(me) {
      if (!me) return { label: 'Energy & nerve refill at 3/min', tab: 'start' };
      if (me.batch && Number(me.batch.readySeconds || 0) > 0) {
        return { label: `Kitchen batch ready in ${Math.ceil(me.batch.readySeconds / 60)}m`, tab: 'kitchen' };
      }
      if (Number(me.heistSeconds || 0) > 0) {
        return { label: `Next big score opens in ${Math.ceil(me.heistSeconds / 60)}m`, tab: 'scores' };
      }
      return { label: 'Lay low to bank Rested Respect (2× on your next run)', tab: 'streets' };
    }

    function maybeRender() {
      const st = syncScope();
      const me = st?.me;
      if (!me) {
        if (cardEl) { cardEl.remove(); cardEl = null; }
        return;
      }
      const energy = Number(me.energy ?? 100);
      const nerve = Number(me.nerve ?? 100);
      const exhausted = energy < 5 && nerve < 2 && recap.actions > 0;
      if (!exhausted) {
        if (cardEl) { cardEl.remove(); cardEl = null; }
        return;
      }
      if (Date.now() - Number(recap.dismissedAt || 0) < 5 * 60 * 1000) return;
      const host = document.querySelector('#coachwrap') || document.querySelector('#tabbodies');
      if (!host) return;
      const next = nextComeback(me);
      if (!cardEl) {
        cardEl = document.createElement('div');
        cardEl.id = 'ux-city-sleeps';
        cardEl.className = 'card';
        cardEl.style.cssText = 'margin:10px 0;border-color:var(--gold);background:rgba(16,15,20,.92)';
      }
      if (!cardEl.isConnected || cardEl.parentElement !== host) {
        host.prepend(cardEl);
      }
      cardEl.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <span class="t">🌙 The City Sleeps</span>
        <button type="button" class="act" data-sleeps-close>Dismiss</button>
      </div>
      <div class="d" style="margin-top:6px">This run: <b>$${Math.floor(num(recap.cash)).toLocaleString('en-US')}</b> · <b>+${Math.floor(num(recap.rep))}</b> respect${num(recap.crates) ? ` · <b>${esc(Math.floor(num(recap.crates)))}</b> crates` : ''} (${esc(Math.floor(num(recap.actions)))} ops).</div>
      <div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="d">Next up: ${esc(next.label)}</span>
        <button type="button" class="act prime" data-sleeps-go="${esc(next.tab)}">Open ${esc(next.tab)}</button>
      </div>`;
      const closeBtn = cardEl.querySelector('[data-sleeps-close]');
      if (closeBtn) closeBtn.onclick = () => { recap.dismissedAt = Date.now(); save(recap); cardEl?.remove(); cardEl = null; };
      const goBtn = cardEl.querySelector('[data-sleeps-go]');
      if (goBtn) goBtn.onclick = () => { if (typeof navigate === 'function') navigate(next.tab); };
    }

    const api = {
      name: 'session',
      recordOutcome,
      render: () => maybeRender(),
      onState: () => maybeRender(),
    };
    window.__omertaSession = api;
    return api;
  }
  window.createOmertaSession = create;
})();
