// Read-only presentation helpers. They never submit actions or grant game authority.
(() => {
  const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  const known = v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
  window.PlayerExperience = Object.freeze({
    marketQuote(l, input, me, fees = {}, now = Date.now()) {
      const qty = /^\d+$/.test(String(input)) ? Number(input) : NaN;
      const fail = reason => ({ ready:false, reason, qty, net:null });
      if (!Number.isSafeInteger(qty) || qty < 1) return fail('Enter a whole quantity greater than zero.');
      if (!l || !['good','order'].includes(l.kind)) return fail('Refresh the listing.');
      if (!Number.isFinite(Date.parse(l.expiresAt)) || Date.parse(l.expiresAt) <= now) return fail('This listing expired. Refresh the market.');
      if (!me?.id || !l.sellerId) return fail('Refresh your identity and the listing.');
      if (l.sellerId === me.id) return fail('This is your listing.');
      if (!me.loc || l.district !== me.loc) return fail('Travel to the listed district first.');
      if (number(me.jailSeconds)>0) return fail('Leave jail before trade.');
      const stock = known(l.kind === 'order' ? l.wanted : l.qty), price = known(l.unitPrice);
      if (stock === null || qty > stock || price === null) return fail('Quantity or price is unavailable. Refresh the market.');
      const gross = qty * price;
      if (!Number.isSafeInteger(gross)) return fail('Total is outside the supported range.');
      if (l.kind === 'good') {
        const cap = known(me.cargoCap), cargo = me.cargo;
        if (cap === null || !cargo || Object.values(cargo).some(v=>known(v)===null)) return fail('Refresh your cargo capacity.');
        if (qty > cap - Object.values(cargo).reduce((a,b)=>a+Number(b),0)) return fail('Not enough cargo space for this quantity.');
        const cash = known(me.cash);
        if (cash === null || cash < gross) return fail('Not enough known pocket cash for this quantity.');
        return {ready:true,qty,gross,debit:gross,net:null,after:cash-gross,reason:''};
      }
      if (!me.cargo || known(me.cargo[l.good] ?? 0) < qty) return fail('Not enough goods in your trunk.');
      const bps=known(fees?.takeBps), fee=bps !== null && bps <= 10000 ? Math.ceil(gross*bps/10000) : null;
      const net=fee===null?null:gross-fee, cash=known(me.cash);
      return {ready:true,qty,gross,fee,net,after:cash===null||net===null?null:cash+net,reason:''};
    },
    marketListings(listings, filters = {}) {
      const f = filters || {};
      return (Array.isArray(listings) ? listings : []).filter(l=>(!f.direction || f.direction==='all' || (f.direction==='sell' ? l.kind==='order' : l.kind!=='order'))
        && (!f.kind || f.kind==='all' || l.kind===f.kind)
        && (!f.district || l.district===f.district)).slice().sort((a,b)=>{
          if (f.sort==='expiry') {
            const ta = Date.parse(a.expiresAt), tb = Date.parse(b.expiresAt);
            const va = Number.isFinite(ta) ? ta : Infinity, vb = Number.isFinite(tb) ? tb : Infinity;
            return va === vb ? 0 : va < vb ? -1 : 1;
          }
          const pa = known(a.unitPrice) ?? Infinity, pb = known(b.unitPrice) ?? Infinity;
          return pa === pb ? 0 : pa < pb ? -1 : 1;
        });
    },
    bank(me) {
      const m = me || {};
      const total=known(m.bank), transit=known(m.bankInTransit);
      return {pocket:known(m.cash),total,transit,cleared:total===null||transit===null||transit>total?null:total-transit,seconds:known(m.bankClearSeconds)};
    },
    travel(me, cost, destination, energyCost = 3) {
      cost=known(cost); const cash=known(me?.cash); const energy=known(me?.energy);
      const reason=!me?.id || !me.loc || !destination || cost===null || cash===null ? 'Refresh the travel terms.'
        : destination===me.loc ? 'You are here.'
        : number(me.jailSeconds)>0 ? 'Leave jail before travel.'
        : number(me.hospSeconds)>0 ? 'Recover from the hospital before travel.'
        : number(me.safeSeconds)>0 ? 'Leave the safehouse before travel.'
        : number(me.law?.witproSeconds ?? me.witproSeconds)>0 ? 'Stay put while in witness protection.'
        : (energy!==null && energy < number(energyCost)) ? `Need ${number(energyCost)} energy to travel.`
        : cash<cost ? 'Not enough pocket cash.' : '';
      return {ready:!reason,reason,cost,after:cash===null||cost===null?null:cash-cost};
    },
    defence(me) {
      const m = me || {};
      return [m.gun===undefined?'Gun status unknown.':!m.gun?'No gun carried.':`Gun: ${m.gun.name || m.gun}.`,
        m.vest===undefined?'Protection status unknown.':!m.vest?'No protection worn.':`Protection: ${m.vest.name || m.vest}.`,
        known(m.ammo)===null?'Ammunition unknown.':`Ammunition: ${m.ammo}.`];
    },
    progress(tracks) {
      const tabs={larceny:'streets',commerce:'market',wetwork:'pvp',chemistry:'kitchen',wheels:'garage',seamanship:'port',gambling:'den',muscle:'life',scores:'scores',fists:'boxing'};
      return tracks.map(t=>({...t,tab:tabs[t.id] || 'life',remaining:known(t.xp)===null||known(t.nextAt)===null?null:Math.max(0,Number(t.nextAt)-Number(t.xp))}));
    },
    crew(c, cap) {const members=known(c?.members),capacity=known(cap);return {members,capacity,open:members===null||capacity===null?null:Math.max(0,capacity-members)};},
    activityReceipts(receipts, actor, tab) {return receipts.filter(r=>r.actor===actor && r.tab===tab && (!r.isCurrent || r.isCurrent()));},
    access(me, required) {
      return known(me?.level)===null||known(required)===null?'Refresh to load the access requirement.':Number(me.level)<Number(required)?`Requires level ${required}. You are level ${me.level}.`:'';
    },
    nextUnlock(me, crimes) {
      const next = crimes.filter(c => Number.isFinite(Number(c.lvl)) && Number(c.lvl) > number(me?.level))
        .sort((a,b) => a.lvl-b.lvl);
      if (!next.length) return null;
      return { level: Number(next[0].lvl), names: next.filter(c=>Number(c.lvl)===Number(next[0].lvl)).map(c=>c.name) };
    },
    recovery(me) {
      const m = me || {};
      const flavor = globalThis.OmertaFlavor;
      const jailLine = flavor && typeof flavor.line === 'function'
        ? flavor.line('jail', { seed: m.id || m.jailSeconds || 0 })
        : '';
      const hospLine = flavor && typeof flavor.line === 'function'
        ? flavor.line('hospital', { seed: m.id || m.hospSeconds || 0 })
        : '';
      return [
        number(m.jailSeconds)>0 && { label: jailLine || 'Review prison work and escape options', tab:'pen', seconds:number(m.jailSeconds) },
        number(m.hospSeconds)>0 && { label: hospLine || 'Review recovery at the Doc', tab:'life', seconds:number(m.hospSeconds) },
        number(m.safeSeconds)>0 && { label:'Review your safehouse before returning to the street', tab:'pvp', seconds:number(m.safeSeconds) },
        number(m.law?.witproSeconds ?? m.witproSeconds)>0 && { label:'In witness protection — lay low until the marshals clear you', tab:'law', seconds:number(m.law?.witproSeconds ?? m.witproSeconds) },
      ].filter(Boolean);
    },
    actionReadiness(me, snapshotAt, now = Date.now()) {
      if (typeof me?.id !== 'string' || !me.id.trim()) return [];
      const value = v => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? known(v) : null;
      const snapshot = value(snapshotAt), current = value(now);
      const age = snapshot === null || current === null ? null : current - snapshot;
      const fresh = age !== null && age >= -1000 && age <= 60000;
      const elapsed = fresh ? Math.max(0, age) / 1000 : 0;
      return [['gtaSeconds','Car theft','garage'],['trainSeconds','Training','streets'],
        ['heistSeconds','Heists','scores'],['missionSeconds','Missions','start']].map(([key,label,tab]) => {
        const item = { label, tab, seconds:null, state:'refresh' };
        if (!fresh) return item;
        if (value(me.jailSeconds) > 0) return { ...item, state:'blocked', message:'In jail' };
        const duration = value(me[key]);
        if (duration === null) return item;
        const seconds = Math.max(0, Math.ceil(duration - elapsed));
        // A clock clearing locally needs a new server snapshot; zero in that snapshot only invites review.
        return { ...item, seconds, state:duration === 0 ? 'review' : seconds > 0 ? 'waiting' : 'refresh' };
      });
    },
    waiting(me) {
      const m = me || {};
      const clocks = [['gtaSeconds','Car theft'],['heistSeconds','Heists'],['trainSeconds','Training'],['missionSeconds','Missions']]
        .filter(([key])=>number(m[key])>0).map(([key,label])=>({label,seconds:number(m[key])}));
      const destinations = [];
      if (!number(m.jailSeconds) && !number(m.hospSeconds) && !number(m.safeSeconds) && !number(m.law?.witproSeconds ?? m.witproSeconds)) {
        destinations.push({ tab:'streets',label:'Review crime and trade options' });
        if (!number(m.gtaSeconds)) destinations.push({ tab:'garage',label:'Review car theft' });
        if (!number(m.heistSeconds)) destinations.push({ tab:'scores',label:'Look for a heist role' });
      }
      destinations.push({ tab:'family',label:'Review Family goals' });
      return { clocks, destinations:destinations.slice(0,3) };
    },
    production(operations) {
      return operations.reduce((sum,op)=>({
        activeIncomePerHr:sum.activeIncomePerHr+(op.cold?0:number(op.incomePerHr)),
        upkeepPerHr:sum.upkeepPerHr+number(op.upkeepPerHr),
        pending:sum.pending+number(op.pending), upkeepOwed:sum.upkeepOwed+number(op.upkeepOwed),
        cold:sum.cold+(op.cold?1:0),
      }),{activeIncomePerHr:0,upkeepPerHr:0,pending:0,upkeepOwed:0,cold:0});
    },
    source(kind,seconds) {
      if (number(seconds)<=0) return 'Expired report. Refresh before use.';
      return kind==='informant' ? 'Informant report: bypasses disinformation.' : 'Wiretap report: disinformation can affect these facts.';
    },
    roleLabel(role,stats) { return `${role} (${stats?.[role] || 'role skill'})`; },
    blockerLabel(code) { return ({jailed:'in jail',hospitalized:'in hospital',safehouse:'in hiding',cooldown:'resting',dead:'dead',attempts:'no rescue attempts left',free:'already free'})[code] || 'not ready'; },
    skylineWeenies(me, weenies) {
      const lvl = number(me?.level || 1);
      return (Array.isArray(weenies) ? weenies : []).map((w) => {
        const reqLvl = number(w?.lvl);
        const unlocked = typeof w?.unlocked === 'boolean' ? w.unlocked : lvl >= reqLvl;
        const levelsAway = unlocked ? 0 : Math.max(0, reqLvl - lvl);
        const chair = w?.chair && w.chair.family ? w.chair : null;
        const chairLabel = chair ? (chair.boss ? `${chair.boss} · ${chair.family}` : String(chair.family)) : '';
        return {
          id: String(w?.id || ''),
          name: String(w?.name || ''),
          lvl: reqLvl,
          tab: String(w?.tab || 'streets'),
          tagline: String(w?.tagline || ''),
          unlocked,
          levelsAway,
          statusText: unlocked ? 'Unlocked' : `Unlocks at Level ${reqLvl}`,
          chairLabel,
        };
      });
    },
    skylineNext(me, weenies) {
      const locked = window.PlayerExperience.skylineWeenies(me, weenies)
        .filter((w) => !w.unlocked)
        .sort((a, b) => a.lvl - b.lvl);
      return locked[0] || null;
    },
  });
})();
