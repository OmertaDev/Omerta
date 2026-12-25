/* Modular Start Here screen helpers extracted from public/index.html (public/screens/). */
(function () {
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderNoviceFocusCard({ lvlNow, firstJobClaimed, hasPath }) {
    return `
      <section class="card" id="start-novice-focus" style="border-color:var(--gold);background:linear-gradient(180deg,rgba(232,179,75,.08),rgba(14,13,11,.94));margin-bottom:10px">
        <div class="d" style="color:var(--gold);letter-spacing:1.2px;font-size:11px;font-weight:700">FIRST 5 MINUTES · LEVEL ${Number(lvlNow || 1)} → 3</div>
        <h2 style="margin:4px 0 6px">Two moves to get rolling</h2>
        <div class="d" style="margin-bottom:8px">Pull a street job for instant cash &amp; respect, or try today&apos;s 60-second Daily Caper against the AI ghost. The rest of the city stays tucked away until Level 3.</div>
        <div class="row" style="gap:8px;flex-wrap:wrap;justify-content:flex-start">
          <button type="button" class="act prime" data-go-tab="streets">1. Pull a Street Job →</button>
          <button type="button" class="act" id="btn-novice-caper" onclick="document.querySelector('#tab-start .ux-caper-card, .ux-caper-panel')?.scrollIntoView?.({behavior:'smooth',block:'center'})">2. Run 60s Daily Caper →</button>
        </div>
        <div class="d" style="margin-top:8px;font-size:11.5px;color:var(--dim)">${firstJobClaimed ? '✓' : '○'} Job #1 &nbsp;·&nbsp; ${hasPath ? '✓' : '○'} Pick a Path &nbsp;·&nbsp; ${Number(lvlNow || 1) >= 3 ? '✓' : '○'} Reach Level 3</div>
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
    return `<div class="card" id="start-alerts-nudge" style="border-color:rgba(232,179,75,.35);margin-bottom:8px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between"><span class="d" style="font-size:12px"><b style="color:var(--gold)">Never miss a payout:</b> get notified when Kitchen cooks finish, Convoys dock, auctions outbid you, or a fresh Daily Caper opens.</span><button type="button" class="act prime" style="font-size:11.5px;padding:4px 10px" onclick="document.getElementById('btn-alerts')?.click()">Enable Return Alerts</button></div>`;
  }

  globalThis.OmertaStartHelpers = Object.freeze({
    escHtml,
    renderNoviceFocusCard,
    renderCityOperationsRoadmap,
    renderReturnAlertsNudge,
  });
})();
