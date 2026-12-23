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
    const crown = me.dynastyCrown;
    if (crown && Number(crown.tier || 0) > 0 && crown.perks) {
      const p = crown.perks;
      const parts = [];
      if (Number(p.extraMarketSlots || 0) > 0 && (scope === 'market' || scope === 'all')) parts.push(`+${p.extraMarketSlots} Market slots`);
      if (Number(p.upkeepDiscountMult || 1) < 1 && (scope === 'empire' || scope === 'all')) parts.push(`-${Math.round((1 - Number(p.upkeepDiscountMult)) * 100)}% Front upkeep`);
      if (Number(p.commissionVoteBonus || 0) > 0 && scope === 'all') parts.push(`+${p.commissionVoteBonus} Commission vote`);
      if (Number(p.heirloomPatinaBonus || 0) > 0 && (scope === 'streets' || scope === 'all')) parts.push(`+${Math.round(Number(p.heirloomPatinaBonus) * 1000) / 10}% Heirloom gun`);
      if (parts.length) {
        items.push({
          tone: 'good',
          tag: `Dynasty Crown T${crown.tier}`,
          detail: parts.join(' · '),
        });
      }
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

  function buildPoliticsSummary(com, ord, refb) {
    const out = [];
    const dec = com && com.decree ? (com.decree.name || com.decree.id) : null;
    out.push(`Decree: ${dec || 'None in force'}`);
    const activeOrd = ord && ord.active ? (ord.active.name || ord.active.id) : null;
    out.push(`Ordinance: ${activeOrd || 'None in force'}`);
    const activeRefs = Array.isArray(refb?.activeEffects?.activeProposalIds) ? refb.activeEffects.activeProposalIds : [];
    const openCount = Array.isArray(refb?.proposals) ? refb.proposals.length : 0;
    out.push(`Referendum: ${activeRefs.length ? `${activeRefs.length} active` : (openCount ? `${openCount} on ballot (${refb?.daysLeft ?? '—'}d left)` : 'Quiet')}`);
    return out;
  }

  function renderPoliticsStrip(com, ord, refb, sov) {
    const dec = com && com.decree ? (com.decree.name || com.decree.id) : 'None';
    const activeOrd = ord && ord.active ? (ord.active.name || ord.active.id) : 'None';
    const breached = Array.isArray(sov?.structures) ? sov.structures.filter((s) => s.breached) : [];
    const proposals = Array.isArray(refb?.proposals) ? refb.proposals : [];
    const chips = [
      `<span class="chip ${com?.decree ? 'good' : ''}">Decree: ${escHtml(dec)}</span>`,
      `<span class="chip ${ord?.active ? 'good' : ''}">Ordinance: ${escHtml(activeOrd)}</span>`,
      `<span class="chip ${proposals.length ? 'warn' : ''}">Referendum Cycle ${escHtml(refb?.cycle ?? '—')} · ${escHtml(refb?.daysLeft ?? '—')}d left</span>`,
    ];
    for (const s of breached) {
      chips.push(`<span class="chip bad">WAR BREACH: ${escHtml(s.district)} (${Math.ceil(Number(s.breachSeconds || 0) / 60)}m)</span>`);
    }
    const refRows = proposals.map((p) => {
      const voted = p.myVote ? `<span class="chip good">voted ${escHtml(String(p.myVote).toUpperCase())}</span>` : '';
      return `<div class="d" style="margin-top:5px;display:flex;flex-wrap:wrap;gap:6px;align-items:center">`
        + `<b>${escHtml(p.title || p.id)}</b>`
        + `<span style="opacity:.8">(${Number(p.yes || 0)} YES / ${Number(p.no || 0)} NO · ${Number(p.yesPct || 0)}%)</span>`
        + `${voted}`
        + `<button class="act" data-refvote="${escHtml(p.id)}" data-refchoice="yes">vote YES</button>`
        + `<button class="act" data-refvote="${escHtml(p.id)}" data-refchoice="no">vote NO</button>`
        + `</div>`;
    }).join('');
    return `<div class="card city-politics-desk" style="margin:0 0 8px;border-color:var(--gold)">`
      + `<div class="d" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="color:var(--gold);font-size:11px;letter-spacing:.04em;text-transform:uppercase">City Politics Desk</b> ${chips.join(' ')}</div>`
      + `${refRows ? `<div style="margin-top:6px;border-top:1px solid rgba(255,255,255,.08);padding-top:4px"><div class="d" style="font-size:11px;opacity:.8">Open City Referendum Ballots (all living accounts · quorum ${Number(refb?.minQuorum || 3)}):</div>${refRows}</div>` : ''}`
      + `</div>`;
  }

  window.OmertaInterconnect = Object.freeze({
    buildSignalItems,
    buildSignalSummary,
    buildPoliticsSummary,
    renderSignalBanner,
    renderPoliticsStrip,
    renderLineageLine,
  });
}());
