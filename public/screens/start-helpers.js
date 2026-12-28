/* Modular Start Here screen helpers extracted from public/index.html (public/screens/). */
(function () {
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderNoviceFocusCard({ lvlNow, firstJobClaimed, caperDone }) {
    const lvl = Number(lvlNow || 1);
    return `
      <section class="card" id="start-novice-focus" style="border-color:var(--gold);background:linear-gradient(180deg,rgba(232,179,75,.08),rgba(14,13,11,.94));margin-bottom:10px">
        <div class="d" style="color:var(--gold);letter-spacing:1.2px;font-size:11px;font-weight:700">FIRST 5 MINUTES · LEVEL ${lvl} → 3</div>
        <h2 style="margin:4px 0 6px">Two moves to get rolling</h2>
        <div class="d" style="margin-bottom:8px">Pull a street job for instant cash &amp; respect, or try today&apos;s 60-second Daily Caper against the AI ghost. Late-game chapters stay tucked away as you climb.</div>
        <div class="row" style="gap:8px;flex-wrap:wrap;justify-content:flex-start">
          <button type="button" class="act prime" data-go-tab="streets">1. Pull a Street Job →</button>
          <button type="button" class="act" id="btn-novice-caper" onclick="var c=document.querySelector('#tab-start [data-ux-progression=&quot;caper&quot;], #tab-start .ux-fl-caper');if(c){c.scrollIntoView({behavior:'smooth',block:'center'});var b=c.querySelector('button.prime,button');if(b)b.focus({preventScroll:true});}">2. Run 60s Daily Caper →</button>
        </div>
        <div class="d" style="margin-top:8px;font-size:11.5px;color:var(--dim)">${firstJobClaimed ? '✓' : '○'} Job #1 &nbsp;·&nbsp; ${caperDone ? '✓' : '○'} Daily Caper &nbsp;·&nbsp; ${lvl >= 3 ? '✓' : '○'} Reach Level 3</div>
      </section>`;
  }

  function renderTonightsThreeMoves(tonight, { canAct = true } = {}) {
    const moves = Array.isArray(tonight?.moves) ? tonight.moves.slice(0, 3) : [];
    if (!moves.length) return '';
    const slotLabel = { quick: '1 · QUICK WIN', session: '2 · 60s CAPER', stretch: '3 · NEXT MARK' };
    return `
      <section class="card" id="start-tonights-3-moves" aria-label="Tonight's 3 Moves" style="margin-bottom:12px;border-color:var(--gold);background:linear-gradient(180deg,rgba(232,179,75,.07),rgba(14,13,11,.94))">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <span class="t" style="color:var(--gold)">Tonight&apos;s 3 Moves</span>
          <span class="d" style="font-size:11.5px">${Number(tonight?.criticalAlertCount || 0) > 0
            ? `<b style="color:var(--bad)">${Number(tonight.criticalAlertCount)} urgent alert${Number(tonight.criticalAlertCount) === 1 ? '' : 's'} below</b>`
            : 'Clear the board at your own pace'}</span>
        </div>
        <div class="grid" style="gap:8px">${moves.map((m, idx) => {
          const isCaper = m.id === 'daily_caper';
          const hasAction = Boolean(m.actionPath);
          const actionDisabled = hasAction && !canAct && m.id !== 'comeback' && m.id !== 'checkin';
          const btn = isCaper
            ? `<button type="button" class="act prime" data-t3-caper="1">${escHtml(m.cta || 'Run Daily Caper')} →</button>`
            : hasAction
              ? `<button type="button" class="act prime" data-t3-method="${escHtml(m.actionMethod || 'POST')}" data-t3-path="${escHtml(m.actionPath)}" data-t3-body="${escHtml(JSON.stringify(m.actionBody || {}))}"${actionDisabled ? ' disabled' : ''}>${escHtml(m.cta || 'Do it')} →</button>`
              : `<button type="button" class="act" data-go-tab="${escHtml(m.tab || 'streets')}">${escHtml(m.cta || 'Open')} →</button>`;
          return `<article class="card" style="margin:0;padding:10px;border-color:${idx === 0 ? 'var(--gold)' : 'var(--line)'}">
            <div class="d" style="font-size:10.5px;letter-spacing:.08em;color:var(--gold);font-weight:700">${escHtml(slotLabel[m.slot] || `MOVE ${idx + 1}`)}</div>
            <div style="font-weight:700;margin:3px 0">${escHtml(m.label || '')}</div>
            <div class="d" style="font-size:12px;margin-bottom:8px">${escHtml(m.detail || '')}</div>
            ${btn}
          </article>`;
        }).join('')}</div>
      </section>`;
  }

  function renderFirstBloodCard(me, { m1Ready = false, canAct = true } = {}) {
    if (!me?.firstBlood?.active || !me.firstBlood.rivalId) return '';
    const rivalName = escHtml(me.firstBlood.rivalName || 'your rival');
    const rivalId = escHtml(me.firstBlood.rivalId);
    const ammo = Number(me.ammo || 0);
    const energy = Number(me.energy || 0);
    const health = Number(me.health ?? 100);
    const hasGun = Boolean(me.gun);
    const ready = canAct && ammo >= 5 && energy >= 25 && health >= 20;
    const blockers = [];
    if (ammo < 5) blockers.push(`need 5 ammo (have ${ammo})`);
    if (energy < 25) blockers.push(`need 25 energy (have ${energy})`);
    if (health < 20) blockers.push('heal above 20 HP');
    return `
      <section class="card" id="start-first-blood-card" style="border-color:var(--blood,#c0392b);background:linear-gradient(180deg,rgba(192,57,43,.11),transparent);margin-bottom:10px">
        <div class="d" style="color:var(--bad);letter-spacing:1.1px;font-size:11px;font-weight:700">LEVEL 3 SHOWDOWN · FIRST BLOOD</div>
        <span class="t" style="color:var(--bad)">🩸 ${rivalName} is talking you down on the street</span>
        <div class="d" style="margin:4px 0 8px">Settle it right here for <b>$2,500</b>, <b>+40 respect</b>, and a free <b>Hip Flask (+3 nerve)</b>.${blockers.length ? ` <span style="color:var(--warn)">Readiness: ${escHtml(blockers.join(' · '))}.</span>` : ''}</div>
        <div class="row" style="gap:8px;flex-wrap:wrap;justify-content:flex-start">
          ${!hasGun && m1Ready ? '<button type="button" class="act prime" data-fb-m1="1">1. Claim Free .25 Pistol (Prove Yourself) →</button>' : ''}
          ${ammo < 5 ? '<button type="button" class="act prime" data-go-tab="garage">Get 5 Ammo in Garage (Boost &amp; Melt) →</button>' : ''}
          <button type="button" class="act${ready ? ' prime' : ''}" data-fb-jump="${rivalId}"${ready ? '' : ' disabled'}>Jump ${rivalName} now →</button>
          <button type="button" class="act" data-go-tab="pvp">Wet Work Roster</button>
        </div>
      </section>`;
  }

  function renderCityOperationsRoadmap() {
    return `<div class="grid">
      <div class="card"><span class="t">L1–5 · Street Foundations</span><div class="d">Crimes, Tonight's Hustle, Bank, Gym, Fieldwork Stories, Rolodex &amp; Mentor, Garage &amp; Market.</div><div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap"><button type="button" class="act" data-go-tab="streets">Streets</button><button type="button" class="act" data-go-tab="streets" data-go-anchor="streets-hustle-card">Hustle</button><button type="button" class="act" data-go-tab="fieldwork">Fieldwork</button><button type="button" class="act" data-go-tab="discover">Rolodex &amp; Mentor</button><button type="button" class="act" data-go-tab="garage">Garage</button><button type="button" class="act" data-go-tab="market">Market</button></div></div>
      <div class="card"><span class="t">L6–15 · Rackets &amp; Logistics</span><div class="d">Kitchen Lab, Fronts &amp; Rackets, Crews, District Atlas, Underworld Fixers, Convoys &amp; Port Boats.</div><div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap"><button type="button" class="act" data-go-tab="kitchen">Kitchen</button><button type="button" class="act" data-go-tab="empire">Empire</button><button type="button" class="act" data-go-tab="crew">Crew</button><button type="button" class="act" data-go-tab="map">District Atlas</button><button type="button" class="act" data-go-tab="life" data-go-anchor="life-underworld-heading">Underworld</button><button type="button" class="act" data-go-tab="port">Port</button><button type="button" class="act" data-go-tab="scores">Convoys</button></div></div>
      <div class="card"><span class="t">L16–30 · Syndicate &amp; Turf</span><div class="d">Family Turf &amp; Policy, Crew Heists, Wet Work, Wire Intrigue &amp; Deeds.</div><div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap"><button type="button" class="act" data-go-tab="family">Family</button><button type="button" class="act" data-go-tab="pvp">Wet Work</button><button type="button" class="act" data-go-tab="wire">Wire</button><button type="button" class="act" data-go-tab="deeds">Deeds</button></div></div>
      <div class="card"><span class="t">L30+ · Commission &amp; Dynasty</span><div class="d">Commission Chamber, Megaprojects, Velvet Rope War Book, Speakeasy &amp; Estate.</div><div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap"><button type="button" class="act" data-go-tab="city">City</button><button type="button" class="act" data-go-tab="den">The Den</button><button type="button" class="act" data-go-tab="speakeasy">Speakeasy</button><button type="button" class="act" data-go-tab="estate">Estate</button><button type="button" class="act" data-go-tab="life">Bloodline</button></div></div>
    </div>`;
  }

  function renderReturnAlertsNudge() {
    return `<div class="card" id="start-alerts-nudge" style="border-color:rgba(232,179,75,.35);margin-bottom:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between"><span class="d" style="font-size:12px"><b style="color:var(--gold)">Never miss a payout or Caper reset:</b> get notified when nerve refills with Rested 2× Respect, someone beats your Caper ghost, or clocks mature.</span><div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="act prime" style="font-size:11.5px;padding:4px 10px" onclick="document.getElementById('btn-alerts')?.click()">Enable Return Alerts</button><button type="button" class="act" id="start-alerts-dismiss" style="font-size:11.5px;padding:4px 8px">Later</button></div></div>`;
  }

  globalThis.OmertaStartHelpers = Object.freeze({
    escHtml,
    renderNoviceFocusCard,
    renderTonightsThreeMoves,
    renderFirstBloodCard,
    renderCityOperationsRoadmap,
    renderReturnAlertsNudge,
  });
})();
