/* Personal progression uses server facts; browser keepsakes never grant game rewards. */
(function () {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const count = value => Math.floor(number(value)).toLocaleString();
  const trackTabs = { larceny: 'streets', wetwork: 'pvp', chemistry: 'kitchen', wheels: 'garage',
    seamanship: 'port', gambling: 'den', muscle: 'pvp', commerce: 'streets', scores: 'scores', fists: 'boxing' };
  const tabTracks = { streets: ['larceny', 'commerce'], pvp: ['wetwork', 'muscle'], kitchen: ['chemistry'],
    garage: ['wheels'], races: ['wheels'], port: ['seamanship'], den: ['gambling'], market: ['commerce'],
    scores: ['scores'], boxing: ['fists'], speakeasy: ['muscle'], pen: ['gambling', 'wetwork'] };
  const themes = { amber: 'Old gold', blue: 'Midnight blue', green: 'Bottle green' };
  const covers = { ledger: 'The ledger', skyline: 'City silhouette', dispatch: 'The dispatch' };

  function goals(me, boards) {
    const choices = list(me?.trades).filter(t => t.nextAt != null).map(t => ({
      id: `trade:${t.id}`, kind: 'trade', track: t.id, title: `${t.name} · level ${number(t.lvl) + 1}`,
      target: number(t.nextAt), start: number(t.xp), tab: trackTabs[t.id] || 'life',
    }));
    for (const skill of list(boards.skills?.tree).filter(s => !s.known)) choices.push({
      id: `skill:${skill.id}`, kind: 'skill', skill: skill.id, title: `Learn ${skill.name}`, tab: 'life',
    });
    for (const entry of list(boards.content?.instances).filter(c => ['active', 'forming'].includes(c.status))) choices.push({
      id: `case:${entry.id}`, kind: 'case', caseId: entry.id, title: `Close ${entry.title}`, tab: 'fieldwork',
    });
    return choices;
  }
  function goalStatus(goal, me, boards) {
    if (!goal) return null;
    if (goal.kind === 'trade') {
      const track = list(me?.trades).find(t => t.id === goal.track);
      if (!track) return { pct: 0, text: 'Open the Trades to refresh this goal.', done: false };
      const now = number(track.xp), target = number(goal.target), start = number(goal.start);
      return { pct: Math.max(0, Math.min(100, (now - start) / Math.max(1, target - start) * 100)),
        text: now >= target ? 'Goal reached. Choose your next move.' : `${count(target - now)} XP to go · ${count(now)} / ${count(target)} XP`, done: now >= target };
    }
    if (goal.kind === 'skill') {
      const skill = list(boards.skills?.tree).find(s => s.id === goal.skill);
      const known = !!skill?.known;
      return { pct: known ? 100 : 0, text: known ? 'Learned. Put your new skill to work.' : skill
        ? `${count(skill.cost)} skill points required · ${count(boards.skills?.points?.available)} available`
        : 'Open the Life to refresh skill requirements.', done: known };
    }
    const entry = list(boards.content?.instances).find(c => c.id === goal.caseId);
    const done = entry?.status === 'completed';
    return { pct: done ? 100 : 0, text: done ? 'Case closed. Your record is filed.' : 'Continue your case in Fieldwork (Quest Journal).', done };
  }
  function earnedTitles(me, boards) {
    const titles = new Map();
    const add = (id, title, scope) => { if (title) titles.set(id, { id, title, scope }); };
    for (const t of list(me?.trades)) if (number(t.lvl) > 1) add(`trade:${t.id}`, `${t.rank} · ${t.name}`, 'This character');
    if (number(me?.honor?.value) !== 0) add('honor', me.honor.tier, 'This character');
    for (const g of list(boards.skills?.grandmasteries).filter(g => g.unlocked)) add(`grand:${g.id}`, g.name, 'This character');
    for (const s of list(boards.seasons?.recaps)) add(`season:${s.season}`, s.title, 'Bloodline');
    return [...titles.values()];
  }
  function nextUnlocks(me, rules) {
    return list(rules?.crimes).filter(c => number(c.lvl) > number(me?.level))
      .sort((a, b) => number(a.lvl) - number(b.lvl)).slice(0, 2)
      .map(c => ({ id: c.id, title: c.name, level: number(c.lvl), tab: 'streets', detail: `Costs ${count(c.nerve)} nerve per attempt` }));
  }
  function skillBranches(board) {
    const groups = new Map();
    for (const skill of list(board?.tree)) {
      if (!groups.has(skill.branch)) groups.set(skill.branch, []);
      groups.get(skill.branch).push(skill);
    }
    return [...groups].map(([name, nodes]) => ({ name, nodes: nodes.sort((a, b) => number(a.tier) - number(b.tier)).map((skill, i, branch) => {
      const parent = branch[i - 1];
      return { ...skill, parent: parent?.name || null,
        available: !skill.known && (!parent || parent.known) && number(skill.cost) <= number(board?.points?.available) };
    }) }));
  }
  function milestoneChanges(before, after) {
    if (!before?.id || before.id !== after?.id) return [];
    const changes = [];
    if (number(after.level) > number(before.level)) changes.push({ id: `level:${after.id}:${after.level}`,
      title: `Level ${count(before.level)} → ${count(after.level)}`, detail: after.leveled?.rank || 'Your name carries further.', tab: 'streets', kind: 'level' });
    for (const track of list(after.trades)) {
      const old = list(before.trades).find(t => t.id === track.id);
      if (old && number(track.lvl) > number(old.lvl)) changes.push({ id: `trade:${after.id}:${track.id}:${track.lvl}`,
        title: `${track.name}: ${old.rank} L${count(old.lvl)} → ${track.rank} L${count(track.lvl)}`,
        detail: `${count(track.xp)} XP earned in this trade.`, tab: trackTabs[track.id] || 'life', kind: 'trade' });
    }
    return changes;
  }
  function seasonKeepsakeSvg(name, season) {
    const xml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    }[character]));
    return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600" viewBox="0 0 900 600" role="img" aria-labelledby="title description">
  <title id="title">OMERTÀ — ${xml(name)} · Season ${xml(count(season.season))}</title>
  <desc id="description">A season dossier with a city silhouette and portrait outline. ${xml(season.title || 'Your season')}. Level ${xml(count(season.level))}, ${xml(count(season.kills))} kills, ${xml(count(season.prestigeGained))} prestige gained.</desc>
  <rect width="900" height="600" fill="#13110e"/>
  <path d="M0 168h48V98h46v70h34V60h68v108h24V122h48v46h42V84h52v84h29V33h62v135h36V108h58v60h29V74h46v94h39V114h62v54h27V48h73v120h35V99h56v69h47V140h49v460H0Z" fill="#211e17"/>
  <path d="M410 33V15m317 33V28M71 110v18m76-52v18m31 19v18m140-34v19m98-66v17m23 20v17m179 21v20m88-70v18m25 29v18m69 5v19" stroke="#51452e" stroke-width="3"/>
  <rect x="28" y="28" width="844" height="544" rx="2" fill="none" stroke="#8a7145"/>
  <rect x="40" y="40" width="820" height="520" fill="none" stroke="#3e3526"/>
  <text x="66" y="91" fill="#d6bc87" font-family="Georgia,serif" font-size="37" letter-spacing="7">OMERTÀ</text>
  <text x="68" y="120" fill="#a5987d" font-family="sans-serif" font-size="11" letter-spacing="4">YOUR NAME IN THE CITY</text>
  <path d="M66 145h768" stroke="#705b38"/>
  <g transform="translate(679 75) rotate(-7)"><rect width="143" height="36" fill="none" stroke="#d6bc87"/><text x="71.5" y="24" text-anchor="middle" fill="#d6bc87" font-family="sans-serif" font-size="15" letter-spacing="2">SEASON ${xml(count(season.season))}</text></g>
  <rect x="66" y="182" width="164" height="210" fill="#1a1712" stroke="#5f5036"/>
  <g transform="translate(79 195)" fill="none" stroke="#9a8460" stroke-width="2">
    <path d="M12 175c3-37 23-54 56-54s54 17 58 54M50 113l18 25 18-25M68 138v37M52 109v15m33-15v15"/>
    <path d="M42 60v21c0 23 12 35 26 35s26-12 26-35V60M31 61h74M43 57l7-28 19 5 17-5 9 28Z"/>
    <path d="M44 80h15m19 0h14M62 100h12" opacity=".7"/>
  </g>
  <text x="148" y="416" text-anchor="middle" fill="#a5987d" font-family="sans-serif" font-size="10" letter-spacing="2">BLOODLINE ARCHIVE</text>
  <text x="268" y="211" fill="#a5987d" font-family="sans-serif" font-size="11" letter-spacing="3">FILED FOR</text>
  <text x="268" y="251" fill="#eee0c1" font-family="Georgia,serif" font-size="33">${xml(name)}</text>
  <text x="268" y="304" fill="#d6bc87" font-family="Georgia,serif" font-size="25">${xml(season.title || 'Your name in the city')}</text>
  <path d="M268 325h550" stroke="#51452e"/>
  <text x="268" y="359" fill="#a5987d" font-family="sans-serif" font-size="10" letter-spacing="2">LEVEL REACHED</text>
  <text x="461" y="359" fill="#a5987d" font-family="sans-serif" font-size="10" letter-spacing="2">KILLS</text>
  <text x="645" y="359" fill="#a5987d" font-family="sans-serif" font-size="10" letter-spacing="2">PRESTIGE GAINED</text>
  <text x="268" y="405" fill="#eee0c1" font-family="Georgia,serif" font-size="40">${xml(count(season.level))}</text>
  <text x="461" y="405" fill="#eee0c1" font-family="Georgia,serif" font-size="40">${xml(count(season.kills))}</text>
  <text x="645" y="405" fill="#eee0c1" font-family="Georgia,serif" font-size="40">${xml(count(season.prestigeGained))}</text>
  <path d="M66 459h768" stroke="#705b38"/>
  <text x="66" y="495" fill="#b8a98c" font-family="Georgia,serif" font-size="16" font-style="italic">The season ends. The name stays in the book.</text>
  <text x="66" y="532" fill="#8e826c" font-family="sans-serif" font-size="10" letter-spacing="2">A KEEPSAKE OF YOUR RECORDED SEASON · DISPLAY ONLY</text>
