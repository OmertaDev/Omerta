(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  function readStoredToken() {
    try { return localStorage.getItem('omerta_token'); }
    catch { return null; }
  }
  const token = readStoredToken();
  let preparation = null;
  let loading = false;
  let refreshQueued = false;
  let refreshPromise = null;
  const friendlyScope = name => name.replace(/^omerta\./, '').split('.').join(' · ');
  const SCOPE_META = Object.freeze({
    'omerta.player.read': {
      badge: 'READ · PLAYER',
      title: 'Player dossier & missions',
      description: 'Character vitals, active/next missions, season clock, live City Standing rank, and combat/law notification signals.',
    },
    'omerta.inventory.read': {
      badge: 'READ · INVENTORY',
      title: 'Inventory, gear & crafting',
      description: 'Account and living-character inventory, vehicles, weapons, and crafting recipe readiness.',
    },
    'omerta.world.read': {
      badge: 'READ · WORLD',
      title: 'City map & territory events',
      description: 'District control state, active turf contests, sovereignty structures, territory events, and city event results.',
    },
    'omerta.social.read': {
      badge: 'READ · SOCIAL',
      title: 'Crew, Family & operations',
      description: 'Crew membership, active crew heists, WorldGraph operations, Family diplomacy/conflicts, and shared group objectives.',
    },
    'omerta.mysteries.read': {
      badge: 'READ · MYSTERIES',
      title: 'Mysteries & discovered clues',
      description: 'Started investigations, visible choice branches, active clue scrolls, and discovered evidence (never solutions).',
    },
    'omerta.economy.read': {
      badge: 'READ · ECONOMY',
      title: 'Balances, markets & Market V2',
      description: 'Game balances, trade-good spreads, fronts/markers/concessions, Market V2 protocol posture, and market notifications.',
    },
    'omerta.actions.prepare': {
      badge: 'PREPARE · APPROVAL',
      title: 'Propose actions for your approval',
      description: 'Stage trades, crafts, mystery moves, and syndicate transactions for explicit one-click confirmation here; never executes autonomously.',
    },
  });
  const DEFAULT_EVENT_TOPICS = Object.freeze([
    { topic: 'player.notification', scope: 'omerta.player.read', scopes: ['omerta.player.read'], coverage: 'Personal combat and law notification signals (payloads stay private).' },
    { topic: 'economy.notification', scope: 'omerta.economy.read', scopes: ['omerta.economy.read'], coverage: 'Personal market order and auction signals.' },
    { topic: 'crew.request.created', scope: 'omerta.social.read', scopes: ['omerta.social.read'], coverage: 'Crew join requests visible to the current crew leader.' },
    { topic: 'family.operation.available', scope: 'omerta.social.read', scopes: ['omerta.social.read'], coverage: 'Active crew/family world operations and ready territory special ops.' },
    { topic: 'mystery.clue.discovered', scope: 'omerta.mysteries.read', scopes: ['omerta.mysteries.read'], coverage: 'Personal clue-scroll discoveries.' },
    { topic: 'mystery.state.changed', scope: 'omerta.mysteries.read', scopes: ['omerta.mysteries.read'], coverage: 'Mystery instance, discovered node, and committed choice updates.' },
    { topic: 'world.event.resolved', scope: 'omerta.world.read', scopes: ['omerta.world.read'], coverage: 'Published city event outcomes.' },
    { topic: 'territory.control.changed', scope: 'omerta.world.read', scopes: ['omerta.world.read'], coverage: 'District control seizures and sovereignty stronghold builds (no sealed bids).' },
    { topic: 'mission.available', scope: 'omerta.player.read', scopes: ['omerta.player.read', 'omerta.economy.read'], coverage: 'Family missions whose requirements and cooldowns are satisfied.' },
    { topic: 'season.milestone.near', scope: 'omerta.player.read', scopes: ['omerta.player.read', 'omerta.economy.read'], coverage: 'Claimable Season Pass tiers, approaching season phase changes, and nearby City Standing ranks.' },
  ]);
  function scopeBadgeLabel(name) {
    return SCOPE_META[name]?.badge || friendlyScope(name).toUpperCase();
  }
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  const AGENT_ACCOUNT_NOTICE = 'Consigliere delegation is only available to human player accounts. Autonomous agent accounts connect directly via the HTTP API (/v1/agent/turn) or MCP (/mcp).';
  const WS_TERMINAL_CLOSE_CODES = new Set([1000, 4001, 4003, 4004, 4008]);
  const WS_AUTH_REVOKED_CODES = new Set([4001, 4003, 4004, 4008]);
  const WS_RECONNECT_BASE_MS = 2000;
  const WS_RECONNECT_MAX_MS = 30000;
  function showAgentAccountNotice() {
    $('workspace').hidden = true;
    $('signed-out').hidden = true;
    let notice = $('agent-account-notice');
    if (!notice) {
      notice = element('div', undefined, 'notice');
      notice.id = 'agent-account-notice';
      notice.setAttribute('role', 'note');
      notice.append(element('p', AGENT_ACCOUNT_NOTICE));
      const links = element('p', undefined, 'hint');
      const playLink = element('a', 'Open Agent setup');
      playLink.href = '/play';
      const sep = document.createTextNode(' · ');
      const guideLink = element('a', 'Read the Agent guide');
      guideLink.href = '/agents';
      links.append(playLink, sep, guideLink);
      notice.append(links);
      $('signed-out').insertAdjacentElement('afterend', notice);
    }
    notice.hidden = false;
  }
  function hideAgentAccountNotice() {
    const notice = $('agent-account-notice');
    if (notice) notice.hidden = true;
  }
  function stopConsigliereWs() {
    wsStopped = true;
    clearWsReconnect();
    try { liveWs?.close(1000, 'stopped'); } catch { /* noop */ }
  }
  function status(message, error = false) {
    $('status').textContent = message;
    $('status').dataset.error = String(error);
  }
  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(`/v1/gateway${path}`, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); }
      catch { data = {}; }
    }
    if (!response.ok) {
      const isPrepConfirm = method === 'POST' && /^\/preparations\/[^/]+\/confirm$/.test(path);
      if (response.status === 403 && data?.error === 'player_confirmation_required') {
        stopConsigliereWs();
        showAgentAccountNotice();
        const error = new Error(AGENT_ACCOUNT_NOTICE);
        error.status = response.status;
        error.code = data.error;
        throw error;
      }
      if ((response.status === 401 && !isPrepConfirm) || (response.status === 403 && $('workspace').hidden)) {
        stopConsigliereWs();
        hideAgentAccountNotice();
        $('workspace').hidden = true;
        $('signed-out').hidden = false;
      }
      const error = new Error(data?.message || data?.error || 'The request failed. Try again.');
      error.status = response.status;
      if (data?.error) error.code = data.error;
      throw error;
    }
    return data;
  }
  function showConnections(connections) {
    const target = $('connections');
    target.replaceChildren();
    if (!connections.length) { target.append(element('p', 'No advisers have access yet.', 'muted')); return; }
    for (const connection of connections) {
      const entry = element('article', undefined, 'connection');
      const heading = element('div', undefined, 'row');
      heading.append(element('h3', connection.label || connection.provider));
      const revoked = !!connection.revokedAt || connection.state === 'revoked';
      const expired = connection.expiresAt && new Date(connection.expiresAt).getTime() <= Date.now();
      if (revoked || expired) heading.append(element('span', revoked ? 'Revoked' : 'Expired', 'meta'));
      else {
        const revoke = element('button', 'Revoke access', 'secondary');
        revoke.type = 'button';
        revoke.addEventListener('click', async () => {
          revoke.disabled = true;
          try {
            await api(`/connections/${encodeURIComponent(connection.id)}`, { method: 'DELETE' });
            clearToken();
            await refresh();
            status('Connection revoked. The adviser no longer has access.');
          } catch (error) { status(error.message, true); revoke.disabled = false; }
        });
        heading.append(revoke);
      }
      entry.append(heading);
      if (connection.expiresAt) entry.append(element('p', `Expires ${new Date(connection.expiresAt).toLocaleString()}`, 'meta'));
      const scopes = element('ul', undefined, 'scope-list');
      for (const scope of connection.scopes || []) {
        const chip = element('li', scopeBadgeLabel(scope));
        if (SCOPE_META[scope]?.description) chip.title = SCOPE_META[scope].description;
        scopes.append(chip);
      }
      entry.append(scopes);
      target.append(entry);
    }
  }
  function showPreparationsInbox(preparations) {
    const section = $('inbox-section');
    const target = $('preparations-inbox');
    if (!section || !target) return;
    target.replaceChildren();
    if (!preparations.length) { section.hidden = true; return; }
    section.hidden = false;
    for (const item of preparations) {
      const entry = element('article', undefined, 'connection');
      const heading = element('div', undefined, 'row');
      heading.append(element('h3', (item.capability || 'Proposed action').replaceAll('_', ' ')));
      const btns = element('div', undefined, 'row');
      const review = element('button', 'Review proposal', 'secondary');
      review.type = 'button';
      review.addEventListener('click', () => loadPreparation(item.id).catch(err => status(err.message, true)));
      btns.append(review);
      if (item.state === 'pending') {
        const dismiss = element('button', 'Dismiss', 'secondary');
        dismiss.type = 'button';
        dismiss.addEventListener('click', async () => {
          dismiss.disabled = true;
          try {
            await api(`/preparations/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
            if (preparation?.id === item.id) {
              preparation = null;
              $('approval-section').hidden = true;
            }
            await refresh();
            status('Proposal dismissed.');
          } catch (err) {
            status(err.message, true);
            dismiss.disabled = false;
          }
        });
        btns.append(dismiss);
      }
      heading.append(btns);
      entry.append(heading);
      entry.append(element('p', `State: ${item.state} · Expires ${new Date(item.expiresAt).toLocaleString()}`, 'meta'));
      target.append(entry);
    }
  }
  function showActivity(activity) {
    const target = $('activity');
    target.replaceChildren();
    if (!activity.length) { target.append(element('p', 'Your adviser’s requests and results will appear here.', 'muted')); return; }
    for (const item of activity.slice(0, 25)) {
      const entry = element('article', undefined, 'activity-entry');
      const heading = element('div', undefined, 'row');
      heading.append(element('h3', (item.capability || 'Agent request').replaceAll('_', ' ')));
      if (item.preparationId && ['pending', 'executing'].includes(item.confirmationState)) {
        const review = element('button', 'Review', 'secondary');
        review.type = 'button';
        review.addEventListener('click', () => loadPreparation(item.preparationId).catch(err => status(err.message, true)));
        heading.append(review);
      }
      entry.append(heading);
      entry.append(element('p', `${item.provider || 'Agent'} · ${item.result || item.status || item.outcome || 'Recorded'}${item.confirmationState ? ` (${item.confirmationState})` : ''}`, 'hint'));
      const date = item.timestamp || item.createdAt;
      if (date) { const time = element('time', new Date(date).toLocaleString()); time.dateTime = date; entry.append(time); }
      target.append(entry);
    }
  }
  function showEventTopics(topics) {
    const form = $('connection-form');
    if (!form) return;
    let panel = $('live-event-topics');
    if (!panel) {
      panel = document.createElement('details');
      panel.id = 'live-event-topics';
      const summary = element('summary', 'Live event topics available to connected advisers');
      const list = element('ul', undefined, 'scope-list');
      list.id = 'live-event-topics-list';
      list.style.flexDirection = 'column';
      list.style.gap = '8px';
      panel.append(summary, list);
      const submitBtn = $('create-connection');
      if (submitBtn && submitBtn.parentNode === form) form.insertBefore(panel, submitBtn);
      else form.append(panel);
    }
    const list = $('live-event-topics-list');
    if (!list) return;
    list.replaceChildren();
    const entries = Array.isArray(topics) && topics.length ? topics : DEFAULT_EVENT_TOPICS;
    for (const item of entries) {
      const li = element('li');
      const reqScopes = Array.isArray(item.scopes) && item.scopes.length ? item.scopes : [item.scope].filter(Boolean);
      const badges = reqScopes.map(scopeBadgeLabel).join(' + ');
      const header = element('strong', item.topic);
      header.style.color = '#eee6d7';
      const badge = element('span', badges ? ` [${badges}]` : '', 'meta');
      badge.style.fontFamily = 'ui-monospace, monospace';
      badge.style.color = '#7ef29a';
      const desc = element('div', item.coverage || '', 'hint');
      li.append(header, badge, desc);
      list.append(li);
    }
  }
  function showScopes(data) {
    $('read-scopes').replaceChildren();
    $('prepare-scopes').replaceChildren();
    for (const entry of data.scopes || []) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (typeof name !== 'string' || name === 'omerta.actions.commit'
          || name === 'omerta.coordination.read' || name === 'omerta.coordination.prepare') continue;
      const prepare = name.endsWith('.prepare');
      if (!prepare && !name.endsWith('.read')) continue;
      const meta = SCOPE_META[name] || null;
      const label = element('label', undefined, 'scope');
      const input = document.createElement('input');
      input.type = 'checkbox'; input.name = 'scope'; input.value = name;
      input.checked = !prepare;
      const body = element('span');
      const titleRow = element('span');
      const title = element('strong', entry.label || meta?.title || friendlyScope(name));
      const badge = element('span', ` [${scopeBadgeLabel(name)}]`, 'meta');
      badge.style.fontFamily = 'ui-monospace, monospace';
      badge.style.color = prepare ? '#e0bd72' : '#7ef29a';
      titleRow.append(title, badge);
      body.append(titleRow);
      const description = entry.description || meta?.description;
      if (description) body.append(element('div', description, 'hint'));
      label.append(input, body);
      $(prepare ? 'prepare-scopes' : 'read-scopes').append(label);
    }
    showEventTopics(data.eventTopics);
  }
  async function refresh() {
    if (loading) {
      refreshQueued = true;
      return refreshPromise;
    }
    loading = true; $('refresh').disabled = true;
    const run = (async () => {
      try {
        do {
          refreshQueued = false;
          const [connections, activity, preps] = await Promise.all([
            api('/connections'),
            api('/activity'),
            api('/preparations').catch(() => ({ preparations: [] })),
          ]);
          showConnections(connections.connections || []);
          showActivity(activity.activity || []);
          showPreparationsInbox(preps.preparations || []);
        } while (refreshQueued);
      } finally {
        loading = false;
        refreshQueued = false;
        refreshPromise = null;
        $('refresh').disabled = false;
      }
    })();
    refreshPromise = run;
    return run;
  }
  async function loadPreparation(id) {
    preparation = await api(`/preparations/${encodeURIComponent(id)}`);
    $('approval-section').hidden = false;
    $('approve').hidden = false;
    $('approval-result').textContent = '';
    $('approval-kind').textContent = 'Proposed action';
    $('approval-heading').textContent = 'Review your adviser’s proposal';
    $('approval-payload-label').textContent = 'Action arguments';
    $('approval-payload').open = false;
    const target = $('approval-details');
    target.replaceChildren(element('h3', (preparation.capability || 'Proposed action').replaceAll('_', ' ')));
    target.append(element('p', typeof preparation.summary === 'string' ? preparation.summary : JSON.stringify(preparation.summary)));
    const meta = element('p', `Expires ${new Date(preparation.expiresAt).toLocaleString()} · ${preparation.state}`, 'meta');
    meta.id = 'approval-state';
    target.append(meta);
    $('approval-arguments').textContent = JSON.stringify(preparation.arguments, null, 2);
    $('approve').textContent = preparation.state === 'executing' ? 'Check action result' : 'Approve this action';
    $('approve').disabled = !['pending', 'executing'].includes(preparation.state)
      || (preparation.state === 'pending' && new Date(preparation.expiresAt).getTime() <= Date.now());
    if ($('dismiss-proposal')) {
      $('dismiss-proposal').hidden = preparation.state !== 'pending';
      $('dismiss-proposal').disabled = preparation.state !== 'pending';
    }
    if (preparation.result) showReceipt(preparation);
  }
  function showReceipt(result) {
    const expired = Boolean(result.expiresAt) && new Date(result.expiresAt).getTime() <= Date.now();
    const retryPending = result.state === 'pending' && !expired;
    const canceled = result.state === 'canceled';
    $('approval-result').textContent = result.state === 'completed' ? 'Action completed. Review the receipt below.'
      : canceled ? 'Proposal dismissed. No action was carried out.'
        : result.state === 'refused' ? 'The game refused the last attempt. Check the result before proposing another action.'
          : retryPending ? 'Completion has not been confirmed. Retrying may carry out the action you approved.'
            : result.state === 'pending' ? 'Completion has not been confirmed. Check the result before proposing another action.'
              : 'The result is not final. Check it before proposing another action.';
    $('approval-arguments').textContent = JSON.stringify(result, null, 2);
    $('approval-state').textContent = `Proposal ${result.state}`;
    $('approval-kind').textContent = canceled ? 'Proposal dismissed' : 'Action receipt';
    $('approval-heading').textContent = result.state === 'completed' ? 'Your action is complete'
      : canceled ? 'Proposal canceled'
        : 'Review the action result';
    $('approval-payload-label').textContent = canceled ? 'Canceled proposal' : 'Action receipt';
    $('approval-payload').open = true;
    const statusCode = Number(result.result?.status || 0);
    const ambiguousRefusal = result.state === 'refused' && (!statusCode || statusCode >= 500 || [408, 409, 429].includes(statusCode));
    const terminal = result.state === 'completed' || result.state === 'canceled'
      || (result.state === 'expired' && !result.result)
      || (result.state === 'refused' && !ambiguousRefusal);
    $('approve').hidden = terminal;
    if ($('dismiss-proposal')) {
      $('dismiss-proposal').hidden = result.state !== 'pending';
      $('dismiss-proposal').disabled = result.state !== 'pending';
    }
    if (terminal) {
      preparation = result;
      $('approve').disabled = true;
    } else if (result.result || result.state === 'executing' || retryPending) {
      preparation = result;
      $('approve').textContent = retryPending ? 'Retry approved action' : 'Check action result';
      $('approve').disabled = result.state === 'executing' && expired;
    }
  }
  function clearToken() {
    $('token-value').value = '';
    $('token-value').type = 'password';
    if ($('mcp-config-snippet')) $('mcp-config-snippet').textContent = '';
    $('token-result').hidden = true;
  }
  const providerDefaults = {
    muse: 'Muse Consigliere',
    mcp: 'Remote MCP Adviser',
    claude: 'Claude Consigliere',
    chatgpt: 'ChatGPT Consigliere',
    cursor: 'Cursor Consigliere',
  };
  if ($('connection-provider')) {
    $('connection-provider').addEventListener('change', () => {
      const currentLabel = $('connection-label').value.trim();
      if (!currentLabel || Object.values(providerDefaults).includes(currentLabel)) {
        $('connection-label').value = providerDefaults[$('connection-provider').value] || 'Consigliere';
      }
    });
  }
  $('connection-form').addEventListener('submit', async event => {
    event.preventDefault();
    const scopes = Array.from(document.querySelectorAll('input[name="scope"]:checked'), input => input.value);
    if (!scopes.length) { status('Select the information your adviser may access.', true); return; }
    $('create-connection').disabled = true;
    clearToken();
    try {
      const provider = $('connection-provider')?.value || 'muse';
      const result = await api('/connections', { method: 'POST', body: {
        provider, label: $('connection-label').value.trim(), scopes, expiresInSeconds: 604800,
      } });
      $('token-value').value = result.token;
      if ($('mcp-config-snippet')) {
        const snippetObj = provider === 'claude'
          ? {
            mcpServers: {
              'omerta-consigliere': {
                command: 'npx',
                args: ['-y', 'omerta-mcp'],
                env: {
                  OMERTA_TOKEN: result.token,
                  OMERTA_BASE_URL: location.origin,
                },
              },
            },
          }
          : {
            mcpServers: {
              'omerta-consigliere': {
                type: 'streamable-http',
                url: `${location.origin}/mcp`,
                headers: { Authorization: `Bearer ${result.token}` },
              },
            },
          };
        $('mcp-config-snippet').textContent = JSON.stringify(snippetObj, null, 2);
      }
      $('token-result').hidden = false;
      await refresh();
      status('Access token created. Save it before leaving this page.');
    } catch (error) { status(error.message, true); }
    finally { $('create-connection').disabled = false; }
  });
  $('copy-token').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('token-value').value); status('Connection token copied.'); }
    catch { status('Clipboard is unavailable. Select and copy the token from the field.', true); $('token-value').type = 'text'; $('token-value').select(); }
  });
  if ($('copy-mcp-config')) {
    $('copy-mcp-config').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('mcp-config-snippet').textContent); status('MCP configuration copied.'); }
      catch { status('Clipboard is unavailable. Select and copy the JSON snippet directly.', true); }
    });
  }
  $('clear-token').addEventListener('click', clearToken);
  $('refresh').addEventListener('click', () => refresh().then(() => status('Connections and activity updated.')).catch(error => status(error.message, true)));
  $('approve').addEventListener('click', async () => {
    if (!preparation) return;
    $('approve').disabled = true;
    try {
      const result = await api(`/preparations/${encodeURIComponent(preparation.id)}/confirm`, {
        method: 'POST', body: { nonce: preparation.nonce, digest: preparation.digest },
      });
      showReceipt(result);
      try { await refresh(); }
      catch (refreshError) { status(refreshError.message, true); }
    } catch (error) {
      let connectionRevoked = false;
      if (error?.status === 401) {
        try {
          const connections = await api('/connections');
          showConnections(connections.connections || []);
          connectionRevoked = true;
        } catch {
          if (!$('signed-out').hidden) return;
        }
      }
      const displayMessage = (connectionRevoked && error?.code === 'invalid_token')
        ? 'That adviser connection was revoked or expired.'
        : error.message;
      $('approval-result').textContent = displayMessage;
      if (connectionRevoked) status(displayMessage, true);
      // Fetch the current proposal before another attempt; never reuse an uncertain confirmation blindly.
      let reloaded = false;
      try {
        await loadPreparation(preparation.id);
        reloaded = true;
      } catch { /* keep error visible below */ }
      if (!reloaded || preparation?.state !== 'completed') {
        $('approval-result').textContent = displayMessage;
      }
      if (connectionRevoked || error?.code === 'preparation_unavailable' || error?.code === 'preparation_expired') {
        $('approve').disabled = true;
      } else if (!reloaded) {
        $('approve').disabled = false;
      }
    }
  });
  if ($('dismiss-proposal')) {
    $('dismiss-proposal').addEventListener('click', async () => {
      if (!preparation) return;
      $('dismiss-proposal').disabled = true;
      try {
        const res = await api(`/preparations/${encodeURIComponent(preparation.id)}`, { method: 'DELETE' });
        showReceipt(res);
        await refresh();
        status('Proposal dismissed.');
      } catch (error) {
        status(error.message, true);
        $('dismiss-proposal').disabled = false;
      }
    });
  }
  let liveWs = null;
  let wsReconnectTimer = null;
  let wsReconnectAttempt = 0;
  let wsStopped = false;
  function clearWsReconnect() {
    if (wsReconnectTimer !== null) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }
  function scheduleWsReconnect() {
    if (wsStopped || !token || wsReconnectTimer !== null || liveWs || document.hidden) return;
    const delay = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * (2 ** Math.min(wsReconnectAttempt, 4)));
    wsReconnectAttempt++;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (!wsStopped && !document.hidden) connectConsigliereWs();
    }, delay);
  }
  function connectConsigliereWs() {
    if (wsStopped || !token || typeof WebSocket !== 'function' || liveWs) return;
    clearWsReconnect();
    try {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new WebSocket(`${proto}://${location.host}/v1/ws`, ['bearer', token]);
      liveWs = sock;
      sock.onopen = () => {
        if (liveWs === sock) wsReconnectAttempt = 0;
      };
      sock.onmessage = (evt) => {
        if (liveWs === sock) wsReconnectAttempt = 0;
        try {
          const msg = JSON.parse(evt.data);
          if (msg?.type === 'consigliere_proposal' || msg?.payload?.type === 'consigliere_proposal') {
            refresh().catch(() => {});
          }
        } catch { /* ignore non-JSON frames */ }
      };
      sock.onclose = (evt) => {
        if (liveWs !== sock) return;
        liveWs = null;
        const code = Number(evt?.code || 0);
        if (wsStopped || WS_TERMINAL_CLOSE_CODES.has(code)) {
          if (WS_AUTH_REVOKED_CODES.has(code)) wsStopped = true;
          clearWsReconnect();
          return;
        }
        scheduleWsReconnect();
      };
      sock.onerror = () => { try { sock.close(); } catch { /* noop */ } };
    } catch {
      scheduleWsReconnect();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !wsStopped && !liveWs && !$('workspace').hidden) {
      clearWsReconnect();
      connectConsigliereWs();
    }
  });
  addEventListener('pagehide', () => {
    wsStopped = true;
    clearWsReconnect();
    clearToken();
    try { liveWs?.close(1000, 'pagehide'); } catch { /* noop */ }
  });
  if (!token) { $('signed-out').hidden = false; status(''); return; }
  let retryButton = null;
  async function startWorkspace() {
    if (retryButton) retryButton.hidden = true;
    hideAgentAccountNotice();
    wsStopped = false;
    status('Loading your connections…');
    try {
      showScopes(await api('/scopes'));
      await refresh();
      $('workspace').hidden = false;
      status('Connections and activity loaded.');
      connectConsigliereWs();
      const id = new URLSearchParams(location.search).get('preparation');
      if (id) await loadPreparation(id);
    } catch (error) {
      status(error.message, true);
      const agentBlocked = error?.code === 'player_confirmation_required';
      if (!agentBlocked && $('signed-out').hidden && $('workspace').hidden) {
        if (!retryButton) {
          retryButton = element('button', 'Retry', 'secondary');
          retryButton.type = 'button';
          retryButton.id = 'retry-load';
          retryButton.addEventListener('click', () => startWorkspace());
          $('status').insertAdjacentElement('afterend', retryButton);
        }
        retryButton.hidden = false;
      }
    }
  }
  startWorkspace();
})();
