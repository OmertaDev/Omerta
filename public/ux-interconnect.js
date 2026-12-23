/* Shared interconnection HUD & lineage helpers for Editorial Noir and Retro Console. */
(function () {
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildSignalItems(me, scope) {
    if (!me || typeof me !== 'object') return [];
    const items = [];
    const sig = me.districtSignals || {};
    const aura = sig.racketAura;
    if (aura && aura.active) {
      const auraScopes = {
        chop_shop: ['all', 'garage', 'streets'],
        counterfeiting: ['all', 'garage', 'empire'],
        protection: ['all', 'garage', 'streets'],
        loansharking: ['all', 'market', 'streets'],
        smuggling: ['all', 'port', 'streets'],
        numbers: ['all', 'streets'],
      };
      const match = auraScopes[aura.kind] || ['all'];
      if (!scope || scope === 'all' || match.includes(scope)) {
        items.push({
          tone: 'good',
          tag: `${aura.name} T${aura.tier || 1} Aura`,
          detail: aura.effect || 'Active family racket aura',
        });
      }
    }
    const pulses = Array.isArray(sig.pulses) ? sig.pulses : [];
    for (const p of pulses) {
      const pulseScopes = {
        contraband_surge: ['all', 'kitchen', 'streets'],
        freight_surge: ['all', 'empire', 'streets'],
        drug_surge: ['all', 'streets', 'kitchen'],
      };
      const match = pulseScopes[p.id] || ['all'];
      if (!scope || scope === 'all' || match.includes(scope)) {
        items.push({
          tone: 'warn',
          tag: p.label || 'District Pulse',
          detail: p.effect || '',
        });
      }
    }
    const eb = me.estateBonuses || {};
    if ((scope === 'kitchen' || scope === 'all') && Number(eb.kitchenAndSpeakeasyMult || 1) > 1) {
      items.push({
        tone: 'good',
        tag: 'Estate Wine Cellar',
        detail: `+${Math.round((Number(eb.kitchenAndSpeakeasyMult) - 1) * 100)}% Kitchen batch yield`,
      });
    }
    if ((scope === 'garage' || scope === 'all') && Number(eb.racePowerMult || 1) > 1) {
      items.push({
        tone: 'good',
        tag: 'Estate Show Garage',
        detail: `+${Math.round((Number(eb.racePowerMult) - 1) * 100)}% Street Race power`,
      });
    }
    if ((scope === 'empire' || scope === 'all') && Number(eb.scrutinyCutMult || 1) < 1) {
      items.push({
        tone: 'good',
        tag: 'Estate Grounds',
        detail: `-${Math.round((1 - Number(eb.scrutinyCutMult)) * 100)}% Front scrutiny accrual`,
      });
    }
    if ((scope === 'streets' || scope === 'all') && Number(eb.defenseCombatMult || 1) > 1) {
      items.push({
        tone: 'good',
        tag: 'Estate House Capo',
        detail: `+${Math.round((Number(eb.defenseCombatMult) - 1) * 100)}% Combat defense BTK`,
      });
    }
    if ((scope === 'market' || scope === 'all') && Number(eb.marketPrestigeMult || 1) > 1) {
      items.push({
        tone: 'good',
        tag: 'Estate Gallery',
        detail: `-${Math.round((1 - 1 / Number(eb.marketPrestigeMult)) * 100)}% Market listing fee & +${Math.round((Number(eb.marketPrestigeMult) - 1) * 100)}% Auction prestige`,
      });
    }
    return items;
  }

  function renderSignalBanner(me, scope) {
    const items = buildSignalItems(me, scope || 'all');
    if (!items.length) return '';
    const chips = items.map((it) =>
      `<span class="chip ${it.tone === 'warn' ? 'warn' : 'good'}" title="${escHtml(it.detail)}">${escHtml(it.tag)}${it.detail ? ` · ${escHtml(it.detail)}` : ''}</span>`,
    ).join(' ');
    return `<div class="card interconnect-signal-strip" style="margin:6px 0 10px;padding:8px 12px;border-color:var(--gold)"><div class="d" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="color:var(--gold);font-size:11px;letter-spacing:.04em;text-transform:uppercase">Active City Bridges</b> ${chips}</div></div>`;
  }

  function renderLineageLine(item) {
    if (!item || typeof item !== 'object') return '';
    const src = Array.isArray(item.sources) && item.sources.length ? item.sources.slice(0, 4).join(', ') : '';
    const use = Array.isArray(item.uses) && item.uses.length ? item.uses.slice(0, 4).join(', ') : '';
    if (!src && !use) return '';
    const parts = [];
    if (src) parts.push(`Sources: ${escHtml(src)}`);
    if (use) parts.push(`Uses: ${escHtml(use)}`);
    return `<div class="d desk-lineage" style="font-size:11px;margin-top:2px;opacity:.85">${parts.join(' · ')}</div>`;
  }

  function buildSignalSummary(me, scope) {
    return buildSignalItems(me, scope || 'all').map((it) => `${it.tag}: ${it.detail}`);
  }

  window.OmertaInterconnect = Object.freeze({
    buildSignalItems,
    buildSignalSummary,
    renderSignalBanner,
    renderLineageLine,
  });
}());