</svg>`;
  }
  const actorKey = me => me?.id ? `${me.id}:${me.generation ?? 1}` : '';
  function openingUpgrades(me, board) {
    return list(board?.openingUpgrades).filter(item => item && typeof item.id === 'string' && /^[a-z0-9_-]{1,80}$/.test(item.id)
      && ['muscle', 'cunning', 'speed'].includes(item.stat) && Number.isFinite(item.cost?.total) && item.cost.total > 0
      && typeof item.name === 'string' && item.name.length <= 100 && Number.isFinite(item.boost) && item.boost > 0
      && ['price', 'fee', 'tax'].every(key => Number.isFinite(item.cost[key]) && item.cost[key] >= 0)
      && !list(me?.assets).includes(item.id));
  }
  const validOpening = (plan, actor) => plan && plan.actor === actor && typeof plan.startedAt === 'string'
    && Number.isFinite(Date.parse(plan.startedAt)) && openingUpgrades({}, { openingUpgrades: [plan.asset] }).length === 1
    && (!plan.job || typeof plan.job.name === 'string' && plan.job.name.length <= 100 && Number.isFinite(plan.job.take) && plan.job.take > 0)
    && (!plan.purchase || plan.job && Number.isFinite(plan.purchase.spent) && plan.purchase.spent > 0)
    && (!plan.gain || plan.purchase && plan.gain.stat === plan.asset.stat && Number.isFinite(plan.gain.before) && Number.isFinite(plan.gain.after) && plan.gain.after > plan.gain.before);
  function openingReceipt(plan, receipt, before, after, result) {
    const body = result?.body || {}, actor = actorKey(after), key = String(receipt?.feedbackId ?? receipt?.id ?? '');
    if (!actor || !validOpening(plan, actor) || actorKey(before) !== actor || receipt?.actor !== actor
      || receipt?.isCurrent?.() === false || receipt?.resourceCurrent === false || receipt?.feedbackState !== 'confirmed'
      || typeof receipt.resourceCurrent === 'function' && !receipt.resourceCurrent()
      || receipt?.state !== 'success' || receipt?.method !== 'POST' || result?.code !== 200 || body.ok !== true
      || !Number.isFinite(Date.parse(receipt.atIso)) || Date.parse(receipt.atIso) < Date.parse(plan.startedAt)
      || !key || key.length > 120 || list(plan.seen).includes(key)) return plan;
    const next = { ...plan, seen: [...list(plan.seen), key].slice(-80) };
    if (!plan.job && /^\/v1\/crimes\/[a-z0-9_-]+$/.test(receipt.path || '') && body.success === true
      && (!body.decisionContext || (body.decisionContext.crimeId === receipt.path.split('/').pop()
        && Number.isFinite(Date.parse(body.decisionContext.projectedAt))
        && Date.parse(body.decisionContext.projectedAt) >= Date.parse(plan.serverStartedAt || plan.startedAt)))
      && number(body.take) > 0 && Number(after.cash) > Number(before.cash)) {
      next.job = { name: String(receipt.label || 'A street job').slice(0, 100), take: number(body.take), at: receipt.atIso || new Date().toISOString() };
    }
    if (plan.job && !plan.purchase && receipt.path === `/v1/assets/${plan.asset?.id}/buy` && body.asset === plan.asset.id
      && Array.isArray(before.assets) && Array.isArray(after.assets)
      && !before.assets.includes(plan.asset.id) && after.assets.includes(plan.asset.id)
      && Number(before.cash) > Number(after.cash) && number(body.spent) > 0) {
      next.purchase = { spent: number(body.spent), at: receipt.atIso || new Date().toISOString() };
      const previous = Number(before.eff?.[plan.asset.stat]), current = Number(after.eff?.[plan.asset.stat]);
      if (Number.isFinite(previous) && Number.isFinite(current) && current > previous)
        next.gain = { stat: plan.asset.stat, before: previous, after: current };
    }
    return next;
  }
  function formatCaperShareText(best, cap, origin = '') {
    if (!best) return '';
    const seed = String(best.seedCode || cap?.seedCode || '').trim();
    const total = Math.max(1, number(best.totalStops || cap?.totalStops || 5));
    const hist = list(best.history);
    const cells = [];
    for (let i = 0; i < total; i++) {
      const h = hist[i];
      if (!h) cells.push('⬜');
      else if (h.outcome === 'busted') cells.push('🟥');
      else if (h.outcome === 'missed') cells.push('🟨');
      else if (h.play === 'loud') cells.push('🔥');
      else cells.push('🟩');
    }
    const stopsCleared = hist.filter(h => h && h.outcome === 'clean').length;
    const scoreTxt = count(best.score);
    const medals = cap?.medals;
    const medalTag = medals && number(best.score) >= number(medals.gold)
      ? ' · 🥇 Gold'
      : medals && number(best.score) >= number(medals.silver)
        ? ' · 🥈 Silver'
        : medals && number(best.score) >= number(medals.bronze)
          ? ' · 🥉 Bronze'
          : '';
    const cmp = cap?.ghostComparison;
    const ghostLine = cmp?.ghostName
      ? (cmp.beatGhost
        ? `Beat ${cmp.ghostName} by +${count(cmp.delta)} pts`
        : `${count(Math.abs(cmp.delta))} pts behind ${cmp.ghostName}`)
      : (cap?.leaderboard && !cap.leaderboard.topHuman ? 'Claimed #1 Human on today’s seed' : 'Same 5-stop seed for humans & AI');
    const url = best.sharePath ? `${origin || ''}${best.sharePath}` : '';
    return [
      `OMERTÀ Daily Caper #${seed}`,
      `${cells.join('')} · ${scoreTxt} pts (${stopsCleared}/${total} clean)${medalTag}`,
      ghostLine,
      url,
    ].filter(Boolean).join('\n');
  }
  function caperGhostSplit(run, ghost) {
    if (!run) return null;
    const total = Math.max(1, number(run.totalStops || 5));
    const hist = list(run.history);
    const cells = [];
    for (let i = 0; i < total; i++) {
      const h = hist[i];
      if (!h) cells.push('⬜');
      else if (h.outcome === 'busted') cells.push('🟥');
      else if (h.outcome === 'missed') cells.push('🟨');
      else if (h.play === 'loud') cells.push('🔥');
      else cells.push('🟩');
    }
    const resolvedCount = hist.length;
    const lastStep = resolvedCount > 0 ? hist[resolvedCount - 1] : null;
    let ghostPace = null;
    const gHist = list(ghost?.history);
    if (ghost?.name && resolvedCount > 0 && gHist.length > 0) {
      const ghostAtStop = gHist.slice(0, resolvedCount).reduce((sum, entry) => sum + number(entry?.pointsDelta), 0);
      const yourScore = number(run.score);
      const delta = yourScore - ghostAtStop;
      ghostPace = {
        ghostName: String(ghost.name),
        isAgent: Boolean(ghost.isAgent),
        stopCount: resolvedCount,
        ghostScoreAtStop: ghostAtStop,
        yourScore,
        delta,
        ahead: delta >= 0,
      };
    }
    return { strip: cells.join(''), resolvedCount, lastStep, ghostPace };
  }
  function formatTimeUntil(iso, nowMs = Date.now()) {
    const target = Date.parse(String(iso || ''));
    if (!Number.isFinite(target)) return '';
    const leftMin = Math.max(1, Math.ceil((target - nowMs) / 60000));
    const hrs = Math.floor(leftMin / 60);
    const mins = leftMin % 60;
    return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
  }
  window.OmertaProgressionModel = { goals, goalStatus, earnedTitles, nextUnlocks, skillBranches, milestoneChanges, openingUpgrades, openingReceipt, formatCaperShareText, caperGhostSplit, formatTimeUntil };

  window.createOmertaProgression = function ({ getState, read, action, navigate, notify, workspace }) {
    let scope = '', character = '', data = {}, boards = {}, loaded = {}, pending = {}, failed = {}, revision = 0, lastTab = '';
    let characterViews = [];
    const openPanels = new Map(), priorRecords = new Map();
    const document = window.document;
    const el = (tag, cls, text) => {
      const node = document.createElement(tag); if (cls) node.className = cls;
      if (text !== undefined) node.textContent = String(text); return node;
    };
    const button = (text, run, cls = '') => {
      const node = el('button', `act ux-progress-button ${cls}`, text); node.type = 'button';
      node.addEventListener('click', run); return node;
    };
    function activeScope() {
      const state = getState();
      return state.me?.id ? String(state.me.accountId || state.accountId || state.me.id) : '';
    }
    function ensureScope() {
      const next = activeScope();
      if (next === scope) {
        if (character !== actorKey(getState().me)) { character = actorKey(getState().me); characterViews = []; priorRecords.clear(); boards = {}; loaded = {}; pending = {}; failed = {}; lastTab = ''; revision++; }
        return !!scope;
      }
      character = actorKey(getState().me);
      characterViews = [];
      priorRecords.clear();
      scope = next; boards = {}; loaded = {}; pending = {}; failed = {}; lastTab = ''; openPanels.clear(); revision++;
      let stored = null;
      try {
        const raw = window.localStorage.getItem(`omerta_progression_v1:${scope}`);
        if (raw) stored = JSON.parse(raw);
      } catch { stored = null; }
      const synced = workspace?.get?.('progression', {});
      data = stored && typeof stored === 'object' && !Array.isArray(stored)
        ? stored
        : synced && typeof synced === 'object' && !Array.isArray(synced)
          ? { ...synced }
          : {};
      data.visits = data.visits && typeof data.visits === 'object' && !Array.isArray(data.visits) ? data.visits : {};
      data.scrapbook = list(data.scrapbook).filter(x => x && typeof x.id === 'string').slice(-100);
      data.records = data.records && typeof data.records === 'object' ? data.records : {};
      document.querySelectorAll('[data-ux-progression]').forEach(node => node.remove());
      return !!scope;
    }
    function save(passive = false) {
      if (!scope) return;
      workspace?.set('progression', data, { passive });
      try { window.localStorage.setItem(`omerta_progression_v1:${scope}`, JSON.stringify(data)); } catch { /* browser storage is optional */ }
    }
    function remember(entry) {
      if (data.scrapbook.some(item => item.id === entry.id)) return false;
      data.scrapbook.push({ ...entry, at: new Date().toISOString() });
      data.scrapbook = data.scrapbook.slice(-100); return true;
    }
    const endpoint = { mastery: '/v1/mastery', skills: '/v1/skills', underworld: '/v1/underworld',
      collection: '/v1/collection', seasons: '/v1/season/recap', content: '/v1/content', mysteries: '/v1/worldgraph/mysteries',
      tactics: '/v1/ux/tactics', horizons: '/v1/ux/horizons', caper: '/v1/caper', comeback: '/v1/comeback', referendum: '/v1/referendum',
      cashAuction: '/v1/auction/cash' };
    const urlParams = (() => { try { return new URLSearchParams(window.location.search); } catch { return new URLSearchParams(); } })();
    const initialCaperSeed = urlParams.get('caper') || '';
    const initialCaperGhost = urlParams.get('ghost') || '';
    const initialCaperAuto = urlParams.get('caperAuto') === '1';
    const initialCaperPlay = (() => {
      const fromUrl = String(urlParams.get('caperPlay') || '').toLowerCase();
      if (['quiet', 'standard', 'loud'].includes(fromUrl)) return fromUrl;
      try {
        const fromStore = String(window.sessionStorage.getItem('omerta_caper_first_play') || '').toLowerCase();
        if (['quiet', 'standard', 'loud'].includes(fromStore)) return fromStore;
      } catch { /* ignore */ }
      return '';
    })();
    let caperAutoFocused = false;
    let caperAutoStarted = false;
    let lastSharedBuildCode = '';
    function endpointFor(key) {
      if (key === 'booth') return `/v1/speakeasy/${encodeURIComponent(getState().me?.loc || 'docks')}/booth`;
      if (key === 'caper' && (initialCaperSeed || initialCaperGhost)) {
        const q = new URLSearchParams();
        if (initialCaperSeed) q.set('seedCode', initialCaperSeed);
        if (initialCaperGhost) q.set('ghost', initialCaperGhost);
        return `/v1/caper?${q.toString()}`;
      }
      return endpoint[key];
    }
    function observe(path, body) {
      if (!ensureScope()) return;
      if (path === '/v1/me' && body?.character && actorKey(body.character) === character) { rememberCharacter(body.character); return; }
      const basePath = String(path || '').split('?')[0];
      const dayBody = basePath === '/v1/day'
        ? body
        : (basePath === '/v1/home' && body?.day && typeof body.day === 'object' ? body.day : null);
      if (dayBody && typeof dayBody === 'object') {
        if (dayBody.tonight?.comeback) { boards.comeback = dayBody.tonight.comeback; loaded.comeback = Date.now(); }
        if (dayBody.tonight?.todayCaperCode && !boards.caper) boards.caperPreview = { seedCode: dayBody.tonight.todayCaperCode };
        if (dayBody.tonight?.marquee) boards.marquee = dayBody.tonight.marquee;
        if (dayBody.tonight?.weeklyCircuit) boards.weeklyCircuit = dayBody.tonight.weeklyCircuit;
        if (dayBody.tonight?.weeklyRival !== undefined) boards.weeklyRival = dayBody.tonight.weeklyRival;
        if (dayBody.tonight && Object.hasOwn(dayBody.tonight, 'cashAuction')) {
          boards.cashAuction = dayBody.tonight.cashAuction || null;
          loaded.cashAuction = Date.now();
        }
        if (dayBody.horizons && !boards.horizons) { boards.horizons = dayBody.horizons; loaded.horizons = Date.now(); }
        if (basePath === '/v1/day') return;
      }
      if (/^\/v1\/worldgraph\/mysteries\/[^/]+$/.test(basePath) && body?.status === 'completed' && body?.graph?.id) {
        remember({ id: `case:${body.graph.id}`, title: body.graph.title || body.graph.id, detail: 'Case closed · server record', kind: 'case', tab: 'fieldwork' });
        save(true); return;
      }
      const key = Object.keys(endpoint).find(k => basePath === endpoint[k]) || (/^\/v1\/speakeasy\/[^/]+\/booth$/.test(basePath) ? 'booth' : '');
      if (!key || !body || typeof body !== 'object') return;
      if (key === 'tactics' && body.tactics?.characterId !== getState().me?.id) return;
      boards[key] = key === 'tactics'
        ? { openingUpgrades: list(body.tactics.openingUpgrades), generatedAt: body.tactics.generatedAt, synergies: body.tactics.synergies || null }
        : body;
      loaded[key] = Date.now(); delete failed[key];
      if (key === 'seasons') for (const s of list(body.recaps)) remember({ id: `season:${s.season}`,
        title: `Season ${s.season} · ${s.title || 'Your season'}`, detail: `Level ${s.level} · ${count(s.prestigeGained)} prestige gained`, kind: 'season', tab: 'life' });
      if (key === 'content') for (const c of list(body.instances).filter(c => c.status === 'completed')) remember({
        id: `case:${c.id}`, title: c.title, detail: 'Case closed · server record', kind: 'case', tab: 'fieldwork' });
      if (key === 'mysteries') for (const m of list(body.mysteries || body.graphs).filter(m => m.status === 'completed')) remember({
        id: `case:${m.graphId || m.id}`, title: m.title || m.graphId || m.id, detail: 'Case closed · server record', kind: 'case', tab: 'fieldwork' });
      save(true);
    }
    function rememberCharacter(me) {
      if (actorKey(me) !== character || !Array.isArray(me.assets) || !me.eff) return;
      const entry = { actor: character, cash: Number(me.cash), assets: [...me.assets], eff: { ...me.eff }, stats: { ...me.stats } };
      const signature = JSON.stringify(entry);
      if (characterViews.at(-1)?.signature === signature) return;
      characterViews.push({ ...entry, signature }); characterViews = characterViews.slice(-8);
    }
    function fullOperationView(snapshot) {
      if (!snapshot || actorKey(snapshot) !== character) return snapshot;
      const view = [...characterViews].reverse().find(entry => entry.actor === character && entry.cash === Number(snapshot.cash)
        && ['muscle', 'cunning', 'speed'].every(stat => !Number.isFinite(snapshot[stat]) || Number(snapshot[stat]) === Number(entry.stats[stat])));
      return view ? { ...snapshot, assets: view.assets, eff: view.eff } : snapshot;
    }
    async function load(key) {
      if (loaded[key] && Date.now() - loaded[key] < 60000) return;
      if (pending[key]) return pending[key];
      const requestedScope = scope, requestedActor = character, requestedRevision = revision;
      const targetUrl = endpointFor(key);
      if (!targetUrl) return;
      pending[key] = Promise.resolve(read(targetUrl)).then(response => {
        if (requestedScope !== activeScope() || requestedActor !== actorKey(getState().me) || requestedRevision !== revision) return;
        if (response.code === 200) {
          if (key === 'tactics' && (response.body?.tactics?.characterId !== getState().me?.id
            || !Number.isFinite(Date.parse(response.body?.tactics?.generatedAt)))) throw new Error('Upgrade quote unavailable');
          observe(targetUrl, response.body);
        }
        else failed[key] = true;
      }).catch(() => { if (requestedScope === activeScope() && requestedActor === actorKey(getState().me) && requestedRevision === revision) failed[key] = true; })
        .finally(() => { if (requestedScope === scope && requestedActor === character && requestedRevision === revision) delete pending[key]; });
      return pending[key];
    }
    async function runPost(path, body, label, refreshKeys = []) {
      if (typeof action !== 'function') return null;
      const res = await action('POST', path, body || {}, { label });
      if (res && res.code >= 200 && res.code < 300) {
        for (const k of refreshKeys) loaded[k] = 0;
        await Promise.all(refreshKeys.map(load));
        await render();
      }
      return res;
    }
    const TOP_SLOT_ORDER = ['comeback', 'caper', 'horizons', 'marquee'];
    function mount(parent, key, factory, opts = {}) {
      if (!parent) return;
      const { primary = false, position = 'append' } = opts;
      let host = parent.querySelector(`[data-ux-progression="${key}"]`);
      const me = getState().me;
      const signature = JSON.stringify([{ id: me?.id, name: me?.name, generation: me?.generation,
        level: me?.level, loc: me?.loc, honor: me?.honor, trades: me?.trades, cash: me?.cash, assets: me?.assets, eff: me?.eff }, boards, data, failed, key, primary, position]);
      if (host?.dataset.signature === signature) return;
      // Do not replace a form while its user is interacting with it.
      if (host && host.contains(document.activeElement) && /^(SELECT|INPUT)$/.test(document.activeElement.tagName)) return;
      if (!host) {
        host = el('section', 'ux-progression');
        host.dataset.uxProgression = key;
        if (primary) host.dataset.uxPrimary = 'true';
        if (position === 'top') {
          const rank = TOP_SLOT_ORDER.indexOf(key);
          let anchor = null;
          if (rank > 0) {
            for (let i = rank - 1; i >= 0; i--) {
              const prev = parent.querySelector(`:scope > [data-ux-progression="${TOP_SLOT_ORDER[i]}"]`);
              if (prev) { anchor = prev; break; }
            }
          }
          // Keep Step-1 rookie first-job card #1 above the fold; place Daily Caper & Horizons right below it.
          if (!anchor && key !== 'comeback') {
            const firstJob = parent.querySelector(':scope > #start-first-job-card');
            if (firstJob) anchor = firstJob;
          }
          if (anchor) anchor.after(host);
          else parent.prepend(host);
        } else {
          parent.append(host);
        }
      } else if (primary && host.dataset.uxPrimary !== 'true') {
        host.dataset.uxPrimary = 'true';
      }
      host.dataset.signature = signature;
      host.querySelectorAll('details').forEach(node => openPanels.set(`${key}:${node.dataset.panel}`, node.open));
      host.replaceChildren(factory());
      host.querySelectorAll('details').forEach(node => {
        const panelKey = `${key}:${node.dataset.panel}`;
        if (openPanels.has(panelKey)) node.open = openPanels.get(panelKey);
        node.addEventListener('toggle', () => openPanels.set(panelKey, node.open));
      });
    }
    function heading(title, note) {
      const node = el('div', 'ux-progress-heading'); node.append(el('h3', '', title));
      if (note) node.append(el('small', '', note)); return node;
    }
    function details(title, id, note) {
      const node = el('details', 'ux-progress-details'); node.dataset.panel = id;
      const summary = el('summary', '', title); node.append(summary);
      if (note) node.append(el('p', 'ux-progress-note', note)); return node;
    }
    function bar(pct, label) {
      const node = el('div', 'ux-progress-meter'); node.setAttribute('role', 'progressbar');
      node.setAttribute('aria-label', label); node.setAttribute('aria-valuemin', '0'); node.setAttribute('aria-valuemax', '100');
      node.setAttribute('aria-valuenow', String(Math.round(pct))); const fill = el('span'); fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      node.append(fill); return node;
    }
    async function go(tab, selector) {
      await navigate(tab);
      if (selector) {
        const target = document.querySelector(selector);
        if (target) {
          for (let parent = target; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
          const focus = target.matches('details') ? target.querySelector(':scope > summary') : target;
          focus.scrollIntoView({ block: 'center', behavior: 'auto' }); focus.focus({ preventScroll: true });
        }
      }
    }
    function selectControl(label, options, selected, onChange) {
      const wrap = el('label', 'ux-progress-field'); wrap.append(el('span', '', label));
      const select = el('select'); select.setAttribute('aria-label', label);
      for (const option of options) { const node = el('option', '', option.title); node.value = option.id; select.append(node); }
      select.value = selected || ''; select.addEventListener('change', () => { const value = select.value; select.blur(); onChange(value); }); wrap.append(select); return wrap;
    }
    function pin(goal) { data.goal = goal || null; save(); render(); if (goal) notify(`Goal pinned: ${goal.title}`); }
    function goalPicker() {
      const root = el('div'), choices = goals(getState().me, boards);
      root.append(selectControl('Choose your next achievement', [{ id: '', title: 'Choose a goal' }, ...choices], data.goal?.id,
        value => pin(choices.find(goal => goal.id === value))));
      root.append(el('p', 'ux-progress-note', 'Pinned goals and cosmetic choices are saved for your account in this browser.'));
      if (!boards.skills || !boards.content) root.append(button('Include skills and cases', async event => {
        const btn = event.currentTarget;
        btn.disabled = true;
        try {
          await Promise.all(['skills', 'content'].filter(key => !boards[key]).map(load));
          await render();
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      }));
      return root;
    }
    function goalTracker() {
      const root = el('div', 'ux-goal-card'), goal = data.goal, me = getState().me;
      root.append(heading('Your next achievement', 'Personal goal'));
      if (!goal) { const picker = details('Pin a goal', 'goal-picker'); picker.append(goalPicker()); root.append(picker); return root; }
      const status = goalStatus(goal, me, boards);
      root.append(el('strong', '', goal.title), el('p', 'ux-progress-note', status.text), bar(status.pct, goal.title));
      const actions = el('div', 'ux-progress-actions');
      actions.append(button(status.done ? 'Review achievement' : 'Work toward this', () => go(goal.tab || 'life')));
      actions.append(button('Change goal', () => { data.goal = null; save(); render(); })); root.append(actions);
      if (goal.tab === getState().currentTab && !status.done) root.append(el('p', 'ux-goal-context', goal.kind === 'trade'
        ? `Actions here can develop ${list(me.trades).find(t => t.id === goal.track)?.name || 'this trade'}. Successful qualifying actions award the XP shown in your result.`
        : 'Your pinned achievement is available on this screen.'));
      return root;
    }
    function unlockPreview() {
      const me = getState().me, root = el('div', 'ux-unlock-preview');
      root.append(heading('Your next opening', 'Unlocked by progress'));
      const unlocks = nextUnlocks(me, getState().rules);
      if (!unlocks.length) root.append(el('p', 'ux-progress-note', 'Your next trade milestone can deepen a perk. Pick a trade below to make it your goal.'));
      for (const unlock of unlocks) {
        const row = el('article', 'ux-unlock-row'); row.append(el('strong', '', unlock.title),
          el('span', '', `Level ${unlock.level} · ${count(unlock.level - number(me.level))} levels away`), el('small', '', unlock.detail)); root.append(row);
      }
      const abilities = list(boards.skills?.actives).filter(a => a.unlocked);
      if (abilities.length) root.append(button('Try an unlocked ability', () => go('life', '[data-active]')));
      const recent = data.scrapbook.filter(entry => entry.kind === 'level').slice(-1)[0];
      if (recent) {
        const opened = list(getState().rules?.crimes).filter(c => number(c.lvl) === number(me.level));
        if (opened.length) root.append(button(`Try ${opened[0].name}`, () => go('streets')));
      }
      return root;
    }
    function treePanel() {
      const root = details('Your connected skill tree', 'tree', 'Lines connect each prerequisite to the skill it opens. Skills and active abilities belong to this character.');
      const branches = el('div', 'ux-skill-branches');
      for (const branch of skillBranches(boards.skills)) {
        const column = el('div', 'ux-skill-branch'); column.append(el('h4', '', branch.name));
        const chain = el('ol', 'ux-skill-chain');
        for (const skill of branch.nodes) {
          const node = el('li', `ux-skill-node ${skill.known ? 'is-earned' : skill.available ? 'is-available' : 'is-locked'}`);
          node.append(el('span', 'ux-skill-state', skill.known ? 'Learned' : skill.available ? 'Available' : 'Locked'), el('strong', '', skill.name), el('p', '', skill.desc));
          if (skill.parent) node.append(el('small', '', `Requires ${skill.parent}`));
          node.append(el('small', '', `${count(skill.cost)} points${number(skill.tier) === 4 ? ' · Capstone' : ''}`));
          if (!skill.known) node.append(button(skill.available ? 'Review and learn' : 'Review requirements', () => go('life', `[data-learn="${CSS.escape(skill.id)}"]`)));
          chain.append(node);
        }
        column.append(chain); branches.append(column);
      }
      root.append(branches); return root;
    }
    function permanencePanel() {
      const root = el('div', 'ux-permanence-grid'), me = getState().me;
      const current = el('article'); current.append(el('span', 'ux-scope-label', 'This character'), el('strong', '', 'The work you do today'),
        el('p', '', `Level ${count(me.level)}, learned skills and NPC standing belong to this life. Trade schooling passes on at the inheritance rate shown on the Trades board.`));
      const lasting = el('article'); lasting.append(el('span', 'ux-scope-label is-lasting', 'Bloodline'), el('strong', '', 'A name that lasts'),
        el('p', '', `Generation ${count(me.generation)} · ${count(boards.mastery?.legend?.total)} lifetime trade XP. Your collection, season records and estate survive through your heirs.`));
      root.append(current, lasting); return root;
    }
    function npcPanel() {
      const root = details('The people who know your name', 'npcs', 'Standing belongs to this character. Earn the next introduction through the business listed below.');
      const grid = el('div', 'ux-npc-grid'), thresholds = list(boards.underworld?.thresholds).map(number).sort((a, b) => a - b);
      for (const npc of list(boards.underworld?.npcs)) {
        const row = el('article', 'ux-npc-card'); const image = el('img'); image.src = `/v1/art/npc/${encodeURIComponent(npc.id)}`; image.alt = ''; image.loading = 'lazy';
        row.append(image, el('strong', '', npc.name), el('span', '', `${count(npc.standing)} standing · tier ${count(npc.tier)}`));
        const next = thresholds.find(value => value > number(npc.standing));
        row.append(el('p', '', next == null ? 'You have earned their highest standing tier.' : `${count(next - number(npc.standing))} standing until your next introduction (${next}).`));
        const perk = list(npc.perks)[number(npc.tier)]; if (next != null && perk) row.append(el('small', '', `Next favor: ${perk}`));
        if (number(npc.standing) > 0) row.append(el('p', 'ux-npc-ack', number(npc.tier) >= 3 ? 'Your work has earned a place in their inner circle.' : 'Your business has put your name in their book.'));
        row.append(el('small', '', `Build the relationship: ${npc.earn}`)); grid.append(row);
      }
      root.append(grid); return root;
    }
    function journalPanel() {
      const root = details('Your illustrated discovery journal', 'journal', 'Only discoveries in your server record and visits observed in this browser appear here.');
      const grid = el('div', 'ux-journal-grid');
      const places = list(boards.collection?.categories).find(c => c.id === 'districts');
      const people = list(boards.collection?.categories).find(c => c.id === 'fixtures');
      const closedCases = new Map();
      for (const c of list(boards.content?.instances).filter(c => c.status === 'completed')) closedCases.set(c.id, { id: c.id, name: c.title, kind: 'case', label: 'Closed case' });
      for (const m of list(boards.mysteries?.mysteries || boards.mysteries?.graphs).filter(m => m.status === 'completed')) {
        const id = m.graphId || m.id;
        if (id && !closedCases.has(id)) closedCases.set(id, { id, name: m.title || id, kind: 'case', label: 'Closed case' });
      }
      const entries = [...list(places?.items).filter(item => item.got).map(item => ({ ...item, kind: 'district', label: 'Visited district' })),
        ...list(people?.items).filter(item => item.got).map(item => ({ ...item, kind: 'npc', label: 'Underworld contact' })),
        ...closedCases.values()];
      for (const entry of entries.slice(0, 36)) {
        const card = el('article', 'ux-journal-entry');
        if (entry.kind !== 'case') { const image = el('img'); image.src = `/v1/art/${entry.kind}/${encodeURIComponent(entry.id)}`; image.alt = ''; image.loading = 'lazy'; card.append(image); }
        else card.append(el('span', 'ux-case-stamp', 'CASE CLOSED'));
        card.append(el('strong', '', entry.name), el('small', '', entry.label)); grid.append(card);
      }
      if (!entries.length) root.append(el('p', 'ux-progress-note', 'Your journal starts with the places you visit and the cases you close.'));
      root.append(grid, button('Continue a case', () => go('fieldwork'))); return root;
    }
    function seasonPanel() {
      const root = details('Your season keepsakes', 'seasons', 'Season records belong to your bloodline. Save an illustrated SVG dossier that opens offline, or share your season when you choose.');
      for (const season of list(boards.seasons?.recaps)) {
        const card = el('article', 'ux-season-keepsake'); card.append(el('span', 'ux-case-stamp', `SEASON ${season.season}`),
          el('h4', '', season.title || 'Your name in the city'), el('p', '', `Level ${count(season.level)} · ${count(season.kills)} kills · ${count(season.prestigeGained)} prestige gained`));
        const text = `OMERTÀ — ${getState().me.name}\nSeason ${season.season}: ${season.title || 'Your season'}\nLevel ${season.level}\nKills ${season.kills}\nPrestige gained ${season.prestigeGained}\n`;
        card.append(button('Save dossier', () => download(seasonKeepsakeSvg(getState().me.name, season), `omerta-season-${number(season.season)}.svg`)));
        if (window.navigator?.share) card.append(button('Share keepsake', async () => {
          try { await window.navigator.share({ title: `My OMERTÀ season ${season.season}`, text }); }
          catch (error) { if (error.name !== 'AbortError') notify('Sharing is unavailable. You can save the dossier instead.', true); }
        })); root.append(card);
      }
      if (!list(boards.seasons?.recaps).length) root.append(el('p', 'ux-progress-note', 'Your first keepsake appears after a season you played comes to a close.'));
      return root;
    }
    function download(text, filename) {
      const url = window.URL.createObjectURL(new Blob([text], { type: 'image/svg+xml;charset=utf-8' }));
      const link = el('a'); link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
      window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
    }
    function scrapbookPanel() {
      const root = details('Your scrapbook of firsts', 'scrapbook', 'Observed milestones, saved for this account in this browser. Server season and case records are also filed here when you open them.');
      for (const item of data.scrapbook.slice(-20).reverse()) {
        const card = el('article', 'ux-scrapbook-entry'); card.append(el('span', 'ux-scrapbook-date', new Date(item.at).toLocaleDateString()), el('strong', '', item.title), el('p', '', item.detail));
        if (item.tab) card.append(button('Revisit', () => go(item.tab))); root.append(card);
      }
      if (!data.scrapbook.length) root.append(el('p', 'ux-progress-note', 'Your next level, mastery milestone, discovery or completed case will leave a page here.'));
      return root;
    }
    function dossierPanel() {
      const me = getState().me, root = details('Style your personal dossier', 'dossier', 'Display only, saved in this browser. Earned titles reflect your current server record.');
      const titles = earnedTitles(me, boards), title = titles.find(t => t.id === data.title);
      const preview = el('article', `ux-dossier-preview ux-dossier-cover-${covers[data.cover] ? data.cover : 'ledger'} ux-dossier-theme-${themes[data.theme] ? data.theme : 'amber'}`);
      const portrait = el('img', data.frame && titles.length ? 'ux-earned-frame' : ''); portrait.src = `/v1/avatar/${encodeURIComponent(me.id)}`; portrait.alt = `${me.name}'s portrait`;
      preview.append(portrait, el('span', 'ux-scope-label', 'Personal dossier'), el('h4', '', me.name));
      if (title) preview.append(el('strong', '', title.title), el('small', '', title.scope));
      const badges = titles.slice(0, 3); if (data.badgeOrder === 'recent') badges.reverse();
      const badgeRow = el('div', 'ux-dossier-badges'); for (const badge of badges) badgeRow.append(el('span', 'chip', badge.title));
      preview.append(badgeRow); root.append(preview);
      const update = (key, value) => { data[key] = value; save(); render(); };
      root.append(selectControl('Display an earned title', [{ id: '', title: 'No title' }, ...titles], data.title, value => update('title', value)),
        selectControl('Accent', Object.entries(themes).map(([id, value]) => ({ id, title: value })), data.theme || 'amber', value => update('theme', value)),
        selectControl('Cover', Object.entries(covers).map(([id, value]) => ({ id, title: value })), data.cover || 'ledger', value => update('cover', value)),
        selectControl('Badge arrangement', [{ id: 'first', title: 'Trades first' }, { id: 'recent', title: 'Reverse order' }], data.badgeOrder || 'first', value => update('badgeOrder', value)));
      const label = el('label', 'ux-progress-check'), toggle = el('input'); toggle.type = 'checkbox'; toggle.checked = !!data.frame; toggle.disabled = !titles.length;
      toggle.addEventListener('change', () => { const checked = toggle.checked; toggle.blur(); update('frame', checked); }); label.append(toggle, document.createTextNode('Show earned portrait frame'));
      root.append(label); if (!titles.length) root.append(el('small', 'ux-progress-note', 'Reach a trade level or earn a season title to unlock a frame.'));
      return root;
    }
    function mapPanel() {
      const root = details('Your city, explored', 'visited', 'Solid stamps come from your account collection. Dated stamps record visits seen in this browser.');
      const districts = list(getState().rules?.districts), got = new Set(list(boards.collection?.categories).find(c => c.id === 'districts')?.items?.filter(x => x.got).map(x => x.id) || []);
      const grid = el('div', 'ux-visited-map');
      for (const district of districts) {
        const visited = got.has(district.id) || Object.hasOwn(data.visits, district.id), tile = el('article', `ux-map-stamp${visited ? ' is-visited' : ''}`);
        tile.append(el('span', 'ux-case-stamp', visited ? 'VISITED' : 'UNEXPLORED'), el('strong', '', district.name || district.id));
        if (data.visits[district.id]?.at) tile.append(el('small', '', `Observed ${new Date(data.visits[district.id].at).toLocaleDateString()}`));
        if (district.id === getState().me.loc) tile.append(el('span', 'ux-current-location', 'You are here'));
        grid.append(tile);
      }
      root.append(grid, button('Travel in the City', () => go('city'))); return root;
    }
    function contextualTracks() {
      const me = getState().me, ids = tabTracks[getState().currentTab] || [], root = el('div', 'ux-context-trades');
      root.append(heading('The work is schooling you', 'This character'));
      for (const id of ids) {
        const track = list(me.trades).find(t => t.id === id); if (!track) continue;
        const row = el('div', 'ux-context-trade'); row.append(el('strong', '', `${track.name} · L${count(track.lvl)}`),
          el('span', '', track.nextAt == null ? 'Mastered' : `${count(number(track.nextAt) - number(track.xp))} XP to next level`), bar(number(track.pct), track.name));
        if (track.perkWhat && track.perkNextAt) row.append(el('small', '', `At L${count(track.perkNextAt)}: improves ${track.perkWhat}`));
        const record = data.records[track.id];
        if (record) row.append(el('small', '', `Your observed best: L${count(record.level)} · ${record.rank}`));
        if (data.goal?.track === id) row.append(el('small', 'ux-goal-context', 'Contributes to your pinned goal'));
        root.append(row);
      }
      root.append(button('Choose a trade goal', () => go('life'))); return root;
    }
    function recordOperation(receipt, before, after, result) {
      if (!ensureScope()) return;
      const response = result?.body || result || {}, successful = !(result?.code >= 400) && response.ok !== false;
      if (!successful) return;
      if (['start', 'streets'].includes(getState().currentTab) && /^\/v1\/(crimes|caper)\//.test(receipt?.path || '')) {
        loaded.horizons = 0;
        Promise.resolve(load('horizons')).then(() => render()).catch(() => {});
      }
      const previousOpening = data.opening;
      rememberCharacter(getState().me);
      const nextOpening = openingReceipt(previousOpening, receipt, fullOperationView(before), fullOperationView(after), result);
      if (nextOpening !== previousOpening) {
        data.opening = nextOpening;
        if (!previousOpening?.gain && nextOpening.gain) remember({ id: `opening:${character}:${nextOpening.startedAt}`,
          title: 'A job became a useful upgrade', detail: `${nextOpening.asset.name}: ${nextOpening.gain.stat} ${nextOpening.gain.before} → ${nextOpening.gain.after}. Observed for this character.`, kind: 'upgrade', tab: 'empire' });
      }
      for (const item of milestoneChanges(before, after)) {
        const track = item.kind === 'trade' && list(after?.trades).find(t => item.id === `trade:${after.id}:${t.id}:${t.lvl}`);
        if (track) {
          const prior = priorRecords.get(track.id);
          const previousBest = prior && prior.level === number(track.lvl) ? prior.priorLevel : number(data.records[track.id]?.level);
          if (number(track.lvl) > previousBest) item.detail += ' A new personal high in this browser.';
          if (prior && prior.level === number(track.lvl)) priorRecords.delete(track.id);
        }
        remember(item);
      }
      if (response.learned) remember({ id: `skill:${after?.id}:${response.learned}`, title: `Learned ${response.name || response.learned}`,
        detail: 'A new branch of your build is open.', tab: 'life', kind: 'skill' });
      if (response.npcName && response.standing !== undefined) remember({ id: `npc:${after?.id}:${response.npc}:${response.tier || 0}`,
        title: `${response.npcName} · standing ${count(response.standing)}`, detail: response.tier ? `You earned tier ${response.tier} standing.` : 'Your business is on their record.', tab: 'life', kind: 'npc' });
      // Recheck server boards after a write, without issuing background requests.
      for (const key of Object.keys(loaded)) loaded[key] = 0;
      save();
    }
    function openingPanel() {
      const me = getState().me, actor = actorKey(me), owner = scope;
      const plan = validOpening(data.opening, actor) ? data.opening : null;
      const root = details('Your first useful upgrade', 'opening', 'A private guided journey using existing jobs and purchases. Progress records confirmed receipts for this character.');
      root.classList.add('ux-opening'); root.dataset.openingActor = actor;
      const steps = el('ol', 'ux-opening-steps');
      const stages = [
        [!!plan?.job, 'Earn from a job', plan?.job ? `${plan.job.name}: $${count(plan.job.take)} confirmed.` : 'Read the current chance, costs and risks before attempting a job.'],
        [!!plan?.purchase, 'Choose a useful purchase', plan?.purchase ? `${plan.asset.name}: $${count(plan.purchase.spent)} actually spent.` : 'Save toward a quoted stat upgrade, then use the original purchase control.'],
        [!!plan?.gain, 'See the capability change', plan?.gain ? `${plan.gain.stat}: ${plan.gain.before} → ${plan.gain.after}.` : 'Completion requires a confirmed increase in the named effective stat.'],
      ];
      const active = stages.findIndex(stage => !stage[0]);
      for (const [index, [done, title, note]] of stages.entries()) {
        const row = el('li'); row.dataset.complete = String(done); if (index === active) row.setAttribute('aria-current', 'step');
        row.append(el('strong', '', `${done ? '✓ ' : ''}${title}`), el('span', '', note)); steps.append(row);
      }
      root.append(steps);
      if (!plan) {
        const offers = openingUpgrades(me, boards.tactics);
        if (!boards.tactics) root.append(button('Find a useful upgrade', async event => {
          const btn = event.currentTarget;
          btn.disabled = true;
          try {
            await load('tactics');
            if (owner === activeScope() && actor === actorKey(getState().me)) await render();
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        }));
        else if (!offers.length) root.append(el('p', 'ux-progress-note', 'No unowned stat upgrade is available in the current catalog. Your existing activities remain available.'));
        else {
          const select = el('select'); select.setAttribute('aria-label', 'Choose your first upgrade');
          for (const offer of offers) { const option = el('option', '', `${offer.name} · $${count(offer.cost.total)} total · +${number(offer.boost)} ${offer.stat}`); option.value = offer.id; select.append(option); }
          const label = el('label', 'ux-progress-field'); label.append(el('span', '', 'Pick a target from the current server quote'), select); root.append(label);
          root.append(button('Start this journey', async event => {
            if (owner !== activeScope() || actor !== actorKey(getState().me)) return;
            const selected = select.value;
            const btn = event.currentTarget;
            btn.disabled = true;
            try {
              loaded.tactics = 0; await load('tactics');
              if (owner !== activeScope() || actor !== actorKey(getState().me)) return;
              const asset = openingUpgrades(getState().me, boards.tactics).find(item => item.id === selected);
              if (!asset || failed.tactics || !Number.isFinite(Date.parse(boards.tactics.generatedAt))) { await render(); return; }
              rememberCharacter(getState().me);
              data.opening = { actor, asset, startedAt: new Date().toISOString(), serverStartedAt: boards.tactics.generatedAt, seen: [] };
              data.openingHidden = ''; save(); select.blur(); await render();
            } finally {
              if (btn.isConnected) btn.disabled = false;
            }
          }));
        }
        if (failed.tactics) root.append(el('p', 'ux-progress-note', 'Upgrade quotes could not be loaded. Try again when connected.'));
      } else {
        const quote = openingUpgrades(me, boards.tactics).find(item => item.id === plan.asset.id) || plan.asset;
        const acquiredOutside = !plan.purchase && list(me.assets).includes(plan.asset.id);
        if (acquiredOutside) root.append(el('p', 'ux-progress-note', 'You already own this upgrade, but this journey did not observe its purchase after a qualifying job. Reset the private journey to choose another target; nothing needs to be bought again.'));
        else if (!plan.purchase) root.append(el('p', 'ux-opening-budget', `${plan.asset.name}: $${count(quote.cost.total)} quoted total, including $${count(quote.cost.fee + quote.cost.tax)} house take. ${number(me.cash) < quote.cost.total ? `$${count(quote.cost.total - number(me.cash))} still to save.` : 'Your current pocket covers this quote.'} Recheck the original purchase terms before buying.`));
        if (acquiredOutside) { /* Keep only the private reset below; the original buy control no longer exists. */ }
        else if (!plan.job) root.append(button('Choose a street job', () => go('streets')));
        else if (!plan.purchase) root.append(button('Review this purchase', () => go('empire', `#tab-empire [data-asbuy="${plan.asset.id}"]`)));
        else if (!plan.gain) root.append(el('p', 'ux-progress-note', 'Purchase confirmed; no effective-stat increase was confirmed. This journey is not marked complete.'));
        else root.append(el('p', 'ux-opening-complete', 'Journey complete: earned, invested, and improved. Your next result still depends on its current chance and requirements.'),
          button('Compare your next job', () => go('streets', '.noir-job-card, #tab-streets')));
        root.append(button('Reset private journey', () => { if (owner !== activeScope() || actor !== actorKey(getState().me)) return; data.opening = null; save(); render(); }));
      }
      if (getState().currentTab !== 'life') root.append(button('Hide this journey', () => { if (owner !== activeScope() || actor !== actorKey(getState().me)) return; data.openingHidden = actor; save(); render(); }));
      return root;
    }
    function loadingNote(needs) {
      const missing = needs.filter(key => failed[key]);
      if (!missing.length) return null;
      const root = el('div', 'ux-progress-load-error'); root.setAttribute('role', 'status');
      root.append(el('p', 'ux-progress-note', 'Some progression records could not be refreshed. Your existing game screens are still available.'),
        button('Retry progression records', async event => {
          const btn = event.currentTarget;
          btn.disabled = true;
          try {
            await Promise.all(missing.map(load));
            await render();
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        }));
      return root;
    }
    function horizonsPanel() {
      const board = boards.horizons;
      const root = el('div', 'ux-fl-rail');
      const head = heading('Three horizons', board?.cleanHands?.streak > 0
        ? `Clean-Hands streak ${count(board.cleanHands.streak)} · Best ${count(board.cleanHands.best)} (${board.cleanHands.rank})`
        : 'Short win · tonight’s mark · season climb');
      root.append(head);
      const grid = el('div', 'ux-fl-grid');
      for (const h of list(board?.horizons)) {
        const card = el('article', `ux-fl-card${h.nearMiss ? ' is-near' : ''}`);
        card.append(el('span', 'ux-scope-label', h.eyebrow), el('strong', '', h.title), bar(number(h.pct), `${h.title} ${Math.round(number(h.pct))}%`),
          el('small', '', `${Math.round(number(h.pct))}% · ${h.detail}`));
        if (h.tab && h.tab !== getState().currentTab) card.append(button(h.cta || 'Open', () => go(h.tab)));
        grid.append(card);
      }
      root.append(grid);
      return root;
    }
    function marqueeCircuitPanel() {
      const me = getState().me;
      const root = el('div', 'ux-fl-rail');
      root.append(heading('Tonight’s circuit & black ledger', 'Rotating marquee · 7-day cup · 72h cash auction'));
      const grid = el('div', 'ux-fl-grid');
      if (boards.marquee) {
        const m = boards.marquee;
        const card = el('article', 'ux-fl-card is-near');
        card.append(
          el('span', 'ux-scope-label', 'TONIGHT’S MARQUEE'),
          el('strong', '', m.title || 'City Spotlight'),
          el('small', '', m.blurb || ''),
        );
        if (m.tab) card.append(button(`Open ${m.tab}`, () => go(m.tab)));
        grid.append(card);
      }
      if (boards.weeklyCircuit?.theme) {
        const wc = boards.weeklyCircuit;
        const topHuman = list(wc.leaders?.humans)[0];
        const topAgent = list(wc.leaders?.agents)[0];
        const topFam = list(wc.leaders?.families)[0];
        const leaderLine = [
          topHuman ? `Human #1: ${topHuman.name} (${count(topHuman.score)})` : null,
          topAgent ? `AI #1: ${topAgent.name} (${count(topAgent.score)})` : null,
          topFam ? `Family #1: ${topFam.name}` : null,
        ].filter(Boolean).join(' · ') || wc.theme.metric || 'Open standings — post the first score.';
        const card = el('article', 'ux-fl-card');
        card.append(
          el('span', 'ux-scope-label', `WEEKLY OPS CUP · W${count(wc.week)}`),
          el('strong', '', wc.theme.title || 'Operations Cup'),
          el('small', '', leaderLine),
        );
        if (wc.theme.tab) card.append(button('Climb Standings', () => go(wc.theme.tab)));
        grid.append(card);
      }
      if (boards.weeklyRival) {
        const r = boards.weeklyRival;
        const gap = Math.abs(number(r.respectGap));
        const status = r.aheadOfYou ? `${count(gap)} respect ahead` : `${count(gap)} respect behind`;
        const card = el('article', 'ux-fl-card');
        card.append(
          el('span', 'ux-scope-label', 'WEEKLY PEER RIVAL'),
          el('strong', '', `${r.name}${r.isAgent ? ' [AI]' : ''} · L${count(r.level)}`),
          el('small', '', `${status}${r.caperScoreToday > 0 ? ` · Caper ${count(r.caperScoreToday)} pts` : ''}${r.gangTag ? ` · [${r.gangTag}]` : ''}`),
          button('Scout / Duel', () => go('pvp')),
        );
        grid.append(card);
      }
      const lot = boards.cashAuction?.lot || boards.cashAuction;
      const pendingRelics = Math.max(0, number(boards.cashAuction?.pendingRelicCrates));
      if ((lot && lot.lotId) || pendingRelics > 0) {
        const minNext = number(lot?.minNext || lot?.minBid);
        const hrsLeft = Math.max(1, Math.ceil(number(lot?.closesInSeconds) / 3600));
        const blockedBy = number(me?.jailSeconds) > 0 ? 'Jailed'
          : number(me?.hospSeconds) > 0 ? 'Hospitalized'
            : number(me?.safeSeconds) > 0 ? 'In Safehouse'
              : number(me?.law?.witproSeconds) > 0 ? 'Witness Protection' : '';
        const card = el('article', 'ux-fl-card');
        card.append(
          el('span', 'ux-scope-label', lot?.lotId ? `BLACK-LEDGER AUCTION · ${count(hrsLeft)}H LEFT` : 'BLACK-LEDGER RELIC CRATES'),
          el('strong', '', lot?.title || 'Immortal Relic Crate Claim'),
          el('small', '', lot?.lotId
            ? (lot.currentBid > 0
              ? `Lead: $${count(lot.currentBid)} by ${lot.youLead ? 'You' : (lot.leaderName || 'Bidder')} · Next $${count(minNext)}`
              : `Opening floor $${count(minNext)} · 100% cash burn`)
            : `${count(pendingRelics)} deferred Immortal Relic Crate${pendingRelics === 1 ? '' : 's'} ready to claim.`),
        );
        if (pendingRelics > 0) {
          const relicNote = el('p', 'ux-progress-note', `★ ${count(pendingRelics)} pending Immortal Relic Crate${pendingRelics === 1 ? '' : 's'} ready to collect.`);
          relicNote.style.color = 'var(--neon, #00e5a8)';
          relicNote.style.fontWeight = '600';
          card.append(relicNote);
        }
        const row = el('div', 'ux-progress-actions');
        if (pendingRelics > 0) {
          const claimBtn = button(
            `Claim Pending Relic Crate${pendingRelics === 1 ? '' : `s (${count(pendingRelics)})`}`,
            () => runPost('/v1/auction/cash/claim-relic', {}, 'Claim Black-Ledger Relic Crate', ['cashAuction']),
            'prime',
          );
          row.append(claimBtn);
        }
        if (lot?.lotId && !lot.youLead && number(me?.cash) >= minNext && minNext > 0) {
          const bidBtn = button(
            blockedBy ? `Bid $${count(minNext)} (${blockedBy})` : `Bid $${count(minNext)}`,
            () => runPost('/v1/auction/cash/bid', { amount: minNext }, 'Bid Black-Ledger Auction', ['cashAuction']),
          );
          if (blockedBy) {
            bidBtn.disabled = true;
            bidBtn.title = `Cannot bid while ${blockedBy.toLowerCase()}.`;
          }
          row.append(bidBtn);
        }
        row.append(button('Open Black-Ledger', () => go('market', '#market-cash-auction')));
        row.append(button('Refresh Lot', async () => {
          loaded.cashAuction = 0;
          await load('cashAuction');
          await render();
        }));
        card.append(row);
        grid.append(card);
      }
      root.append(grid);
      return root;
    }
    function comebackPanel() {
      const cb = boards.comeback;
      if (!cb || (!cb.eligible && !cb.active)) return el('div');
      const root = el('div', 'ux-fl-banner');
      root.append(el('span', 'ux-scope-label is-lasting', cb.eligible ? 'OUT OF THE JOINT · WELCOME BACK' : 'BACK IN TOWN · ACTIVE'),
        el('h4', '', cb.briefing?.headline || 'Welcome back to the city'));
      for (const note of list(cb.briefing?.notes)) root.append(el('p', 'ux-progress-note', note));
      if (cb.eligible) {
        const hrs = Number(cb.buffHours || (cb.tier === 'quick' ? 24 : 48));
        root.append(button(`Claim ${hrs}h Comeback (+25% Respect)`, () => runPost('/v1/comeback/claim', {}, 'Claim comeback amnesty', ['comeback', 'horizons'])));
      } else if (cb.active) {
        root.append(el('small', '', `+25% Respect active · ${count(cb.remainingHours)}h remaining`));
      }
      return root;
    }
    function caperPanel() {
      const cap = boards.caper;
      const root = el('div', 'ux-fl-caper');
      const seed = cap?.seedCode || boards.caperPreview?.seedCode || initialCaperSeed || '';
      root.append(heading(seed ? `The Daily Caper · CAPER-${seed}` : 'The Daily Caper', 'Five stops · same board for people & AI'));
      if (!cap) {
        root.append(el('p', 'ux-progress-note', 'Run tonight’s five-stop syndicate heist: pick an angle between blocks and beat the ghost board.'));
        const row = el('div', 'ux-progress-actions');
        const openBtn = button(seed ? `Take Case ${seed}` : 'Open Tonight’s Caper', async () => {
          loaded.caper = 0;
          await load('caper');
          await render();
        });
        openBtn.classList.add('prime');
        row.append(openBtn);
        root.append(row);
        return root;
      }
      if (cap?.ghost) {
        const cmp = cap.ghostComparison;
        const gbNote = cap.ghostBusterClaimed
          ? ' · Ghost-Buster +5 Prestige claimed today'
          : ' · Beat for +5 daily Ghost-Buster Prestige';
        root.append(el('p', 'ux-fl-ghost', cmp
          ? `Ghost ${cap.ghost.name}${cap.ghost.isAgent ? ' [AI]' : ''} (${count(cap.ghost.score)} pts) vs Your ${count(cmp.yourScore)} pts — ${cmp.beatGhost ? `Ahead by +${count(cmp.delta)}!` : `${count(Math.abs(cmp.delta))} behind`}${gbNote}`
          : `Featured Ghost: ${cap.ghost.name}${cap.ghost.isAgent ? ' [AI]' : ''} posted ${count(cap.ghost.score)} pts (${cap.ghost.stopsCleared}/5 stops)${gbNote}`));
      }
      if (cap?.medals) {
        const md = cap.medals;
        const medalNote = cap.medalClaimed
          ? ' · Daily Silver+ Prestige (+3) claimed'
          : ' · Silver+ pays +3 daily Prestige';
        root.append(el('p', 'ux-progress-note', `Medals today: 🥉 ${count(md.bronze)} · 🥈 ${count(md.silver)} · 🥇 ${count(md.gold)}${medalNote}`));
      }
      const run = cap?.activeRun;
      if (run) {
        const split = caperGhostSplit(run, cap?.ghost);
        root.append(el('p', 'ux-fl-meta', `${split?.strip ? `${split.strip} · ` : ''}Stop ${Math.min(run.totalStops, run.stopIndex + 1)}/${run.totalStops} · Score ${count(run.score)} · Heat ${run.heat}/${run.maxHeat} · Nerve ${run.nerveLeft}`));
        if (split?.lastStep) {
          const ls = split.lastStep;
          const verb = ls.outcome === 'clean' ? 'Clean' : ls.outcome === 'salvaged' ? 'Salvaged' : 'Missed';
          const heatTxt = ls.heatDelta >= 0 ? `+${count(ls.heatDelta)}` : `${count(ls.heatDelta)}`;
          const rec = el('p', 'ux-fl-step-result', `Stop ${number(ls.stopIndex) + 1} (${ls.title || 'Block'} · ${String(ls.play || 'standard').toUpperCase()}): ${verb} · +${count(ls.pointsDelta)} pts (${heatTxt} Heat)${ls.note ? ` — ${ls.note}` : ''}`);
          rec.style.fontSize = '12px';
          rec.style.fontWeight = '600';
          rec.style.color = ls.outcome === 'clean' ? 'var(--neon, #00e5a8)' : ls.outcome === 'salvaged' ? 'var(--gold, #e8b34b)' : 'var(--bad, #e05252)';
          root.append(rec);
        }
        if (split?.ghostPace) {
          const gp = split.ghostPace;
          const pace = el('p', 'ux-fl-ghost-split', `Pace vs ${gp.ghostName}${gp.isAgent ? ' [AI]' : ''} after Stop ${gp.stopCount}: ${gp.ahead ? `+${count(gp.delta)} ahead` : `${count(Math.abs(gp.delta))} behind`} (${count(gp.yourScore)} vs ${count(gp.ghostScoreAtStop)})`);
          pace.style.fontSize = '11.5px';
          pace.style.color = gp.ahead ? 'var(--neon, #00e5a8)' : 'var(--gold, #e8b34b)';
          root.append(pace);
        }
        if (list(run.pendingDraft).length) {
          root.append(el('p', 'ux-progress-note', 'Pick an edge before the next block:'));
          const draftRow = el('div', 'ux-fl-draft');
          for (const perk of run.pendingDraft) {
            const b = button(`${perk.name} [${perk.tag}] — ${perk.desc}`, () =>
              runPost('/v1/caper/perk', { runId: run.id, perkId: perk.id }, `Draft ${perk.name}`, ['caper', 'horizons']));
            draftRow.append(b);
          }
          root.append(draftRow);
        } else if (run.currentStop) {
          const s = run.currentStop;
          root.append(el('p', 'ux-progress-note', `${s.title} (${s.districtName}) — ${s.flavor}`));
          const row = el('div', 'ux-progress-actions');
          row.append(
            button(`Quiet (+${s.heatQuiet} Heat)`, () => runPost('/v1/caper/play', { runId: run.id, play: 'quiet' }, 'Caper quiet play', ['caper', 'horizons'])),
            button(`Standard (+${s.heatStandard} Heat)`, () => runPost('/v1/caper/play', { runId: run.id, play: 'standard' }, 'Caper standard play', ['caper', 'horizons'])),
            button(`Go Loud (+${s.heatLoud} Heat)`, () => runPost('/v1/caper/play', { runId: run.id, play: 'loud' }, 'Caper loud play', ['caper', 'horizons'])),
          );
          if (run.canCashOut) row.append(button(`Cash Out (${count(run.score)} pts)`, () => runPost('/v1/caper/cashout', { runId: run.id }, 'Cash out Daily Caper', ['caper', 'horizons'])));
          root.append(row);
        }
      } else {
        const best = cap?.bestRunToday;
        if (best) {
          const nextDrop = formatTimeUntil(cap?.resetsAt);
          root.append(el('p', 'ux-fl-meta', `Today’s best: ${count(best.score)} pts (${best.status}) · Personal best ${count(cap?.profile?.bestScore)} · Streak ${count(cap?.profile?.streak)}d${nextDrop ? ` · Next seed in ${nextDrop}` : ''}`));
          if (cap?.ghostComparison?.beatGhost) {
            const winBanner = el('p', 'ux-progress-note', `GHOST BUSTED · Beat ${cap.ghostComparison.ghostName} by +${count(cap.ghostComparison.delta)} pts!`);
            winBanner.style.color = 'var(--neon, #00e5a8)';
            winBanner.style.fontWeight = '700';
            root.append(winBanner);
          }
          if (cap?.bestMedal) {
            const bm = cap.bestMedal;
            const medalText = bm.tier
              ? `${bm.emoji} ${bm.label} Cleared${bm.nextTier ? ` · ${count(bm.pointsToNext)} pts to ${bm.nextTier.charAt(0).toUpperCase() + bm.nextTier.slice(1)}` : ' · Top tier locked in!'}`
              : `${count(bm.pointsToNext)} pts to 🥉 Bronze Medal (${count(bm.nextScore)} pts)`;
            const medalBanner = el('p', 'ux-fl-medal', medalText);
            medalBanner.style.fontSize = '12px';
            medalBanner.style.fontWeight = '600';
            medalBanner.style.color = bm.tier === 'gold' || bm.tier === 'silver' ? 'var(--neon, #00e5a8)' : 'var(--gold, #e8b34b)';
            root.append(medalBanner);
          }
          const nextMs = cap?.profile?.nextStreakMilestone;
          if (nextMs) {
            const daysLeft = Math.max(1, number(nextMs.days) - number(cap?.profile?.streak));
            const rewardTxt = `+${count(nextMs.prestige)} Prestige${number(nextMs.streakFreeze) > 0 ? ' + 1 Streak Freeze' : ''}`;
            root.append(el('p', 'ux-progress-note', `Caper Streak Milestone (${nextMs.days}d · ${nextMs.title}): ${rewardTxt} — ${daysLeft} more day${daysLeft === 1 ? '' : 's'} to unlock.`));
          }
          const shareGrid = formatCaperShareText(best, cap, window.location.origin);
          if (shareGrid) {
            const pre = el('pre', 'ux-fl-code', shareGrid.split('\n').slice(0, 2).join(' · '));
            pre.style.margin = '4px 0 6px';
            pre.style.whiteSpace = 'pre-wrap';
            pre.style.fontSize = '12px';
            root.append(pre);
          }
        }
        const row = el('div', 'ux-progress-actions');
        const startBtn = button(best ? `Run Case ${seed} Again` : `Start Case (${seed})`, () =>
          runPost('/v1/caper/start', { seedCode: seed, ...(cap?.ghost?.name ? { ghost: cap.ghost.name } : {}) }, 'Start Daily Caper', ['caper', 'horizons']));
        startBtn.classList.add('prime');
        row.append(startBtn);
        if (best?.sharePath) {
          const shareText = formatCaperShareText(best, cap, window.location.origin);
          row.append(button('Copy Result Grid', () => {
            navigator.clipboard?.writeText(shareText).then(() => notify?.(`Copied spoiler-free Caper scorecard (${seed}).`, false)).catch(() => notify?.(shareText, false));
          }));
          row.append(button('Challenge on 𝕏 ↗', () => {
            const intent = `https://x.com/intent/tweet?text=${encodeURIComponent(shareText)}`;
            window.open(intent, '_blank', 'noopener,noreferrer');
          }));
          row.append(button('Copy Ghost Challenge Link', () => {
            const url = `${window.location.origin}${best.sharePath}`;
            navigator.clipboard?.writeText(url).then(() => notify?.(`Copied ghost challenge link (${seed}).`, false)).catch(() => notify?.(url, false));
          }));
        }
        root.append(row);
        const handoff = cap?.lastHandoff || null;
        if (best && handoff?.suggestedAction) {
          const hRow = el('div', 'ux-progress-actions');
          hRow.style.marginTop = '6px';
          const pBtn = button(handoff.suggestedAction.label, () => navigate?.(handoff.suggestedAction.tab || 'streets'));
          hRow.append(pBtn);
          if (handoff.suggestedAction.secondaryLabel && handoff.suggestedAction.secondaryTab) {
            hRow.append(button(handoff.suggestedAction.secondaryLabel, () => navigate?.(handoff.suggestedAction.secondaryTab)));
          }
          root.append(hRow);
        }
        const me = getState().me;
        if (best && me) {
          const handoffRow = el('div', 'ux-progress-actions');
          handoffRow.style.marginTop = '6px';
          const needsFirstJob = number(me.level) <= 4 && number(me.crimeStreak) < 1 && (me.coach?.label === 'Pull your first job' || !!document.getElementById('start-first-job-go'));
          if (needsFirstJob) {
            const jobBtn = button('Pull Job #1 (+$500) →', () =>
              runPost('/v1/crimes/pick', { approach: 'standard' }, 'Pull first street job', ['caper', 'horizons']));
            jobBtn.classList.add('prime');
            handoffRow.append(jobBtn);
          }
          const alertsBtn = document.getElementById('btn-alerts');
          if (alertsBtn && !alertsBtn.classList.contains('hidden') && alertsBtn.getAttribute('aria-pressed') !== 'true'
            && typeof window.Notification !== 'undefined' && window.Notification.permission === 'default') {
            handoffRow.append(button('🔔 Buzz me if someone beats my score', () => alertsBtn.click()));
          }
          if (handoffRow.children.length) root.append(handoffRow);
        }
        const autoAliased = (() => { try { return sessionStorage.getItem('omerta_auto_alias_caper') === '1'; } catch { return false; } })();
        if (best && me && autoAliased && number(me.level) < 5) {
          const renameRow = el('p', 'ux-progress-note', `Dropped in as ${me.name} — you have 1 free street rename before Level 5.`);
          renameRow.append(' ', button('Rename Free →', () => navigate?.('profile')));
          root.append(renameRow);
        }
        if (best && me && !me.wallet && !me.xHandle && !me.email) {
          const saveRow = el('p', 'ux-progress-note', 'Running as a guest — link X or a wallet in Profile so your street, Caper streak, and Ghost-Buster prestige stay saved.');
          const saveBtn = button('Save Your Street →', () => navigate?.('profile'));
          saveRow.append(' ', saveBtn);
          root.append(saveRow);
        }
      }
      const lb = cap?.leaderboard;
      if (lb && !lb.topHuman) {
        const firstMover = el('p', 'ux-progress-note', `#1 Human Spot Open Today — complete seed ${seed} to claim Top Human.`);
        firstMover.style.color = 'var(--gold, #e8b34b)';
        root.append(firstMover);
      }
      if (lb && (lb.topHuman || lb.topAgent)) {
        const line = [
          lb.topHuman ? `Top Human: ${lb.topHuman.name} (${count(lb.topHuman.score)})` : null,
          lb.topAgent ? `Top AI: ${lb.topAgent.name} (${count(lb.topAgent.score)})` : null,
          `${count(lb.totalRunners)} runners today`,
        ].filter(Boolean).join(' · ');
        root.append(el('small', '', line));
      }
      return root;
    }
    function referendumPanel() {
      const ref = boards.referendum;
      const root = details(ref ? `Citywide Street Referendum · Cycle #${ref.cycle} (${ref.daysLeft}d left)` : 'Citywide Street Referendum · 70% Citizen Ballot', 'referendum',
        ref ? `1 verified living citizen = 1 equal vote. Proposals bind at ${ref.thresholdPct}% YES (quorum ${ref.minQuorum}).`
          : '1 verified living citizen = 1 equal vote on city twists and spotlights. Expand to load the live ballot.');
      if (!ref) {
        root.addEventListener('toggle', () => { if (root.open && !boards.referendum) Promise.resolve(load('referendum')).then(() => render()); }, { once: true });
        return root;
      }
      for (const p of list(ref.proposals)) {
        const card = el('article', 'ux-fl-prop');
        card.append(el('strong', '', p.title), el('p', 'ux-progress-note', p.summary),
          bar(number(p.yesPct), `${p.title} ${p.yesPct}% YES`),
          el('small', '', `${p.yesPct}% YES (${p.yes} YES / ${p.no} NO)${p.passing ? ' · PASSING' : ''}${p.myVote ? ` · Your vote: ${p.myVote.toUpperCase()}` : ''}`));
        const actions = el('div', 'ux-progress-actions');
        actions.append(
          button(p.myVote === 'yes' ? 'Voted YES ✓' : 'Vote YES', () => runPost('/v1/referendum/vote', { proposalId: p.id, choice: 'yes' }, `Vote YES: ${p.title}`, ['referendum'])),
          button(p.myVote === 'no' ? 'Voted NO ✓' : 'Vote NO', () => runPost('/v1/referendum/vote', { proposalId: p.id, choice: 'no' }, `Vote NO: ${p.title}`, ['referendum'])),
        );
        card.append(actions);
        root.append(card);
      }
      return root;
    }
    function boothPanel() {
      const booth = boards.booth;
      const root = el('div', 'ux-fl-booth');
      if (!booth) {
        root.append(heading('Speakeasy Back Booth', 'Level 1 chill hangout · Raid-immune · PvP-safe'),
          el('p', 'ux-progress-note', 'Drop into your current district’s Back Booth with zero raid or PvP pressure to read toasts and the Case of the Week.'),
          button('Step into the Back Booth', async () => { loaded.booth = 0; await load('booth'); await render(); }));
        return root;
      }
      root.append(heading(`${booth.clubName} · Back Booth`, 'Level 1 chill hangout · Raid-immune · PvP-safe'));
      if (booth.featuredCase) {
        const fc = booth.featuredCase;
        root.append(el('p', 'ux-progress-note', `Case of the Week: “${fc.title}” by ${fc.authorName} (${fc.solveCount} solves)${fc.shareCode ? ` · Code ${fc.shareCode}` : ''}.`));
      }
      const form = el('div', 'ux-progress-actions');
      const msg = el('input'); msg.type = 'text'; msg.maxLength = 120; msg.placeholder = 'Leave a quiet toast for the room…'; msg.className = 'ux-fl-input';
      form.append(msg, button('Raise a Glass (Free)', async () => {
        const text = msg.value.trim();
        await runPost(`/v1/speakeasy/${encodeURIComponent(booth.districtId)}/booth/toast`, { drink: 'rye', message: text || 'Raises a quiet glass to the room.' }, 'Toast the Back Booth', ['booth']);
        msg.value = '';
      }));
      root.append(form);
      const feed = el('ul', 'ux-fl-toasts');
      for (const t of list(booth.toasts).slice(0, 6)) {
        const li = el('li'); li.append(el('strong', '', t.by), document.createTextNode(` (${t.drink}): ${t.message}`)); feed.append(li);
      }
      if (!feed.children.length) feed.append(el('li', '', 'The booth is quiet tonight. Be the first to raise a glass.'));
      root.append(feed);
      return root;
    }
    function synergyPanel() {
      const syn = boards.tactics?.synergies;
      const root = details('Syndicate Synergies & 6-Char Build Code', 'synergies',
        'Rule-bending combos unlocked by pairing a Skill with a 2-piece Hot Loot Set or active street condition.');
      if (!syn) {
        root.addEventListener('toggle', () => { if (root.open && !boards.tactics?.synergies) { loaded.tactics = 0; Promise.resolve(load('tactics')).then(() => render()); } }, { once: true });
        return root;
      }
      const grid = el('div', 'ux-fl-grid');
      for (const item of list(syn?.catalog)) {
        const card = el('article', `ux-fl-card${item.unlocked ? ' is-near' : ''}`);
        card.append(el('span', 'ux-scope-label', item.unlocked ? 'SYNERGY READY' : 'LOCKED'),
          el('strong', '', item.name), el('small', '', item.triggerText), el('p', 'ux-progress-note', item.summary));
        grid.append(card);
      }
      root.append(grid);
      const row = el('div', 'ux-progress-actions');
      row.append(button('Generate 6-Char Build Code', async () => {
        const res = await runPost('/v1/ux/tactics/share', {}, 'Share build code', []);
        const code = res?.body?.displayCode;
        if (code) {
          lastSharedBuildCode = code;
          navigator.clipboard?.writeText(code).catch(() => {});
          notify?.(`Build code ${code} saved and copied.`, false);
          render();
        }
      }));
      if (lastSharedBuildCode) row.append(el('span', 'ux-fl-code', lastSharedBuildCode));
      root.append(row);
      return root;
    }
    async function render() {
      if (!ensureScope()) return;
      const me = getState().me, tab = getState().currentTab, requestedScope = scope, currentRevision = revision;
      rememberCharacter(me);
      const entered = tab !== lastTab; lastTab = tab;
      if (me.loc && !Object.hasOwn(data.visits, me.loc)) {
        data.visits[me.loc] = { at: new Date().toISOString() };
        const name = list(getState().rules?.districts).find(d => d.id === me.loc)?.name || me.loc;
        remember({ id: `visit:${me.loc}`, title: `Set foot in ${name}`, detail: 'Visit observed in this browser.', tab: 'map', kind: 'discovery' }); save(true);
      }
      let updatedRecords = false;
      for (const track of list(me.trades)) {
        const prevLevel = number(data.records[track.id]?.level);
        if (number(track.lvl) > prevLevel) {
          priorRecords.set(track.id, { level: number(track.lvl), priorLevel: prevLevel });
          data.records[track.id] = { level: number(track.lvl), rank: String(track.rank || ''), at: new Date().toISOString() }; updatedRecords = true;
        }
      }
      if (updatedRecords) save(true);
      mount(document.querySelector('#sheet-body'), 'goal', goalTracker);
      const active = document.getElementById(`tab-${tab}`);
      if (['streets', 'empire'].includes(tab) && data.openingHidden !== character && data.opening?.actor === character) mount(active, 'opening', openingPanel);
      else document.querySelectorAll('[data-ux-progression="opening"]').forEach(host => host.remove());
      if (tab === 'garage' && me.onchainCrafting) active?.querySelectorAll('[data-ux-progression="context-trades"]').forEach(node => node.remove());
      else if (tabTracks[tab]?.length) mount(active, 'context-trades', contextualTracks);
      // Life's renderer already reads its four progression boards. Reuse observe() instead of
      // racing those reads from refresh(). Extra archives load on entry, never on sheet polls.
      const needs = tab === 'start' && (initialCaperSeed || initialCaperAuto) ? ['caper']
        : tab === 'profile' ? ['skills', 'seasons', 'collection', 'mysteries']
        : tab === 'estate' ? ['collection', 'mysteries']
        : ['map', 'city'].includes(tab) ? ['collection'] : [];
      if (entered || (tab === 'start' && (initialCaperSeed || initialCaperAuto) && !boards.caper && !failed.caper)) {
        await Promise.all(needs.map(load));
      }
      if (requestedScope !== activeScope() || currentRevision !== revision || getState().currentTab !== tab) return;
      mount(document.querySelector('#sheet-body'), 'goal', goalTracker);
      if (tab === 'start') {
        if (boards.comeback?.eligible || boards.comeback?.active) mount(active, 'comeback', comebackPanel, { primary: true, position: 'top' });
        else active?.querySelector('[data-ux-progression="comeback"]')?.remove();
        if (boards.caper || boards.caperPreview || initialCaperSeed || initialCaperAuto) {
          if (initialCaperAuto && boards.caper && !boards.caper.activeRun && !boards.caper.bestRunToday && !caperAutoStarted) {
            caperAutoStarted = true;
            const autoSeed = boards.caper.seedCode || initialCaperSeed || '';
            const autoGhost = boards.caper.ghost?.name || initialCaperGhost || '';
            void (async () => {
              const started = await runPost('/v1/caper/start', {
                ...(autoSeed ? { seedCode: autoSeed } : {}),
                ...(autoGhost ? { ghost: autoGhost } : {}),
              }, 'Start Daily Caper', ['caper', 'horizons']);
              const run = started?.body?.run;
              if (initialCaperPlay && run?.id && Number(run.stopIndex || 0) === 0 && run.status === 'active') {
                try { window.sessionStorage.removeItem('omerta_caper_first_play'); } catch { /* ignore */ }
                await runPost('/v1/caper/play', { runId: run.id, play: initialCaperPlay }, `Caper ${initialCaperPlay} play`, ['caper', 'horizons']);
              }
            })();
          }
          mount(active, 'caper', caperPanel, { primary: true, position: 'top' });
          if (initialCaperAuto && boards.caper && !caperAutoFocused) {
            caperAutoFocused = true;
            const host = active?.querySelector('[data-ux-progression="caper"]');
            if (host) {
              try {
                const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
                host.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
              } catch { /* scroll optional */ }
              host.querySelector('button.prime, button')?.focus?.({ preventScroll: true });
            }
          }
        }
        if (boards.horizons && number(me?.level) >= 5) mount(active, 'horizons', horizonsPanel, { primary: true, position: 'top' });
        else active?.querySelector('[data-ux-progression="horizons"]')?.remove();
        if (number(me?.level) >= 5 && (boards.marquee || boards.weeklyCircuit || boards.cashAuction || boards.weeklyRival)) {
          mount(active, 'marquee', marqueeCircuitPanel, { primary: true, position: 'top' });
        } else {
          active?.querySelector('[data-ux-progression="marquee"]')?.remove();
        }
      }
      if (tab === 'streets' && boards.horizons) mount(active, 'horizons', horizonsPanel, { primary: true });
      if (tab === 'speakeasy') mount(active, 'booth', boothPanel, { primary: true });
      if (tab === 'life') mount(active, 'life', () => {
        const root = el('div', 'ux-progress-hub'); root.append(heading('Make your next move count', 'Your progression dossier'), goalPicker(), unlockPreview(), permanencePanel(), openingPanel(), synergyPanel());
        if (boards.skills) root.append(treePanel()); if (boards.underworld) root.append(npcPanel());
        if (boards.seasons) root.append(seasonPanel()); root.append(scrapbookPanel());
        const failure = loadingNote(needs); if (failure) root.append(failure); return root;
      });
      if (tab === 'profile') mount(active, 'profile', () => {
        const root = el('div', 'ux-progress-hub'); root.append(heading('A record you earned', 'Your personal archive'), dossierPanel());
        if (boards.collection) root.append(journalPanel()); if (boards.seasons) root.append(seasonPanel()); root.append(scrapbookPanel());
        const failure = loadingNote(needs); if (failure) root.append(failure); return root;
      });
      if (['map', 'city'].includes(tab)) {
        mount(active, 'map', mapPanel);
        if (tab === 'city') mount(active, 'referendum', referendumPanel);
      }
      if (tab === 'estate') mount(active, 'estate-journal', journalPanel);
      // The selected earned title stays close to the character portrait.
      const title = earnedTitles(getState().me, boards).find(t => t.id === data.title);
      if (title) mount(document.querySelector('#sheet-body'), 'earned-title', () => {
        const root = el('div', 'ux-sheet-title'); root.append(el('span', 'ux-scope-label', 'Earned title'), el('strong', '', title.title)); return root;
      });
      else document.querySelector('[data-ux-progression="earned-title"]')?.remove();
    }
    function beforeRender(parent) {
      if (!ensureScope()) return;
      for (const host of (parent || document).querySelectorAll('[data-ux-progression]'))
        host.querySelectorAll('details').forEach(node => openPanels.set(`${host.dataset.uxProgression}:${node.dataset.panel}`, node.open));
    }
    return { render, observe, recordOperation, beforeRender, reloadWorkspace() { scope = ''; return render(); } };
  };
})();
