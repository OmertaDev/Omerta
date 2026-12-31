/* Shared interconnection HUD & lineage helpers for Editorial Noir and Retro Console. */
(function () {
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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
    const st = sig.standing;
    if (st && Number(st.score || 0) >= 15 && st.perks && (scope === 'all' || scope === 'streets' || scope === 'empire' || scope === 'market')) {
      items.push({
        tone: 'good',
        tag: `${st.districtName || sig.district || 'District'} · ${st.tier}`,
        detail: `-${Number(st.perks.travelDiscountPct || 0)}% travel · +${Number(st.perks.heatCoolBonusPct || 0)}% heat cool`,
      });
    }
    const df = sig.deedFootprint;
    if (df && df.ownsDeed && (scope === 'all' || scope === 'empire' || scope === 'streets' || scope === 'garage')) {
      const scrPct = Math.round((1 - Number(df.scrutinyMult || 1)) * 100);
      const upkPct = Math.round((1 - Number(df.upkeepMult || 1)) * 100);
      items.push({
        tone: 'good',
        tag: `Deed Footprint Lv${Number(df.buildingLevel || 0)}`,
        detail: `-${scrPct}% front scrutiny · -${upkPct}% pad upkeep`,
      });
    }
    const hp = sig.homePrep;
    if (hp && hp.active && (scope === 'all' || scope === 'streets' || scope === 'scores')) {
      const parts = [`+${Math.round(Number(hp.crimeOddsBonus || 0.05) * 100)}% crime`, `+${Math.round(Number(hp.heistOddsBonus || 0.05) * 100)}% heist`];
      if (hp.cipherDesk) parts.push('Cipher Desk');
      if (hp.mapTable) parts.push('Map Table');
      items.push({
        tone: 'good',
        tag: 'Home Prep Active',
        detail: parts.join(' · '),
      });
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
    const sp = me.statPerks;
    if (sp && typeof sp === 'object') {
      const mParts = [];
      if (Number(sp.convoyGuardBonus || 0) > 0 && (scope === 'streets' || scope === 'market' || scope === 'all')) mParts.push(`+${sp.convoyGuardBonus} convoy def`);
      if (Number(sp.meltAmmoMult || 1) > 1 && (scope === 'garage' || scope === 'all')) mParts.push(`+${Math.round((Number(sp.meltAmmoMult) - 1) * 100)}% melt ammo`);
      if (Number(sp.frontDefenseBonus || 0) > 0 && (scope === 'empire' || scope === 'all')) mParts.push(`+${sp.frontDefenseBonus} front def`);
      if (Number(sp.brawlBtkBonus || 0) > 0 && (scope === 'streets' || scope === 'all')) mParts.push(`+${Math.round(Number(sp.brawlBtkBonus) * 100)}% combat BTK`);
      if (Number(sp.boxingCoachMult || 1) > 1 && (scope === 'streets' || scope === 'all')) mParts.push(`+${Math.round((Number(sp.boxingCoachMult) - 1) * 100)}% boxing`);
      if (mParts.length) items.push({ tone: 'good', tag: `Muscle ${sp.muscle}`, detail: mParts.join(' · ') });

      const cParts = [];
      if (Number(sp.scrutinyCutMult || 1) < 1 && (scope === 'empire' || scope === 'all')) cParts.push(`-${Math.round((1 - Number(sp.scrutinyCutMult)) * 100)}% scrutiny`);
      if (Number(sp.marketFeeCutMult || 1) < 1 && (scope === 'market' || scope === 'all')) cParts.push(`-${Math.round((1 - Number(sp.marketFeeCutMult)) * 100)}% market fee`);
      if (Number(sp.workshopDiscountMult || 1) < 1 && (scope === 'garage' || scope === 'streets' || scope === 'all')) cParts.push(`-${Math.round((1 - Number(sp.workshopDiscountMult)) * 100)}% craft cost`);
      if (Number(sp.portStealthBonus || 0) > 0 && (scope === 'port' || scope === 'all')) cParts.push(`-${Math.round(Number(sp.portStealthBonus) * 100)}% coast guard`);
      if (Number(sp.stableCraftMult || 1) > 1 && (scope === 'streets' || scope === 'all')) cParts.push(`+${Math.round((Number(sp.stableCraftMult) - 1) * 100)}% stable`);
      if (cParts.length) items.push({ tone: 'good', tag: `Cunning ${sp.cunning}`, detail: cParts.join(' · ') });

      const sParts = [];
      if (Number(sp.convoyTimeMult || 1) < 1 && (scope === 'market' || scope === 'streets' || scope === 'all')) sParts.push(`-${Math.round((1 - Number(sp.convoyTimeMult)) * 100)}% convoy time`);
      if (Number(sp.portTimeMult || 1) < 1 && (scope === 'port' || scope === 'all')) sParts.push(`-${Math.round((1 - Number(sp.portTimeMult)) * 100)}% boat time`);
      if (Number(sp.streetRaceMult || 1) > 1 && (scope === 'garage' || scope === 'streets' || scope === 'all')) sParts.push(`+${Math.round((Number(sp.streetRaceMult) - 1) * 100)}% race power`);
      if (Number(sp.heatDecayBonus || 0) > 0 && (scope === 'streets' || scope === 'all')) sParts.push(`+${Math.round(Number(sp.heatDecayBonus) * 100)}% heat cool`);
      if (Number(sp.dealHeatCutMult || 1) < 1 && (scope === 'kitchen' || scope === 'all')) sParts.push(`-${Math.round((1 - Number(sp.dealHeatCutMult)) * 100)}% deal heat`);
      if (sParts.length) items.push({ tone: 'good', tag: `Speed ${sp.speed}`, detail: sParts.join(' · ') });
    }
    const sg = me.skillGrid;
    if (sg && typeof sg === 'object') {
      if (sg.maxCoat && sg.maxCoat.name && scope === 'all') {
        items.push({ tone: 'good', tag: sg.maxCoat.name, detail: `Total L${sg.totalLevel}/${sg.maxTotalLevel} · +${Math.round((Number(sg.maxCoat.xpMult || 1) - 1) * 100)}% mastery XP` });
      }
      if (sg.equippedSeal && sg.equippedSeal.name && scope === 'all') {
        items.push({ tone: 'good', tag: sg.equippedSeal.name, detail: sg.equippedSeal.activeDesc || '' });
      }
      const triads = Array.isArray(sg.triadSynergies) ? sg.triadSynergies : [];
      for (const tr of triads) {
        const triadScopes = {
          swiss_watchmaker: ['all', 'garage', 'streets'],
          unbreakable_boss: ['all', 'empire', 'streets'],
          apex_wheelman: ['all', 'garage', 'market', 'streets'],
          iron_smuggler: ['all', 'port', 'market'],
          velvet_alchemist: ['all', 'kitchen'],
          ghost_operator: ['all', 'kitchen', 'streets'],
        };
        const match = triadScopes[tr.id] || ['all'];
        if (!scope || scope === 'all' || match.includes(scope)) {
          items.push({ tone: 'good', tag: `Triad: ${tr.name}`, detail: tr.summary || '' });
        }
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

  function renderLiveDemandStrip(opp) {
    const demand = Array.isArray(opp?.p2pDemand) ? opp.p2pDemand.slice(0, 6) : [];
    if (!demand.length) return '';
    const chips = demand.map((d) => {
      const kindLabel = d.kind === 'wg_material_order' ? 'MAT BID'
        : d.kind === 'b2b_order' ? 'B2B'
          : d.kind === 'public_favor' ? 'FAVOR'
            : d.kind === 'convoy_escort' ? 'ESCORT'
              : 'BUY ORDER';
      return `<span class="chip good" title="${escHtml(d.note || '')}">${escHtml(kindLabel)} · $${Number(d.payout || 0).toLocaleString()}${d.district ? ` (${escHtml(d.district)})` : ''}</span>`;
    }).join(' ');
    return `<div class="card live-p2p-demand-strip" style="margin:6px 0 10px;padding:8px 12px;border-color:var(--neon)"><div class="d" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="color:var(--neon);font-size:11px;letter-spacing:.04em;text-transform:uppercase">Live City Demand</b> ${chips}</div></div>`;
  }

  function renderSkillGrid(me, ms, diaryBoard) {
    const sg = (ms && ms.skillGrid) || (me && me.skillGrid);
    if (!sg || typeof sg !== 'object') return '';
    const core = Array.isArray(sg.core) ? sg.core : [];
    const trades = Array.isArray(sg.trades) ? sg.trades : [];
    const disciplines = Array.isArray(sg.disciplines) ? sg.disciplines : [];
    const msTrackById = {};
    for (const tr of (Array.isArray(ms?.tracks) ? ms.tracks : [])) msTrackById[tr.id] = tr;

    const tile = (name, valText, pct, kindTag, tooltip, goldBorder, actionsHtml) =>
      `<div class="card skill-grid-tile" title="${escHtml(tooltip)}" style="margin:0;padding:7px 8px;${goldBorder ? 'border-color:var(--gold,#c9a227);' : ''}">`
      + `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:4px">`
      + `<span style="font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(name)}</span>`
      + `<span style="font-size:11px;color:${goldBorder ? 'var(--gold,#c9a227)' : 'var(--ok)'};font-weight:700;flex-shrink:0">${escHtml(valText)}</span>`
      + `</div>`
      + `<div class="d" style="font-size:10px;opacity:.75;margin-top:2px">${escHtml(kindTag)}</div>`
      + (pct != null ? `<div class="bar" style="margin-top:4px;height:4px"><div class="fill" style="width:${Math.max(0, Math.min(100, Number(pct) || 0))}%"></div></div>` : '')
      + (actionsHtml ? `<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:3px">${actionsHtml}</div>` : '')
      + `</div>`;

    const TRAIN_TAB_OF = {
      larceny: 'streets',
      wetwork: 'pvp',
      chemistry: 'kitchen',
      wheels: 'races',
      seamanship: 'port',
      gambling: 'den',
      muscle: 'pvp',
      commerce: 'market',
      scores: 'scores',
      fists: 'boxing',
      craft: 'garage',
      empire: 'empire',
      syndicate: 'family',
      espionage: 'wire',
      stables: 'stable',
      hospitality: 'speakeasy',
    };

    const allTiles = [
      ...core.map((c) => tile(
        c.name,
        `${c.lvl}`,
        null,
        'Core Stat',
        `${c.name} ${c.lvl} — scales city-wide stat perks & Triad Synergies.`,
        c.lvl >= 50,
        '<button type="button" class="act" data-go-tab="streets" style="font-size:9.5px;padding:1px 5px">Gym →</button>',
      )),
      ...trades.map((tr) => {
        const unlocks = Array.isArray(tr.unlocks) ? tr.unlocks : [];
        const tip = [
          `${tr.name} L${tr.lvl}/${tr.max} (${Math.floor(Number(tr.xp || 0)).toLocaleString()} XP)`,
          ...unlocks.map((u) => `${u.unlocked ? '✓' : '○'} L${u.lvl} ${u.name}: ${u.desc}`),
        ].join('\n');
        const nextLine = tr.nextUnlock ? `Next L${tr.nextUnlock.lvl}: ${tr.nextUnlock.name}` : 'Mastered · L50 Seal';
        const fullTrack = msTrackById[tr.id];
        const seal = fullTrack && fullTrack.seal;
        const trainTab = TRAIN_TAB_OF[tr.id] || 'streets';
        let acts = `<button type="button" class="act" data-go-tab="${escHtml(trainTab)}" style="font-size:9.5px;padding:1px 5px">Train →</button>`;
        if (seal && seal.unlocked) {
          if (!seal.equipped) acts += `<button class="act" data-seal-equip="${escHtml(tr.id)}" style="font-size:10px;padding:1px 5px">equip seal</button>`;
          else acts += `<span class="chip good" style="font-size:9px">SEAL ON</span>`;
          if (seal.ready) acts += `<button class="act prime" data-seal-use="${escHtml(tr.id)}" style="font-size:10px;padding:1px 5px" title="${escHtml(seal.activeDesc || '')}">use seal</button>`;
        }
        return tile(tr.name, `${tr.lvl}/${tr.max}`, tr.pct, nextLine, tip, tr.lvl >= tr.max, acts);
      }),
      ...disciplines.map((d) => tile(
        d.name,
        `${d.lvl}/${d.max}`,
        d.pct,
        'Discipline',
        `${d.name} L${d.lvl}/${d.max}: ${d.desc || ''}`,
        d.lvl >= d.max,
        '<button type="button" class="act" data-go-tab="streets" style="font-size:9.5px;padding:1px 5px">Drill →</button>',
      )),
    ];

    const triads = Array.isArray(sg.triadSynergies) ? sg.triadSynergies : [];
    const diaries = Array.isArray(diaryBoard?.diaries) ? diaryBoard.diaries : [];
    const hasClaimableDiary = diaries.some((d) => (d.tiers || []).some((t) => t.claimable));
    const diaryHtml = diaries.length
      ? `<details class="card" style="margin-top:8px;border-color:${hasClaimableDiary ? 'var(--gold,#c9a227)' : 'var(--line,#333)'}" ${hasClaimableDiary ? 'open' : ''}>`
        + `<summary style="cursor:pointer;font-weight:700">District Skill Diaries (${Number(diaryBoard.completedCount || 0)}/${Number(diaryBoard.totalCount || 24)} tiers complete${hasClaimableDiary ? ' · CLAIM READY' : ''})</summary>`
        + `<div class="grid" style="margin-top:8px">${diaries.map((d) => {
          const rows = (d.tiers || []).map((t) => {
            const unmet = (t.requirements || []).filter((r) => !r.met).map((r) => `${r.name} ${r.have}/${r.need}`).join(' · ');
            const badge = t.claimed ? '<span class="chip good">CLAIMED</span>'
              : t.claimable ? `<button class="act prime" data-diary-claim="${escHtml(d.district)}:${escHtml(t.tier)}" style="font-size:10px;padding:2px 6px">claim (+${t.prestige} prestige)</button>`
                : `<span class="d" style="font-size:10px;opacity:.75">${escHtml(unmet || 'claim prior tier first')}</span>`;
            return `<div class="d" style="margin-top:4px;font-size:11px"><b>${escHtml(t.label)}:</b> ${escHtml(t.perkSummary)} ${badge}</div>`;
          }).join('');
          return `<div class="card" style="margin:0"><span class="t">${escHtml(d.name)} <span class="chip">${d.completedTiers}/4</span></span>${rows}</div>`;
        }).join('')}</div></details>`
      : '';

    const shareSkillLink = me && me.name ? `/skills/${encodeURIComponent(me.name)}?ref=${encodeURIComponent(me.refCode || me.name)}` : '';
    const shareSkillX = me && me.name
      ? `https://x.com/intent/tweet?text=${encodeURIComponent(`${me.name} · Total Skill L${Number(sg.totalLevel || 24)}/${Number(sg.maxTotalLevel || 1000)} (CR ${Number(sg.combatRating || 0)}, ${Number(sg.sealsUnlocked || 0)} Lv50 Seals) in OMERTÀ`)}&url=${encodeURIComponent(`${typeof location !== 'undefined' ? location.origin : 'https://www.omerta.fun'}/skills/${encodeURIComponent(me.name)}?ref=${encodeURIComponent(me.refCode || me.name)}`)}`
      : '';
    return `<div class="card skill-grid-panel" style="margin:8px 0 12px;border-color:var(--gold,#c9a227)">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-bottom:8px">`
      + `<div><b style="color:var(--gold,#c9a227);letter-spacing:.04em;text-transform:uppercase;font-size:12px">Underworld Skill Grid (27 Skills)</b> `
      + `<span class="chip good">Total L${Number(sg.totalLevel || 24)}/${Number(sg.maxTotalLevel || 1000)}</span> `
      + `<span class="chip">Combat ${Number(sg.combatRating || 0)}</span> `
      + (sg.maxCoat?.name ? `<span class="chip good">${escHtml(sg.maxCoat.name)}</span> ` : `<span class="chip">Next Coat @ L${Number(sg.maxCoat?.nextAt || 250)}</span> `)
      + (sg.equippedSeal?.name ? `<span class="chip good">★ ${escHtml(sg.equippedSeal.name)}</span>` : '')
      + `</div>`
      + `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">`
      + (shareSkillLink ? `<a href="${escHtml(shareSkillLink)}" target="_blank" rel="noopener noreferrer" style="font-size:11px">Skill Card ↗</a>` : '')
      + (shareSkillX ? `<a href="${escHtml(shareSkillX)}" target="_blank" rel="noopener noreferrer" style="font-size:11px">Share on X ↗</a>` : '')
      + `<a href="#" id="skills-board" style="font-size:11px">Total Skill Leaderboard →</a>`
      + `</div>`
      + `</div>`
      + `<div id="skills-lb"></div>`
      + (triads.length ? `<div class="d" style="margin-bottom:8px;display:flex;flex-wrap:wrap;gap:5px;align-items:center"><b style="font-size:11px;color:var(--gold,#c9a227)">Active Triad Synergies:</b> ${triads.map((tr) => `<span class="chip good" title="${escHtml(tr.summary)}">${escHtml(tr.name)}</span>`).join(' ')}</div>` : '')
      + `<div class="skill-grid-matrix" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:6px">${allTiles.join('')}</div>`
      + diaryHtml
      + `</div>`;
  }

  function renderCrownEscalationCard(crown) {
    if (!crown || !crown.active) return '';
    const c = crown.cartelTarget;
    const h = crown.hegemonTarget;
    if (!c && !h) return '';
    const rows = [];
    if (c) {
      const pct = c.maxStrength > 0 ? Math.max(0, Math.min(100, Math.round((Number(c.strength || 0) / Number(c.maxStrength)) * 100))) : 0;
      rows.push(
        `<div class="card" style="margin:0;border-color:var(--blood,#8a2b2b)">`
        + `<span class="t">⚔️ Crown Cartel Target: ${escHtml(c.name || c.npcId)}</span> `
        + `<span class="chip good">+${Number(c.hitPrestigeBonus || 1)} prestige/hit · +${Number(c.routPrestigeBonus || 2)} on rout</span>`
        + `<div class="d">District: <b>${escHtml(c.district || '—')}</b> · Strength ${pct}% (${Number(c.strength || 0).toLocaleString()} / ${Number(c.maxStrength || 0).toLocaleString()})</div>`
        + `</div>`,
      );
    }
    if (h) {
      rows.push(
        `<div class="card" style="margin:0;border-color:var(--gold,#c9a227)">`
        + `<span class="t">🏴 Exposed #1 Hegemon: [${escHtml(h.tag || '?')}] ${escHtml(h.name || '')}</span> `
        + `${h.overextended ? `<span class="chip warn">OVEREXTENDED · −${Number(h.claimDiscountPct || 15)}% claim cost</span>` : `<span class="chip">${Number(h.districtsHeld || 0)} districts held</span>`}`
        + `<div class="d">Exposed turf: <b>${escHtml(h.exposedDistrict || '—')}</b> · Challenge from the Family / Turf desk to break their monopoly.</div>`
        + `</div>`,
      );
    }
    return `<div class="card crown-escalation-panel" style="margin:8px 0 10px;border-color:var(--gold,#c9a227)">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-bottom:6px">`
      + `<b style="color:var(--gold,#c9a227);font-size:11px;letter-spacing:.05em;text-transform:uppercase">👑 Crown Escalation · ${escHtml(crown.actName || 'Active Act')}</b>`
      + `<span class="d" style="font-size:11px">City-wide seasonal flash targets</span>`
      + `</div>`
      + `<div class="grid">${rows.join('')}</div>`
      + `</div>`;
  }

  function renderMegaprojectPhases(M) {
    if (!M || !Array.isArray(M.phases) || !M.phases.length) return '';
    const chips = M.phases.map((ph) => {
      const cls = ph.unlocked ? 'chip good' : 'chip';
      const mark = ph.unlocked ? '✓' : '○';
      return `<span class="${cls}" title="${escHtml(ph.perk || '')} ($${Number(ph.threshold || 0).toLocaleString()})">`
        + `${mark} ${Number(ph.pct || 0)}% ${escHtml(ph.name || '')}${ph.perk ? ` · ${escHtml(ph.perk)}` : ''}`
        + `</span>`;
    }).join(' ');
    const nextPhase = M.phases.find((ph) => !ph.unlocked) || null;
    const activeLine = M.activePhase
      ? `<span class="chip good">LIVE PHASE: ${escHtml(M.activePhase.name)}</span> ${escHtml(M.activePhase.perk || '')}`
      : 'First live city bonus unlocks at 25% Foundation (+10 prestige to the builder who crosses a milestone).';
    const nextLine = nextPhase
      ? ` · Next milestone (${nextPhase.pct}% ${nextPhase.name}): $${Math.max(0, Number(nextPhase.threshold || 0) - Number(M.progress || 0)).toLocaleString()} to go (+10 prestige)`
      : ' · Final push to 100% completion!';
    return `<div class="megaproject-phases" style="margin:6px 0">`
      + `<div style="display:flex;flex-wrap:wrap;gap:5px;margin-bottom:4px">${chips}</div>`
      + `<div class="d" style="font-size:11px">${activeLine}${escHtml(nextLine)}</div>`
      + `</div>`;
  }

  function renderHandoffStrip(receipt) {
    if (!receipt || typeof receipt !== 'object') return '';
    const actions = [];
    const h = receipt.handoff || receipt.summary?.handoff || null;
    if (h && h.suggestedAction) {
      actions.push({ label: h.suggestedAction.label, tab: h.suggestedAction.tab, primary: true });
      if (h.suggestedAction.secondaryLabel && h.suggestedAction.secondaryTab) {
        actions.push({ label: h.suggestedAction.secondaryLabel, tab: h.suggestedAction.secondaryTab, primary: false });
      }
    }
    if (Array.isArray(receipt.materialsGained) && receipt.materialsGained.length) {
      actions.push({ label: `Craft with ${receipt.materialsGained.length} material drop →`, tab: 'garage', primary: !actions.length });
      actions.push({ label: 'Sell on Material Exchange →', tab: 'market', primary: false });
    }
    if (Number(receipt.docksRestockedUnits || 0) > 0) {
      actions.push({ label: `Docks restocked (+${Number(receipt.docksRestockedUnits)} units) · Open Market →`, tab: 'market', primary: false });
    }
    if (receipt.outsideLead && receipt.outsideLead.kind === 'material') {
      actions.push({ label: 'Use smuggled Salvage Parts in Workshop →', tab: 'garage', primary: false });
    }
    if (!actions.length) return '';
    const btns = actions.slice(0, 3).map((a) =>
      `<button type="button" class="act${a.primary ? ' prime' : ''}" data-go-tab="${escHtml(a.tab)}">${escHtml(a.label)}</button>`,
    ).join(' ');
    return `<div class="card interconnect-handoff-strip" style="margin:6px 0;padding:8px 12px;border-color:var(--neon)"><div class="d" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="color:var(--neon);font-size:11px;letter-spacing:.04em;text-transform:uppercase">Next City Handoff</b> ${btns}</div></div>`;
  }

  window.OmertaInterconnect = Object.freeze({
    buildSignalItems,
    buildSignalSummary,
    buildPoliticsSummary,
    renderSignalBanner,
    renderHandoffStrip,
    renderPoliticsStrip,
    renderLiveDemandStrip,
    renderSkillGrid,
    renderLineageLine,
    renderCrownEscalationCard,
    renderMegaprojectPhases,
  });
}());
