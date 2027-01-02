/* Modular hub consolidation, Tonight's Sheet command card, and event feed formatter extracted from public/index.html. */
(function () {
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const HUB_BARS = Object.freeze({
    vice: [
      ['den', 'The Den'],
      ['speakeasy', 'Speakeasy'],
      ['boxing', 'Boxing'],
      ['races', 'Street Races'],
      ['stable', 'The Stable'],
    ],
    holdings: [
      ['estate', 'The Estate'],
      ['deeds', 'Street Deeds'],
      ['portfolio', 'Pre-Mainnet Vault ($OMR)'],
      ['store', 'Store (Pre-Mainnet)'],
    ],
    syndicate: [
      ['profile', 'My Profile'],
      ['crew', 'The Crew'],
      ['discover', 'Find People'],
      ['family', 'Family HQ'],
    ],
    empire: [
      ['empire', 'The Empire'],
      ['kitchen', 'The Kitchen'],
      ['speakeasy', 'Speakeasy'],
      ['port', 'The Port'],
    ],
    citymap: [
      ['city', 'City Pulse'],
      ['map', 'The Map'],
      ['world', 'Command Center'],
      ['wire', 'The Wire'],
    ],
    fieldwork: [
      ['fieldwork', 'Fieldwork'],
      ['desk', 'Content Desk'],
      ['garage', 'Garage & Workshop'],
    ],
    market: [
      ['market', 'Black Market'],
      ['loans', 'The Shylock'],
      ['estate', 'Estate & Auctions'],
    ],
    blood: [
      ['pvp', 'Wet Work'],
      ['loans', 'The Shylock'],
      ['law', 'The Law'],
      ['pen', 'The Pen'],
      ['wire', 'The Wire'],
    ],
    family: [
      ['family', 'Family HQ'],
      ['map', 'Territory Map'],
      ['world', 'Command Center'],
      ['deeds', 'Street Deeds'],
      ['crew', 'The Crew'],
    ],
  });

  function renderHubBar(activeId, hubKey) {
    const items = HUB_BARS[hubKey];
    if (!items) return '';
    return `<div class="row hub-switcher-bar" data-hub="${escHtml(hubKey)}" style="gap:6px;flex-wrap:wrap;margin:0 0 10px">${items.map(([id, label]) =>
      `<button type="button" class="act${id === activeId ? ' prime' : ''}" data-go-tab="${escHtml(id)}" style="font-size:11.5px;padding:4px 10px">${escHtml(label)}</button>`).join('')}</div>`;
  }

  function renderDistrictHudStrip(me, rules) {
    if (!me || !me.loc) return '';
    const dist = (rules && Array.isArray(rules.districts) ? rules.districts : []).find((d) => d.id === me.loc);
    const name = dist?.name || me.loc;
    const sig = me.districtSignals || {};
    const aura = sig.racketAura && sig.racketAura.active ? sig.racketAura : null;
    const pulses = Array.isArray(sig.pulses) ? sig.pulses : [];
    const chips = [];
    chips.push(`<b style="color:var(--gold,#c9a227)">📍 ${escHtml(name)}</b>`);
    if (dist?.perk) chips.push(`<span class="d" style="font-size:11px">${escHtml(dist.perk)}</span>`);
    if (aura) chips.push(`<span class="chip good" title="${escHtml(aura.effect || '')}">${escHtml(aura.name)} T${Number(aura.tier || 1)}</span>`);
    for (const p of pulses.slice(0, 2)) {
      chips.push(`<span class="chip warn" title="${escHtml(p.effect || '')}">${escHtml(p.label || 'District Pulse')}</span>`);
    }
    chips.push('<button type="button" class="act" data-go-tab="map" style="font-size:10.5px;padding:1px 7px;margin-left:auto">Map &amp; Standing →</button>');
    return chips.join(' ');
  }

  function renderEmpireRollupCard(rollup) {
    if (!rollup || typeof rollup !== 'object') return '';
    const parts = [];
    parts.push(`<span class="chip${rollup.frontsPending > 0 ? ' good' : ''}">Fronts (${Number(rollup.frontsCount || 0)}): $${Number(rollup.frontsPending || 0).toLocaleString()}</span>`);
    if (Number(rollup.frontsUpkeepOwed || 0) > 0) {
      parts.push(`<span class="chip ${rollup.frontsCold > 0 ? 'bad' : 'warn'}">Pad Owed: $${Number(rollup.frontsUpkeepOwed || 0).toLocaleString()}${rollup.frontsCold > 0 ? ` (${rollup.frontsCold} cold)` : ''}</span>`);
    }
    if (Number(rollup.racketsCount || 0) > 0) {
      parts.push(`<span class="chip">Rackets: ${Number(rollup.racketsCount)}</span>`);
    }
    if (Number(rollup.kitchenReadyBatches || 0) > 0 || Number(rollup.kitchenActiveBatches || 0) > 0) {
      parts.push(`<span class="chip${rollup.kitchenReadyBatches > 0 ? ' good' : ''}">Kitchen: ${Number(rollup.kitchenReadyBatches || 0)} ready / ${Number(rollup.kitchenActiveBatches || 0)} cooking</span>`);
    }
    if (Number(rollup.speakeasyOwned || 0) > 0) {
      parts.push(`<span class="chip${rollup.speakeasyPending > 0 ? ' good' : ''}">Speakeasy: ~$${Number(rollup.speakeasyPending || 0).toLocaleString()}</span>`);
    }
    if (Number(rollup.deedOwned || 0) > 0 || Number(rollup.deedCornerPending || 0) > 0) {
      parts.push(`<span class="chip${rollup.deedCornerPending > 0 ? ' good' : ''}">Deed Corner: $${Number(rollup.deedCornerPending || 0).toLocaleString()}</span>`);
    }
    return `<div class="card empire-rollup-bar" style="margin:6px 0 10px;border-color:var(--gold,#c9a227)">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="color:var(--gold,#c9a227);font-size:11px;letter-spacing:.04em;text-transform:uppercase">Empire Cashflow Roll-Up</b> ${parts.join(' ')}</div>`
      + `<div style="display:flex;gap:6px;flex-wrap:wrap">`
      + `<button type="button" class="act prime" data-do="POST /v1/day/collect-all"${rollup.hasActionablePassive ? '' : ' disabled'}>Collect All Passive →</button>`
      + `<button type="button" class="act" data-go-tab="kitchen">Kitchen</button>`
      + `<button type="button" class="act" data-go-tab="deeds">Deed Corner</button>`
      + `</div></div></div>`;
  }

  function renderCompoundSynergyCard(synergy, activeTab) {
    if (!synergy || typeof synergy !== 'object') return '';
    const linkTab = activeTab === 'estate' ? 'deeds' : 'estate';
    const linkLabel = activeTab === 'estate' ? 'Open Street Deeds →' : 'Open Country Estate →';
    return `<div class="card compound-synergy-card" style="margin:8px 0 10px;border-color:${synergy.active ? 'var(--neon)' : 'var(--gold,#c9a227)'}">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between">`
      + `<div><span class="t" style="color:${synergy.active ? 'var(--neon)' : 'var(--gold,#c9a227)'}">🏛️ Estate ↔ Street Deed Compound Synergy</span> `
      + `<span class="chip${synergy.active ? ' good' : ''}">${synergy.active ? 'LINKED' : 'UNLINKED'}</span></div>`
      + `<button type="button" class="act" data-go-tab="${escHtml(linkTab)}">${escHtml(linkLabel)}</button>`
      + `</div>`
      + `<div class="d" style="margin-top:4px">${escHtml(synergy.summary || '')}</div>`
      + `</div>`;
  }

  function renderDistrictStandingStrip(standingBoard) {
    if (!standingBoard || !Array.isArray(standingBoard.districts) || !standingBoard.districts.length) return '';
    const cur = standingBoard.currentDistrict || standingBoard.districts[0];
    const pills = standingBoard.districts.map((d) =>
      `<span class="chip${d.isHere ? ' good' : ''}" title="${escHtml(`${d.districtName}: ${d.tier} (${d.score}/100) · Favor ${d.residentFavor}/3 · Diaries ${d.diariesClaimed}/4 · Street favors ${d.streetFavorsFilled}`)}">`
      + `${d.isHere ? '📍 ' : ''}${escHtml(d.districtName)} · ${escHtml(d.tier)} (${Number(d.score || 0)})`
      + `</span>`,
    ).join(' ');
    return `<div class="card district-standing-strip" style="margin:6px 0 10px;border-color:var(--gold,#c9a227)">`
      + `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-bottom:5px">`
      + `<b style="color:var(--gold,#c9a227);font-size:11px;letter-spacing:.04em;text-transform:uppercase">Unified District Standing</b>`
      + `<span class="d" style="font-size:11px">Here (${escHtml(cur.districtName)}): <b>${escHtml(cur.tier)}</b> (${Number(cur.score || 0)}/100${cur.nextTierAt ? ` · next tier @ ${cur.nextTierAt}` : ''}) · Total ${Number(standingBoard.totalScore || 0)}/${Number(standingBoard.maxScore || 600)}</span>`
      + `</div>`
      + `<div style="display:flex;flex-wrap:wrap;gap:5px">${pills}</div>`
      + `</div>`;
  }

  function renderTonightsSheet(me, hm, opts) {
    if (!me || !me.name) return '';
    const sg = me.skillGrid || null;
    const ev = (hm && hm.cityEvents) || {};
    const cityEv = ev.event || null;
    const baseUrl = (opts && opts.baseUrl) || (typeof location !== 'undefined' ? location.origin : 'https://www.omerta.fun');
    const encodedName = encodeURIComponent(me.name);
    const refParam = encodeURIComponent(me.refCode || me.name);
    const skillCardPage = `/skills/${encodedName}?ref=${refParam}`;
    const wirePage = `/wire?ref=${refParam}`;
    const xHandle = String((opts && opts.xHandle) || '').replace(/^@/, '');
    const totalLvl = Number(sg?.totalLevel || 0);
    const maxLvl = Number(sg?.maxTotalLevel || 1000);
    const seals = Number(sg?.sealsUnlocked || 0);
    const cr = Number(sg?.combatRating || 0);
    const triads = Array.isArray(sg?.triadSynergies) ? sg.triadSynergies : [];
    const nextTrade = Array.isArray(sg?.trades)
      ? sg.trades
        .filter((tr) => tr && tr.nextUnlock)
        .sort((a, b) => (Number(a.nextUnlock.lvl) - Number(a.lvl)) - (Number(b.nextUnlock.lvl) - Number(b.lvl)))[0]
      : null;

    const xText = `${me.name} · Total Skill L${totalLvl}/${maxLvl} (CR ${cr}${seals ? `, ${seals} Lv50 Seals` : ''}) on OMERTÀ.${xHandle ? ` @${xHandle}` : ''}`;
    const xUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(xText)}&url=${encodeURIComponent(`${baseUrl}/skills/${encodedName}?ref=${refParam}`)}`;

    const pills = [];
    if (sg) pills.push(`<span class="chip good">Total Skill L${totalLvl}/${maxLvl}</span>`);
    if (sg) pills.push(`<span class="chip">Combat ${cr}</span>`);
    if (seals > 0) pills.push(`<span class="chip good">${seals} Lv50 Seal${seals === 1 ? '' : 's'}</span>`);
    if (triads.length) pills.push(`<span class="chip good">Triad: ${escHtml(triads[0].name)}</span>`);
    if (cityEv?.name) pills.push(`<span class="chip">City Pulse: ${escHtml(cityEv.name)}</span>`);

    const nextLine = nextTrade
      ? `Closest unlock: <b>${escHtml(nextTrade.name)} L${nextTrade.nextUnlock.lvl}</b> (${escHtml(nextTrade.nextUnlock.name)}) — currently L${nextTrade.lvl}.`
      : 'Check your 27-Skill Grid, district diaries, and open House Syndicate bids across the city.';

    return `<section class="card" id="start-tonights-sheet" aria-label="Tonight's Sheet" style="margin-bottom:12px;border-color:var(--gold);background:linear-gradient(180deg,rgba(232,179,75,.07),transparent)">`
      + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">`
      + `<span class="t" style="color:var(--gold)">Tonight's Sheet</span>`
      + `<div style="display:flex;gap:5px;flex-wrap:wrap">${pills.join('')}</div>`
      + `</div>`
      + `<div class="d" style="margin-top:6px">${nextLine}</div>`
      + `<div class="row" style="margin-top:8px;gap:6px;flex-wrap:wrap">`
      + `<button type="button" class="act prime" data-go-tab="life">27-Skill Grid →</button>`
      + `<button type="button" class="act" data-go-tab="market">Live Order Book</button>`
      + `<a class="act" href="${escHtml(skillCardPage)}" target="_blank" rel="noopener noreferrer">Skill Card ↗</a>`
      + `<a class="act" href="${escHtml(xUrl)}" target="_blank" rel="noopener noreferrer" data-beacon="skillcard">Share on X ↗</a>`
      + `<a class="act" href="${escHtml(wirePage)}" target="_blank" rel="noopener noreferrer">City Wire Card ↗</a>`
      + `</div>`
      + `</section>`;
  }

  // Event-feed human-readable sentence formatter (extracted from public/index.html to shrink the inline runtime).
  function feedText(ev, deps) {
    const fmt = (deps && deps.fmt) || ((n) => Number(n || 0).toLocaleString('en-US'));
    const rules = (deps && deps.rules) || null;
    const goodName = (deps && deps.goodName) || ((id) => String(id || ''));
    const minsTxt = (deps && deps.minsTxt) || ((s) => `${Math.max(1, Math.round(Number(s || 0) / 60))}m`);
    const art = (deps && deps.art) || ((n, a = 'the') => `${a} ${String(n || '')}`);
    const discName = (deps && deps.discName) || ((id) => String(id || ''));

    const d = ev && ev.payload && typeof ev.payload === 'object' ? { ...ev.payload, type: ev.type } : (ev || {});
    const t = String(d.type || '');
    if (t === 'daily_cash_reminder') return d.message || 'Daily Cash reminder — open Start Here for your daily sharing tasks.';
    const $c = (n) => (n == null ? '' : '$' + fmt(n));
    const $d = (id) => (rules?.districts || []).find((x) => x.id === id)?.name || id;
    const T = {
      act: () => `${d.who} ${d.text}`,
      family_stipend: () => `${d.from} sent you a ${$c(d.net)} war-chest stipend out of the family treasury`,
      stipend: () => `${$c(d.net)} war-chest stipend paid to ${d.to}`,
      kill: () => `${d.by} whacked ${d.victim}`,
      jump: () => `${d.by} jumped ${d.on}${d.war ? ' — war points' : ''}`,
      robbed: () => `${d.from} hit the register at your ${d.kindName || d.kind} — skimmed ${$c(d.cut)}`,
      rob_failed: () => `${d.from} tried to rob your ${d.kindName || d.kind} — security had them pinched`,
      car_stolen: () => `${d.from} stole your ${d.name || d.model} right off the street`,
      car_theft_failed: () => `${d.from} got caught trying to boost your car`,
      trunk_robbed: () => `${d.from} mugged ${d.qty} × ${goodName(d.good)} out of your trunk`,
      trunk_rob_failed: () => `${d.from} tried to mug your freight — pinched`,
      boat_stolen: () => `${d.from} slipped your ${d.kindName || d.kind} off its moorings`,
      boat_theft_failed: () => `${d.from} got caught on your gangway`,
      sabotaged: () => `${d.from} wrecked your ${d.what} ${d.name} — laid up for hours`,
      sabotage_failed: () => `${d.from} was caught creeping your stable`,
      rob: () => `${d.by} hit the register at ${d.on}'s ${d.kind}`,
      car_theft: () => `${d.by} boosted a car off ${d.on}`,
      trunk_rob: () => `${d.by} mugged the freight off ${d.on}'s back`,
      boat_theft: () => `${d.by} stole a boat off ${d.on}'s berth`,
      sabotage: () => `${d.by} wrecked something in ${d.on}'s stable`,
      corner_seized: () => `${d.from} muscled in on your corner at ${d.street} — they collect the take until you take it back`,
      corner_defended: () => `${d.from} tried to lean on your corner at ${d.street} — you held it`,
      deed_sold: () => (d.from ? `you bought ${d.street} from ${d.from} for ${$c(d.price)}` : `you sold ${d.street} to ${d.to} for ${$c(d.price)}`),
      bounty: () => `a ${$c(d.amount)} ${d.kind === 'kill' ? 'KILL' : 'hospital'} contract is out on ${d.on}`,
      bust: () => `${d.by} busted ${d.freed} out of lockup`,
      busted: () => (d.from ? `${d.from} sprang you out of lockup — you're on the street`
        : d.forfeited != null ? `CONVICTED — ${$c(d.forfeited)} forfeited, ${minsTxt(d.jailSeconds)} inside`
        : `${d.who} got hauled in`),
      seize: () => `${d.gang || 'a family'} seized ${d.district || 'turf'}`,
      tribute: () => `${d.who || 'someone'} kicked tribute up to the family`,
      war_declared: () => `WAR: ${d.attacker || d.by || 'a family'} declared on ${d.defender || d.on || 'a rival'}`,
      war_over: () => `the war is over — ${d.winner || 'a family'} took it`,
      war_mvp: () => `🏆 War MVP vs ${d.against || d.rival || 'rivals'}${d.winnerScore != null ? ` (${d.winnerScore}–${d.loserScore ?? 0})` : ''} — +${d.steelAwarded ?? d.steel ?? 2} Cut Swiss Steel, +${d.prestigeAwarded ?? d.prestige ?? 10} prestige`,
      heist_standby_joined: () => `📞 ${d.leader || 'Your boss'} pulled you from Family Standby into ${d.name || 'a Crew Heist'} (${d.role || 'crew'})`,
      season_milestone_won: () => `🏅 ${d.label || 'Season Milestone'} (#${d.rank || 1}) — +${d.prestige || 0} prestige, +${d.steel || 0} Cut Swiss Steel${d.gearName ? ` + ${d.gearName}` : ''}`,
      npc_aggression: () => `${d.family || 'an outfit'} have opened hostilities${d.target ? ` on the ${d.target}` : ' on your family'} — their guns are coming`,
      npc_pact_signed: () => `${d.npc || d.family || 'an outfit'} came to the table — a peace pact is sworn`,
      npc_alliance: () => `${d.a || 'an outfit'} and ${d.b || 'another'} have sworn an alliance`,
      event_result: () => `${d.icon || '🎟'} ${d.headline}${d.outcome === 'won' ? ` — your $${fmt(d.stake)} paid ${$c(d.payout)}` : d.outcome === 'lost' ? ` — your $${fmt(d.stake)} came up short` : d.outcome === 'scratched' ? ' — no contest, your stake refunded' : ''}`,
      first_blood: () => `🩸 ${d.rival || 'somebody'} put word out that you're nobody — settle it in Wet Work`,
      first_blood_settled: () => `🩸 you settled the score with ${d.rival || 'them'} — you've made your bones${d.cash ? ` (+$${fmt(d.cash)})` : ''}`,
      callback: () => `📞 ${d.beat || 'An old thread came back around.'}${d.from ? ` — ${d.from} is on the line` : d.districtName ? ` — inside tip on ${d.districtName}` : ''}`,
      secret_combo: () => `🗝 Secret unlocked: ${d.title || 'City Secret'} — ${d.beat || 'word spread fast.'}`,
      ref: () => d.tier2
        ? `a grand-recruit came up through your tree — $${fmt(d.amt)}`
        : d.made
        ? `you got established — your recruiter's cut cleared${d.amt ? `, and $${fmt(d.amt)} landed for you` : ''}${d.bringOne ? ' · you two run the same crew — the Bring One bonus paid out' : ''}`
        : `${d.from} you brought in got established — $${fmt(d.amt)}${d.bringOne ? ' · your crewmate — the Bring One bonus paid out' : ''}${d.recruits ? ` (${d.recruits} recruits)` : ''}`,
      mentor_offer: () => `${d.from} offered to take you under their wing`,
      mentor_accepted: () => `${d.protege} took your wing — you're their mentor now`,
      mentor_gift: () => `${d.from} sent you a care package — ${$c(d.amount)}`,
      mentor_welcome: () => `${d.from} slipped you a welcome envelope — ${$c(d.amount)}`,
      protege_milestone: () => `your protégé ${d.protege} just hit level ${d.lvl}`,
      protege_graduated: () => `your protégé ${d.protege} graduated — they made it`,
      protege_attacked: () => `your protégé ${d.protege} got ${d.what} by ${d.from} — go settle it`,
      vouched: () => `${d.by} vouched for you — someone's got your name`,
      vouch_mutual: () => `${d.by} vouched you back — that's a mutual bond now`,
      bodyguard: () => `${d.guard} took a bullet for ${d.saved}`,
      revive: () => `${d.who || 'a made man'} got back up — paid protection`,
      convoy: () => `a convoy is rolling ${d.from || ''} → ${d.to || ''} (${d.band || 'unknown value'})`,
      convoy_hijacked: () => `${d.by} hijacked a convoy on the ${d.from || ''}–${d.to || ''} road`,
      heist_score: () => (d.hot != null ? `🧤 the ${d.job} came off HOT — your ${$c(d.hot)} is with the fence`
        : d.share != null ? `💼 the ${d.job} came off — your cut ${$c(d.share)}`
        : `a crew of ${d.crew} pulled off ${d.job} — ${$c(d.pot)}`),
      heist_blown: () => `a ${d.job} job got blown — somebody talked`,
      heist_bust: () => (d.jailS != null ? `the ${d.job} went wrong — the whole crew is in lockup for ${minsTxt(d.jailS)}`
        : `a crew of ${d.crew} went down on a ${d.job} job`),
      heist_auto_done: () => (d.blown ? `auto-go on ${d.job} got blown — somebody talked`
        : d.score ? `auto-go on ${d.job} came off${d.hot ? ` HOT — ${$c(d.hot)} with the fence` : d.share ? ` — your cut ${$c(d.share)}` : ''}`
        : `auto-go on ${d.job} went wrong — lockup${d.jailSeconds ? ` for ${minsTxt(d.jailSeconds)}` : ''}`),
      highroller: () => `${d.who} is betting big at the den${d.amount ? ` — ${$c(d.amount)}` : ''}`,
      market_sale: () => `a ${d.kind === 'car' ? 'car' : d.kind === 'order' ? 'buy order' : 'shipment'} moved on the Black Market`,
      gala: () => `${d.host} threw open the doors${d.estate ? ` at ${d.estate}` : ''} — a gala is ON tonight`,
      gala_guest: () => `${d.guest} made an entrance at your gala (${d.guests} on the list)`,
      commission_proposal: () => `${d.family || 'a seated family'} tabled a motion before the Commission: ${d.name || d.decree}`,
      commission_override: () => `${d.family || 'a floor family'} moved to override the head's veto${d.restored ? ' — the decree is RESTORED' : ''}`,
      bracket_round: () => `the bracket cut the field — round ${d.round}, ${d.remaining} still standing`,
      ring_folded_up: () => `the ring table folded up — your $${fmt(d.cashedOut)} came home`,
      loan_forfeited: () => d.lost ? `your pledge was forfeited to the lender${d.omr ? ` — ${fmt(d.omr)} $OMR gone with it` : ''}` : `a pledge was forfeited to you${d.omr ? ` — ${fmt(d.omr)} $OMR of it` : ''}`,
      gp_entry: () => `${d.who} entered the Grand Prix (${d.entrants} on the grid)`,
      gp_result: () => d.place != null
        ? `🏁 Grand Prix: you finished ${d.place} of ${d.of}${d.payout ? ` — ${$c(d.payout)}` : ''}`
        : `${d.winner} won the Grand Prix — ${$c(d.pool)} pool, ${d.runners} ran`,
      futurity_result: () => d.place != null
        ? `🐎 Futurity: ${d.racer || 'your runner'} came ${d.place} of ${d.of}${d.won ? ' — WON IT' : ''}`
        : `${d.winner} won the Futurity (${d.runners} ran)`,
      port_landing: () => `${d.by} landed a shipment off ${d.routeName || d.route} — ${$c(d.value)}`,
      port_piracy: () => `${d.by} took a prize at sea${d.routeName || d.route ? ` on ${d.routeName || d.route}` : ''}`,
      breakout: () => `a crew of ${d.crew} went OVER THE WALL`,
      breakout_foiled: () => `a ${d.crew}-man break got foiled — everyone's in the hole`,
      escape: () => `${d.who} escaped the Pen — WANTED`,
      liberated: () => `${d.gang || 'a family'} liberated ${d.district || 'a district'} from the cartels`,
      frontier_seized: () => `${d.gang} planted their flag on ${d.npc}'s turf`,
      world_raid_score: () => `your cut of the raid on ${art(d.npc)} — ${$c(d.share)}${d.routed ? ' · the outfit is BROKEN' : ''}`,
      world_raid_material: () => `${d.units} of ${d.material} came out of ${art(d.npc)}'s hold — your share of the score`,
      world_routed: () => `${d.who}'s crew broke ${art(d.npc)}${d.crew ? ` — ${d.crew} of them went in` : ''}`,
      errand_done: () => (d.bonus != null ? `you finished ${d.npc}'s errand — +${d.bonus} standing`
        : `${d.who} did right by ${d.npc}`),
      vendetta_settled: () => `a vendetta was settled in blood`,
      ticker_ballot: () => `📈 the Commission ${d.decidedBy === 'chamber' ? 'set' : 'defaulted'} the day's buy: ${d.ticker}`,
      vendetta_peace: () => `two bloodlines sat down and made peace`,
      wage_paid: () => `street wage: +${d.omr} $OMR`,
      clue_found: () => `🗺 a CLUE SCROLL turned up on that job — “${d.riddle}” (${d.steps} steps to a casket)`,
      duel_result: () => `⚔ ${d.by} ${d.win ? 'lost to you' : 'beat you'} in a ranked duel — your elo is ${d.elo} (${d.delta > 0 ? '+' + d.delta : d.delta})`,
      duel_champion: () => `🏆 SEASON CHAMPION — you held THE BELT at ${d.elo}. Crowned into a lifetime title.`,
      megaproject_milestone: () => `🏗 ${d.monument} is ${d.pct}% raised — the scaffolding climbs`,
      primetime_answered: () => d.mode === 'honor' ? `🌃 you answered Prime Time — tonight you're ${d.title}` : `🌃 you answered Prime Time — ${d.turnout || 1} out so far`,
      primetime_paid: () => `🌃 PRIME TIME paid out — +$${fmt(d.reward)} for answering the call (${d.turnout} showed)`,
      primetime_round: () => d.mode === 'value' ? `🌃 happy hour — +$${fmt(d.cash)} on the house` : `🌃 happy hour — a round with the crew`,
      primetime_siege: () => `🌃 you stormed the gates — ${d.fighters} in, ${d.damage}/${d.target} damage`,
      primetime_siege_won: () => d.mode === 'honor' ? `🌃 THE GATES CRACKED — you're ${d.title} (${d.fighters} stormed them)` : `🌃 THE GATES CRACKED — +$${fmt(d.reward)} for the siege (${d.fighters} fighters)`,
      megaproject_complete: () => `🏛 ${d.monument} STANDS — raised by the whole city. Architect: ${d.architect}`,
      megaproject_architect: () => `🏛 you are THE ARCHITECT of ${d.monument} — your name leads the plaque forever`,
      estate: () => `your street fell${d.by ? ` to ${d.by}` : ''} — the heir rises`,
      vendetta: () => { const who = d.against || d.by; return `blood was sworn — ${who ? `${who}'s` : 'a'} bloodline owes yours`; },
      dm: () => `📱 ${d.from}: ${d.preview || 'new message'} — open the cell to reply`,
      intel_shared: () => `${d.from} passed you a word about ${d.name || 'someone'} — the sighting is in your notebook`,
      retainer_done: () => `🤖 ${d.agent} fulfilled your ${d.dutyName} retainer in ${d.districtName}${d.effect ? ` — ${d.effect}` : ''}`,
      contact_call: () => `📞 ${d.from} is asking for you — ${d.kind === 'freight' ? `bring ${d.qty} × ${goodName(d.good)} to ${$d(d.district)} for ${fmt(d.pay)}` : `come see them at ${$d(d.district)} (${fmt(d.pay)})`}. Open the cell.`,
      crew_objective_done: () => `🤝 YOUR CREW CRACKED THE WEEK'S JOB — collect your cut${d.reward ? ` (${fmt(d.reward)})` : ''} on The Crew screen`,
      streak_milestone: () => `🏅 ${d.day}-DAY STREAK — you're now ${d.title}${d.bonus ? ` (+${fmt(d.bonus)})` : ''}`,
      mastery_up: () => `your ${d.name || d.track} trade hit L${d.lvl}${d.rank ? ` — ${d.rank}` : ''}`,
      first_claimed: () => d.first != null && d.id === undefined ? `✦ ${d.who || 'somebody'} was FIRST — ${d.first}` : `✦ ${d.name} — you were FIRST in this city, and nobody can take it`,
      limited_run: () => (d.who ? `🚗 ${d.who} took delivery of ${d.name || d.run} — number ${d.serial} of ${d.cap}`
        : `🚗 ${d.name} — number ${d.serial} of ${d.cap}. Only ${d.cap} will ever exist.`),
      commissioned: () => (d.who ? `✦ ${d.who} commissioned ${d.piece} — number ${d.serial}`
        : `✦ ${d.name} — number ${d.serial}, made for you and nobody else`),
      run_melted: () => `🔥 ${d.run} number ${d.serial} went to the smelter — one fewer in the world`,
      stat_use: () => `the work is paying off — +1 ${d.stat} (${d.value}) from your ${d.name || d.track} trade`,
      indicted: () => `THE BUREAU FILED ON YOU — ${d.graceHours}h before they come for it`,
      acquitted: () => `the case collapsed — you walk out clean`,
      raid: () => `the Bureau turned the place over — ${$c(d.lost)} gone, you kept ${d.keptPct}%`,
      named: () => `${d.by} gave the Bureau your name — the file on you just got thicker`,
      flipped: () => `you took the deal — ${d.named} is the one holding the bag now`,
      witpro: () => `witness protection — nobody can touch you for ${d.hours}h, and everybody knows why`,
      extortion: () => `SOMEBODY HAS YOUR ${String(d.kind || '').toUpperCase()} — ${$c(d.demand)} to keep it quiet, ${d.hours}h to decide`,
      exposed: () => (d.on ? `${d.on}'s ${d.kind} is all over the wire`
        : `your ${d.kind} is all over ${d.by} — the heat lands on you`),
      hush_paid: () => `${d.by} paid to keep it quiet — ${$c(d.net)} in your pocket`,
      shanked: () => `${d.from} put a shiv in you in the yard`,
      shank_survived: () => `${d.from} came at you in the yard — the insurance pulled you back`,
      revived: () => `${d.from} left you for dead — the insurance pulled you back`,
      target_revived: () => `you put ${d.victim} down and somebody paid to bring them back`,
      escaped: () => `OVER THE WALL — you're out, and WANTED for ${d.wantedHours}h`,
      break_failed: () => `the break went wrong — the hole${d.addSeconds ? `, and ${minsTxt(d.addSeconds)} more on your stretch` : d.reason === 'ratted' ? ', somebody talked' : ''}`,
      business_raid: () => `the Bureau raided your ${d.kindName || d.kind} — ${$c(d.seized)} seized, ${$c(d.fine)} fine`,
      shakedown: () => `${d.from} leaned on your ${d.kindName || d.kind} — ${$c(d.cut)} out of the till`,
      shakedown_failed: () => `${d.from} tried to lean on your ${d.kindName || d.kind} — your people saw them off`,
      takeover: () => `${d.from} took your ${d.kindName || d.kind} out from under you — ${$c(d.net)} for the paper`,
      takeover_failed: () => `${d.from} moved on your ${d.kindName || d.kind} and came up short`,
      business_torched: () => (d.on
        ? `${d.by} torched ${d.on}'s ${d.kindName || d.kind}`
        : `${d.from} torched your ${d.kindName || d.kind} — income halved until repaired`),
      torch_failed: () => `${d.from} tried to torch your ${d.kindName || d.kind} — your night watch saw them off`,
      campaign_step: () => `${d.campaign} — step ${d.step} of ${d.of} done`,
      campaign_done: () => `${d.campaign} — the job is finished`,
      inside_job: () => `a crew went through your ${d.kindName || d.kind} from the inside — ${$c(d.pot)} gone`,
      inside_job_failed: () => `somebody cased your ${d.kindName || d.kind} for a crew job and blew it`,
      speakeasy_raid: () => `the law came through ${$d(d.district)} — ${$c(d.seized)} seized, ${$c(d.fine)} fine, doors shut`,
      speakeasy_round: () => (d.at ? `${d.by} was seen buying a round at ${d.at}`
        : `${d.from} bought a round at your house — ${$c(d.net)} over the bar`),
      speakeasy_sold: () => `your ${$d(d.district)} house changed hands — ${$c(d.net)} to you`,
      standover_repelled: () => `${d.from} tried to stand over your ${$d(d.district)} house — you held it`,
      standover_lost: () => `${d.from} stood over your ${$d(d.district)} house — ${$c(d.net)} and it's theirs`,
      port_bust: () => `the Coast Guard took your haul on ${d.routeName || d.route} — ${$c(d.fine)} fine${d.sunk ? ' and they impounded the boat' : ''}`,
      port_pirated: () => `pirates took ${d.taken} off your run on ${d.routeName || d.route}`,
      port_defended: () => `somebody came at your run on ${d.routeName || d.route} — your guns saw them off`,
      port_handoff: () => `a run on ${d.routeName || d.route} came over the side to you — ${d.hold} in the hold${d.feePaid ? ` (${$c(d.feePaid)} fee)` : ''}`,
      convoy_hit: () => `your ${d.from}→${d.to} shipment was hijacked — ${d.taken}${d.cargoKind === 'stash' ? ' stash units' : ''} off the back`,
      convoy_defended: () => `somebody hit your ${d.from}→${d.to} shipment and your guards held`,
      convoy_escorted: () => `${d.escort} signed on as armed escort for your convoy (+${d.defBoost} defense${d.reward ? `, ${$c(d.reward)} escrowed` : ''})`,
      convoy_escort_paid: () => `your ${d.from}→${d.to} convoy escort arrived clean — ${$c(d.net)} paid`,
      b2b_filled: () => `${d.seller} filled your B2B supply order (${d.qty} × ${goodName(d.goodId)})${d.autoStockedKind ? ` — stocked straight into your ${d.autoStockedKind}` : ''}`,
      front_stocked_ally: () => `${d.from} stocked your ${d.kindName || d.kind} for ${d.stockedHours || 12}h`,
      market_outbid: () => (d.buyNow ? `somebody bought it outright — your bid is off the lot`
        : d.cancelled ? `the seller pulled the lot — your bid came back`
        : d.voided ? `that lot is void — your bid came back`
        : `you've been outbid — ${$c(d.bid)} on the block now`),
      market_won: () => `the hammer fell your way — ${$c(d.bid)} and the keys are yours`,
      market_sold: () => `your ${d.kind} sold — ${$c(d.net)} after the house`,
      market_reserve: () => (d.seller ? `your reserve wasn't met — the lot comes back to you`
        : `the reserve wasn't met — top bid ${$c(d.bid)}, your money is back`),
      order_filled: () => `somebody filled ${d.qty} × ${goodName(d.good)} against your order`,
      order_expired: () => `your buy order lapsed — ${$c(d.refunded)} back${d.awaiting ? `, ${d.awaiting} still waiting in the warehouse` : ''}`,
      outbid: () => `${fmt(d.by)} $OMR on ${art(d.name)} — you're no longer top bid`,
      auction_won: () => `${d.name} (${d.serial}) is yours — ${$c(d.price)} burned`,
      consign_won: () => `you took ${d.name} (${d.serial}) off the block — ${$c(d.price)}`,
      consign_sold: () => `your ${d.name} sold at the block — ${$c(d.net)} after the house`,
      consign_lost: () => `nobody bid on your ${d.name} — it comes back to you`,
      loan_offered: () => `${d.by} put ${$c(d.principal)} on the table at ${Math.round((d.rate || 0) * 100)}%${d.collateralMin ? ' — secured' : ''}${d.collateralOmr ? ` — wants a ${fmt(d.collateralOmr)} $OMR pledge` : ''}`,
      loan_taken: () => `${d.by} took your ${$c(d.principal)}${d.collateral ? ' and pledged a car against it' : ''}${d.pledgedOmr ? ` and escrowed ${fmt(d.pledgedOmr)} $OMR against it` : ''}`,
      loan_repaid: () => `${d.by} squared up — ${$c(d.amount)} back to you`,
      loan_collected: () => `${d.by} collected — ${$c(d.seized)} seized${d.car ? ' and your car with it' : ''}${d.omr ? ` + your ${fmt(d.omr)} $OMR pledge` : ''}, and you're WANTED`,
      loan_defaulted: () => `the debt died with the borrower${d.omr ? ` — their ${fmt(d.omr)} $OMR pledge settled what it could` : ' — nothing to collect'}`,
      loan_inherited: () => `your lender's street fell — the paper passed to their heir, the debt stands`,
      loan_voided: () => `your lender's line ended — the debt dies with them`,
      paper_sold: () => `you sold the paper to ${d.to} — ${$c(d.price)}`,
      paper_transferred: () => `your debt was sold — ${d.to} holds the paper now`,
      backroom_dice: () => `${d.from} faded you in the back room — ${d.theyWon ? 'they took' : 'you took'} ${$c(d.amount)}`,
      poker_hand: () => `${d.from} sat down heads-up — ${d.theyWon ? 'they took' : 'you took'} ${$c(d.amount)}`,
      numbers_hit: () => `YOUR NUMBER CAME UP — ${String(d.pick).padStart(3, '0')} paid ${$c(d.payout)}`,
      numbers_near: () => `SO CLOSE — you took ${String(d.pick).padStart(3, '0')}, the number was ${String(d.drawn).padStart(3, '0')} — the runner pays ${$c(d.payout)} consolation`,
      jackpot_hit: () => d.name !== undefined
        ? `${d.name} CRACKED THE VIG POT — the Numbers paid ${$c(d.payout)} on top of the hit`
        : `THE VIG POT CRACKED — your number came up and the pot paid ${$c(d.payout)} on top`,
      tourney_result: () => d.place != null
        ? `${d.place} of ${d.of} at the ${d.bracket ? 'bracket' : 'tournament'} — ${d.hand}${d.payout ? ` · ${$c(d.payout)}` : ' · nothing'}`
        : `${d.winner} won the ${d.bracket ? 'bracket' : 'tournament'} with ${d.hand} (${$c(d.pool)} pool, ${d.runners} ran)`,
      tourney_refund: () => `the tournament was short a field — ${$c(d.buyin)} back`,
      bracket_advance: () => `you're through to round ${d.round} — ${d.hand}`,
      bracket_out: () => `knocked out before round ${d.round} — ${d.hand}`,
      track_result: () => `${d.racer} ran the ${d.race} — ${d.won ? 'FIRST' : 'nowhere'}`,
      boxing_bout: () => d.by !== undefined && d.fighters !== undefined
        ? `🥊 ${d.by} matched ${Array.isArray(d.fighters) ? d.fighters.join(' v ') : d.fighters} for ${$c(d.amount)} — ${d.win ? `${d.by} took it` : 'upset in the ring'}${d.belt ? ' · THE BELT' : ''}`
        : `${d.from} matched ${d.yours} against your ${d.mine} — ${d.theyWon ? 'they took' : 'you took'} ${$c(d.amount)}${d.belt ? ' AND THE BELT' : ''}`,
      boxing_callout: () => `${d.by} called out ${d.acceptWithinSeconds ? 'your champion' : 'the champion'} — ${d.challenger} v ${d.champion}${d.acceptWithinSeconds ? `, ${minsTxt(d.acceptWithinSeconds)} to answer` : ''}`,
      boxing_callout_accepted: () => `${d.champion} answered — the title fight is booked against ${d.challenger}`,
      boxing_main_event: () => (d.card ? `${d.by} booked a main event — ${d.card}`
        : `${d.from} booked ${d.yours} against your ${d.mine} — the crowd's money is on it`),
      boxing_main_result: () => (d.won != null
        ? `${d.card} — ${d.won ? 'YOUR MAN TOOK IT' : 'your man lost it'}${d.belt ? ' · THE BELT' : ''}${d.purse ? ` · ${$c(d.purse)}` : ''}`
        : `${d.card} — ${d.winner} took it${d.belt ? ' · THE BELT' : ''}`),
      belt_won_callout: () => `${d.fighter} took the belt off ${d.was} without a punch thrown — they ducked`,
      belt_ducked: () => `you ducked ${d.challenger} — the belt is theirs`,
      belt_stripped: () => `${d.fighter} was stripped${d.defenses != null ? ` after ${d.defenses} defence${d.defenses === 1 ? '' : 's'}` : ''} — the belt is vacant`,
      race_pvp: () => d.by !== undefined && d.vs !== undefined
        ? `🏁 ${d.by} raced ${d.vs} for ${$c(d.amount)} — ${d.win ? d.by : d.vs} took it`
        : `${d.from} raced you for ${$c(d.amount)} — ${d.theyWon ? 'they took it' : 'you took it'}`,
      race_pink: () => d.by !== undefined && d.vs !== undefined
        ? `🏁 ${d.by} raced ${d.vs} for pinks — ${d.win ? d.by : d.vs} drove off with the keys`
        : `${d.from} raced you for pinks — ${d.theyWon ? `your ${d.name || d.car} is theirs` : `their ${d.name || d.car} is yours`}`,
      gp_refund: () => `the Grand Prix was short a grid — ${$c(d.buyin)} back`,
      stable_race: () => `${d.from} matched ${d.yours} against your ${d.mine} — ${d.theyWon ? 'they took' : 'you took'} ${$c(d.amount)}`,
      stakes_result: () => d.place != null
        ? `${d.racer} ran ${d.place} of ${d.of} in the Stakes${d.payout ? ` — ${$c(d.payout)}` : ' — nothing'}`
        : `${d.winner} won the Stakes (${$c(d.pool)} pool, ${d.runners} ran)`,
      stakes_refund: () => `the Stakes was short a field — ${$c(d.buyin)} back`,
      family_retaliation: () => `${d.family} sent guns back at you`,
      marriage_proposed: () => `${d.from} proposed an alliance between your lines`,
      marriage_sealed: () => `your line and ${d.with}'s are joined — the feud between you is buried`,
      marriage_withdrawn: () => `${d.by} withdrew the proposal`,
      marriage_ended: () => `${d.by} ended the alliance`,
      consigliere_offer: () => `${d.from} wants you as their consigliere`,
      consigliere_sworn: () => `${d.adviser} is your consigliere now`,
      consigliere_proposal: () => `your Consigliere prepared a move: ${String(d.capability || 'proposal').replace(/_/g, ' ')}`,
      crew_accepted: () => `you're in — ${d.crew} runs together`,
      crew_kicked: () => d.who !== undefined && d.crew === undefined ? `${d.who} is out of the crew` : `you're out of ${d.crew}`,
      hustle_paid: () => `the hustle paid off — ${$c(d.pay)}`,
      career_claim: () => `${d.task} — ${$c(d.pay)}${d.capstone ? ` · you cleared the rank of ${d.tier}` : ''}`,
      favor_posted: () => `${d.from} wants ${d.qty} × ${goodName(d.good)} at ${$d(d.district)} — ${$c(d.pay)}`,
      favor_filled: () => `${d.by} ran your ${d.qty} × ${goodName(d.good)} — ${$c(d.pay)} out of escrow`,
      favor_expired: () => `nobody ran your favor — ${$c(d.refund)} back`,
      lead_done: () => `you're their lead today — +${d.bonus} standing${d.streak > 1 ? ` (${d.streak} days running)` : ''}`,
      errand_step: () => `${d.step} of ${d.of} done for ${d.npc}`,
      drill_done: () => `${d.npcName || d.npc}'s drill is done — +${d.xp} ${discName(d.discipline)}`,
      discipline_up: () => `your ${discName(d.discipline)} is level ${d.level} now`,
      soldier_down: () => `${d.name} is gone — ${d.cause}`,
      made: () => `YOU'RE MADE — the city knows your name now`,
      rerolled: () => `a new hand dealt — your build is re-rolled`,
      forged: () => `the ledger speaks — ${d.name ? `born ${d.name}` : 'a build rolled from an unknown hand'}${d.bonus ? ` (+${d.bonus} on the strong suit)` : ''}${d.budgetExtra ? ` (+${d.budgetExtra} to the budget)` : ''}${d.affinity ? ` · schooled in ${d.affinity.name || d.affinity.discipline}` : ''}`,
      fee_credited: () => `your ${String(d.kind || '').replace(/_/g, ' ')} payment landed`,
      store_grant: () => `${d.name} is yours`,
      world_raid_fail: () => `${art(d.npc, 'The')} held — their guns put you in hospital`,
      whacked: () => `${d.from} PUT YOU IN THE GROUND — your line goes on without you`,
      bleeding_out: () => (d.victim && d.by)
        ? `${d.by} put ${d.victim} down — BLEEDING OUT (${d.bleedSeconds || 90}s)`
        : `${d.from} put you down — BLEEDING OUT (${d.bleedSeconds || 90}s for an ally to pull you out)`,
      ally_bleeding: () => `${d.victim} is BLEEDING OUT after ${d.from}'s hit — ${d.bleedSeconds || 90}s to rescue them`,
      target_rescued: () => (d.victim ? `${d.by} pulled ${d.victim} off the pavement before they bled out` : `${d.by} dragged you off the pavement and into the Doc's care`),
      bled_out: () => `${d.victim} bled out — the hit is confirmed`,
      revenge_window: () => `${d.from} punched ${d.gap || 'way'} levels down — you have ${minsTxt(d.windowSeconds ?? (d.windowMinutes != null ? Number(d.windowMinutes) * 60 : 1800))} of free revenge`,
      front_cooling: () => `Your ${d.kind || 'front'} goes cold in under 24h — pay upkeep to keep it running`,
      crew_idle_wages: () => `Your Kitchen crew (${d.crew || 1}) is draining wages with an empty stash`,
      sunday_wire: () => `Sunday Wire — the city kept moving while you were away${d.fronts ? ` (${d.fronts} front${d.fronts === 1 ? '' : 's'} waiting)` : ''}`,
      attack: () => `${d.from} jumped you${d.stolen ? ` — took ${$c(d.stolen)}` : ''}${d.cb ? ` and ${d.cb} crates` : ''}`,
      attempt: () => (d.soldier ? `${d.from} came for your life — your guard soldier ${d.soldier} intercepted the shot${d.kia ? ' and fell in the line of duty' : ''}`
        : d.criticalWound ? `${d.from} shot you — CRITICAL WOUND (${d.dmg} dmg, ${minsTxt(d.hospSeconds || 1200)} in hospital)`
        : `${d.from} came at you and got nothing but knuckles`),
      took_bullet: () => `you took the bullet meant for ${d.for}`,
      guard_saved_you: () => `${d.guard} stepped in front of it — you're still standing`,
      target_guarded: () => `${d.victim} had ${d.guard} on them — the shot went into the bodyguard`,
      bodyguard_hired: () => `${d.by} put you on the payroll — ${$c(d.price)} for ${d.hours}h`,
      bounty_on_you: () => `THERE'S A ${d.kind === 'kill' ? 'KILL' : 'HOSPITAL'} CONTRACT ON YOUR HEAD — ${$c(d.amount)}`,
      contract_offer: () => `you've been named on a ${d.kind === 'kill' ? 'kill' : 'hospital'} contract for ${d.target} — ${$c(d.amount)}`,
      npchit_survived: () => `somebody paid to have you killed and the shooter missed — insure yourself`,
      witness: () => `you saw ${d.killer} put ${d.victim} down`,
      witness_down: () => `the witness against you is gone`,
      hitman_rank: () => `they call you ${d.title} now — ${d.rep} in the book`,
      sacked: () => (d.by ? `${d.by} took ${d.on}'s ${d.front} off the corpse`
        : `you took ${d.name} off ${d.from}'s corpse — the ${d.kind} is yours now`),
      sale: () => `${d.what} sold to ${d.to} — ${$c(d.amt)}`,
      post_given: () => `you're the family's ${d.name} now`,
      contest_resolved: () => (d.won ? `you took ${$d(d.district)} — ${$c(d.staked)} staked`
        : `${d.winner || 'another family'} took ${$d(d.district)} — ${$c(d.back)} of your ${$c(d.staked)} came back`),
      feud_peace_offer: () => `${d.from}'s line is suing for peace${d.tributeCash ? ` — offering ${$c(d.tributeCash)} blood money` : ''}`,
      feud_peace_made: () => `the blood between you and ${d.with}'s line is settled${d.tributePaid ? ` — ${$c(d.tributePaid)} blood money changed hands` : ''}`,
      wire_alert: () => `your wire on ${d.name} — ${d.event === 'hunting_you' ? "they're hunting YOU" : d.event === 'wanted' ? "they've gone WANTED" : 'the Bureau indicted them'}`,
      heist_abandoned: () => `the ${d.job} is off — ${d.reason === 'leader_dead' ? 'the man running it is dead' : 'it fell apart'}`,
      break_abandoned: () => `the break is off — ${d.reason === 'leader_dead' ? 'the man running it is dead' : 'it fell apart'}`,
      raid_abandoned: () => `the raid is off — ${d.reason === 'leader_dead' ? 'the man running it is dead' : 'it fell apart'}`,
      arena_cup_won: () => `🏆 Season ${d.season} Arena Cup champion: ${d.cupName}${d.metricLabel ? ` (${d.metricLabel})` : ''}`,
      alliance_offered: () => `🤝 ${d.by || 'a rival family'} offered your family a sworn alliance (+20% mutual citadel defense)`,
      alliance_signed: () => (d.a && d.b
        ? `🛡 ${d.a} and ${d.b} sealed a sworn alliance`
        : `🛡 your family sealed a sworn alliance with ${d.ally || d.with || 'an ally'} (+20% mutual citadel defense)`),
      alliance_broken: () => (d.gang && d.on
        ? `🗡 ${d.gang} broke their sworn alliance with ${d.on}`
        : `🗡 ${d.by || 'an ally'} broke the sworn alliance with your family`),
      sov_fortified: () => `🛡 ${d.gang || 'a family'} fortified their tier-${d.tier || 1} stronghold in ${$d(d.district)}`,
      sov_sieged: () => (d.win
        ? `🏰 ${d.attacker || 'a rival'} ${d.razed ? 'RAZED' : `breached (now tier ${d.newTier})`} your stronghold in ${$d(d.district)}`
        : `🏰 ${d.attacker || 'a rival'} besieged your stronghold in ${$d(d.district)} — your walls held`),
      ally_sov_sieged: () => `🛡 your ally ${d.ally || 'a family'}'s stronghold in ${$d(d.district)} was besieged by ${d.attacker || 'a rival'}${d.win ? (d.razed ? ' — RAZED' : ' — breached') : ' — held'}`,
      family_war_won: () => (d.respect != null
        ? `⚔ your family defeated ${d.family || 'the rival outfit'} (${d.winner || 'the boss'} sealed it) — +${d.respect} respect`
        : `⚔ ${d.who || 'a family'} defeated ${d.family || 'an outfit'}`),
      world_raid_hot_loot: () => `🔥 Hot Loot from ${art(d.npc)}'s vault: ${d.item}${d.tier ? ` (${d.tier})` : ''}`,
      home_puzzle_host_reward: () => `🏆 ${d.guest || d.by || 'A guest'} solved your hosted ${d.puzzleId || 'room'} briefing — +${d.respect ?? 40} respect${d.trophyBonus ? ' (Trophy Case)' : ''}, +${d.energy ?? 6} energy & +${d.hotLootPity ?? 1} Hot Loot pity`,
      worldgraph_op_complete: () => `🤝 Crew operation completed: ${d.title || 'shared job'}${d.respect ? ` (+${d.respect} respect)` : ''}`,
      ring_big_pot: () => `🃏 High-stakes Ring Poker: ${d.winner || 'a player'} dragged a ${$c(d.pot)} pot at Neon Mile`,
      loan_bounty: () => `🎯 ${d.by || 'A shylock'} put ${d.on || 'a defaulter'}'s loan paper on Wet Work (${$c(d.amount)} ${d.kind || 'kill'})`,
      welsher: () => `💸 ${d.who || 'A debtor'} welshed on ${d.by || 'a shylock'}'s paper — marked WANTED`,
      boxing_main_result: () => `🥊 Main event (${d.card || 'title card'}): ${d.winner || 'winner'} took the win${d.belt ? ' and the belt' : ''}`,
      gp_result: () => `🏁 Grand Prix winner: ${d.winner || 'a racer'} took the ${$c(d.pool)} pool`,
      stakes_result: () => `🐎 Stakes race winner: ${d.winner || 'a thoroughbred'} took the ${$c(d.pool)} purse`,
      speakeasy_standover: () => d.won
        ? `🥃 ${d.by || 'A crew'} shook down ${d.at || 'a speakeasy'}${d.from ? ` (${d.from}'s room)` : ''}`
        : `🥃 ${d.by || 'A crew'} tried to lean on ${d.at || 'a speakeasy'} and bounced off the door`,
      chat: () => `${d.who}: ${d.text}`,
    };
    if (T[t]) { try { return T[t](); } catch { /* fall through */ } }
    const who = d.who || d.by || d.name || d.gang || d.family || d.winner || '';
    const tgt = d.on || d.victim || d.target || '';
    return [who, t.replace(/_/g, ' '), tgt].filter(Boolean).join(' ') || t.replace(/_/g, ' ');
  }

  const api = {
    HUB_BARS,
    renderHubBar,
    renderDistrictHudStrip,
    renderEmpireRollupCard,
    renderCompoundSynergyCard,
    renderDistrictStandingStrip,
    renderTonightsSheet,
    feedText,
  };

  if (typeof window !== 'undefined') window.OmertaUiHubs = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
