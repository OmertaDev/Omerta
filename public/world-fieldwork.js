/* Server-issued inventory, crafting, journals, and Crew fieldwork. */
(function () {
  'use strict';
  const VIEWS = [['inventory', 'Inventory'], ['recipes', 'Crafting'], ['mysteries', 'Journal'], ['operations', 'Crew operations']];
  const READS = { inventory: '/v1/worldgraph/inventory', recipes: '/v1/worldgraph/recipes', mysteries: '/v1/worldgraph/mysteries', operations: '/v1/worldgraph/operations' };
  const ACTION_PATH = /^\/v1\/(?:worldgraph\/(?:items\/[^/?#]+\/assign-current-character|recipes\/[^/?#]+\/(?:craft|salvage\/[^/?#]+)|mysteries\/[^/?#]+\/(?:start|cancel|explore|nodes\/[^/?#]+\/(?:discover|complete)|choices\/[^/?#]+)|operations\/(?:[^/?#]+(?:\/[^/?#]+)?\/open|[^/?#]+\/(?:roles\/[^/?#]+(?:\/claim)?|contributions\/[^/?#]+|steps\/[^/?#]+\/contribute|complete|cancel)))|market\/wg\/(?:list|[^/?#]+\/(?:buy|cancel)))$/;
  const list = value => Array.isArray(value) ? value : [];
  const escape = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const words = value => String(value || '').replace(/^[^:]+:/, '').replace(/[_-]+/g, ' ');
  const title = item => {
    const value = item.title || item.name;
    return value ? (String(value).includes(':') ? words(value) : value) : words(item.templateId || item.id || 'Item');
  };
  const count = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString() : '0';
  const textLines = value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(line => typeof line === 'string')
    : value && typeof value === 'object' ? Object.values(value).filter(line => typeof line === 'string') : [];

  function validAction(action) {
    if (!action || action.method !== 'POST' || typeof action.available !== 'boolean' || typeof action.path !== 'string' || !ACTION_PATH.test(action.path)) return false;
    const body = action.body === undefined ? {} : action.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const strKeys = ['optionId', 'choice', 'interactionId', 'instanceId', 'roleId', 'nodeId', 'templateId'];
    const numKeys = ['qty', 'price', 'unitPrice'];
    return Object.entries(body).every(([key, value]) => {
      if (strKeys.includes(key)) return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
      if (numKeys.includes(key)) return Number.isFinite(Number(value)) && Number(value) > 0;
      return false;
    });
  }

  function blockerText(blocker) {
    if (typeof blocker === 'string') return words(blocker);
    if (!blocker || typeof blocker !== 'object') return 'An entry requirement is not met.';
    if (blocker.message) return blocker.message;
    const kind = blocker.code || blocker.adapter;
    if (kind === 'location') return 'Visit ' + words(blocker.required || blocker.district) + ' first.';
    if (kind === 'level') return 'Requires level ' + count(blocker.required) + '.';
    if (kind === 'cash') return 'Requires $' + count(blocker.required) + '; $' + count(blocker.current) + ' available.';
    if (kind === 'skill') return 'Requires the ' + words(blocker.required || blocker.skillId) + ' skill.';
    if (kind === 'material_quantity') return 'Needs ' + count(blocker.required) + ' ' + words(blocker.templateId || blocker.requiredTemplateId || 'materials') + '; ' + count(blocker.current) + ' held.';
    if (kind === 'no_crew') return 'Join a Crew to take this operation.';
    if (kind === 'operation_locked') return 'Finish the required investigation to unlock this operation.';
    if (kind === 'explicit_interaction') return 'Use the issued interaction for this step.';
    if (kind === 'graph_dependency' || kind === 'graph_dependency_any' || kind === 'evidence') return 'Complete the preceding evidence or step first.';
    if (kind === 'excluded' || kind === 'excluded_by') return 'This branch is closed by an earlier choice.';
    if (kind === 'owns_car' || kind === 'car') return 'An eligible vehicle is required.';
    return words(kind || 'Entry requirement not met') + (blocker.required ? ': ' + words(blocker.required) : '') + '.';
  }

  function mount(host, initialOptions) {
    let options = { ...initialOptions }, destroyed = false, busy = false, loading = false, revision = 0, sessionUnavailable = false, recoveryRequired = false;
    let view = VIEWS.some(([id]) => id === options.initialView) ? options.initialView : 'inventory', selectedMystery = '', selectedOperation = '', mysteryDetail = null, operationDetail = null, roleDetail = null, exchangeBoard = null;
    let notice = '', noticeBad = false, retry = null, cancelConfirmation = null;
    let characterId = options.character && options.character.id;
    const boards = {}, actions = new Map();
    const panes = Object.fromEntries(VIEWS.map(([key]) => [key, { loading: false, error: '' }]));
    let actionSequence = 0;
    const root = document.createElement('section');
    root.className = 'world-fieldwork';
    root.setAttribute('aria-label', 'Inventory and fieldwork');
    host.replaceChildren(root);
    const active = () => !destroyed && host.isConnected && (!options.isActive || options.isActive());
    const blockers = value => list(value).length ? '<ul class="fieldwork-blockers">' + [...new Set(list(value).map(blockerText))].map(text => '<li>' + escape(text) + '</li>').join('') + '</ul>' : '';
    const stamp = value => '<span class="fieldwork-stamp">' + escape(words(value || 'available')) + '</span>';
    const empty = text => '<div class="fieldwork-empty">' + escape(text) + '</div>';

    function actionButtons(entity, context, parentBlockersShown = false, explicitActions = null) {
      const shown = parentBlockersShown ? new Set(list(entity?.blockedBy).map(blockerText)) : new Set();
      const source = Array.isArray(explicitActions) ? explicitActions : list(entity && (entity.uiActions || entity.actions));
      return source.map(action => {
        if (!validAction(action)) return '';
        const key = String(++actionSequence);
        const description = consequence(action, context, entity), preview = description || 'No cost or reward estimate is available for this action.';
        actions.set(key, { action, context, description });
        return '<div class="fieldwork-action"><p class="fieldwork-consequence" id="fieldwork-terms-' + key + '"><b>Before you act</b> ' + escape(preview) + '</p>'
          + '<button type="button" data-fieldwork-action="' + key + '" aria-describedby="fieldwork-terms-' + key + '"'
          + (busy || loading || panes[view].error || sessionUnavailable || action.available === false ? ' disabled' : '') + '>' + escape(action.label || 'Continue') + '</button>'
          + (action.available === false ? blockers(list(action.blockedBy).filter(blocker => !shown.has(blockerText(blocker)))) : '') + '</div>';
      }).join('');
    }

    function materialsExchangeView() {
      const listings = list(exchangeBoard?.listings || exchangeBoard?.orders || (Array.isArray(exchangeBoard) ? exchangeBoard : []));
      const heldStacks = list(boards.inventory?.stacks).filter(item => Number(item.qty ?? item.quantity) > 0);
      const listingCards = listings.map(item => {
        const lid = String(item.id || '');
        const qty = Number(item.qty ?? item.quantity ?? 1);
        const price = Number(item.price ?? item.totalPrice ?? item.unitPrice ?? 0);
        const myAccountId = options.accountId || options.character?.accountId || null;
        const isMine = Boolean(
          item.mine
          || (item.sellerAccountId && myAccountId && String(item.sellerAccountId) === String(myAccountId))
          || (item.sellerId && characterId && String(item.sellerId) === String(characterId))
          || (item.sellerCharacterId && characterId && String(item.sellerCharacterId) === String(characterId))
          || (item.seller && options.character?.name && item.seller === options.character.name)
        );
        const matName = item.title || words(item.templateId || item.itemId || 'Material');
        const actObj = lid ? (isMine
          ? { method: 'POST', path: '/v1/market/wg/' + encodeURIComponent(lid) + '/cancel', body: {}, available: true, label: 'Cancel Listing', consequence: 'Removes this listing and returns the escrowed material to your account inventory.' }
          : { method: 'POST', path: '/v1/market/wg/' + encodeURIComponent(lid) + '/buy', body: {}, available: true, label: 'Buy ($' + count(price) + ')', consequence: 'Spends $' + count(price) + ' cash to buy ' + count(qty) + '× ' + matName + '.' }) : null;
        return '<article class="fieldwork-card" data-fieldwork-wg-listing="' + escape(lid) + '"><header><h3>' + count(qty) + '× ' + escape(matName) + '</h3>' + stamp(isMine ? 'yours' : '$' + count(price)) + '</header>'
          + '<p>Seller: ' + escape(item.seller || item.sellerName || 'Operator') + ' · Price: $' + count(price) + (item.unitPrice && qty > 1 ? ' ($' + count(item.unitPrice) + '/ea)' : '') + '</p>'
          + (actObj ? actionButtons(item, matName, false, [actObj]) : '') + '</article>';
      }).join('');
      const listForm = heldStacks.length
        ? '<form class="fieldwork-card" data-fieldwork-wg-list-form style="margin-top:8px"><header><h3>List a material</h3>' + stamp('exchange') + '</header>'
          + '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px">'
          + '<select name="templateId" aria-label="Material to list" style="max-width:100%">' + heldStacks.map(item => '<option value="' + escape(item.templateId) + '">' + escape(title(item)) + ' (' + count(item.qty ?? item.quantity) + ' held)</option>').join('') + '</select>'
          + '<input name="qty" type="number" min="1" max="9999" step="1" value="1" aria-label="Quantity" style="width:72px;max-width:100%">'
          + '<input name="price" type="number" min="100" max="50000000" step="1" value="500" placeholder="Price $" aria-label="Asking price in cash" style="width:96px;max-width:100%">'
          + '<button type="submit"' + (busy || loading || sessionUnavailable ? ' disabled' : '') + '>List on Exchange</button>'
          + '</div></form>'
        : '<p class="fieldwork-empty">Salvage cars or complete fieldwork to gather listable materials.</p>';
      return '<section class="fieldwork-exchange" aria-label="Materials Exchange" style="margin-top:14px">'
        + '<h2 class="fieldwork-section-title">Materials Exchange</h2>'
        + '<p>Trade workshop salvage and fieldwork materials directly with other players.</p>'
        + '<div class="fieldwork-grid">' + (listingCards || empty('No material listings are open right now.')) + '</div>'
        + listForm + '</section>';
    }

    function inventoryView() {
      const board = boards.inventory || {};
      const stackCards = list(board.stacks).map(item => '<article class="fieldwork-item"><span class="fieldwork-item__mark" aria-hidden="true">◇</span><div><h3>' + escape(title(item)) + '</h3><p>' + count(item.qty ?? item.quantity) + ' held · ' + escape(words(item.quality || 'standard')) + '</p></div></article>').join('');
      const itemCards = list(board.items).map(item => '<article class="fieldwork-item"><span class="fieldwork-item__mark" aria-hidden="true">◆</span><div><h3>' + escape(title(item)) + '</h3><p>' + escape(words(item.state || 'active')) + (item.escrowed ? ' · committed to work' : '') + '</p>' + (item.description ? '<p>' + escape(item.description) + '</p>' : '') + actionButtons(item, title(item)) + '</div></article>').join('');
      const assigned = list(board.currentCharacterItems || board.characterItems);
      const carriedStacks = list(board.currentCharacterStacks);
      return '<div class="fieldwork-intro"><h2>Your inventory</h2><p>Your materials, tools and keepsakes. Materials stay with your account; assigned tools belong to the character carrying them.</p></div>'
        + '<div class="fieldwork-grid">' + (stackCards + itemCards || empty('No materials or items are held yet. Visit Crafting for available sources.')) + '</div>'
        + (assigned.length || carriedStacks.length ? '<h2 class="fieldwork-section-title">Carried by this character</h2><div class="fieldwork-grid">'
          + carriedStacks.map(item => '<article class="fieldwork-item"><span class="fieldwork-item__mark" aria-hidden="true">◇</span><div><h3>' + escape(title(item)) + '</h3><p>' + count(item.qty ?? item.quantity) + ' held</p></div></article>').join('')
          + assigned.map(item => '<article class="fieldwork-item"><span class="fieldwork-item__mark" aria-hidden="true">◆</span><div><h3>' + escape(title(item)) + '</h3><p>' + escape(words(item.state || 'active')) + '</p>' + (item.description ? '<p>' + escape(item.description) + '</p>' : '') + actionButtons(item, title(item)) + '</div></article>').join('') + '</div>' : '')
        + actionButtons(board, 'Inventory')
        + materialsExchangeView();
    }

    function ingredients(items, caption) {
      if (!list(items).length) return '';
      return '<div class="fieldwork-materials"><span>' + escape(caption) + '</span>' + list(items).map(item => '<b>' + count(item.quantity ?? item.qty) + '× ' + escape(item.title || words(item.templateId || item.assetType || 'item')) + '</b>').join('') + '</div>';
    }

    function recipesView() {
      const recipes = list(boards.recipes && boards.recipes.recipes);
      return '<div class="fieldwork-intro"><h2>The workbench</h2><p>Choose what to make. Each recipe shows the materials you need, the cost and what you will receive.</p></div><div class="fieldwork-grid">'
        + (recipes.map(recipe => '<article class="fieldwork-card" data-fieldwork-recipe="' + escape(recipe.id) + '"><header><h3>' + escape(title(recipe)) + '</h3>' + stamp(recipe.available ? 'ready' : 'requirements') + '</header>'
          + (recipe.description ? '<p>' + escape(recipe.description) + '</p>' : '') + ingredients(recipe.inputs, 'Consumes') + ingredients(recipe.outputs, 'Creates')
          + (Number.isFinite(recipe.cashCost) ? '<p class="fieldwork-cost">Cash cost: $' + count(recipe.cashCost) + '</p>' : '') + blockers(recipe.blockedBy)
          + actionButtons(recipe, title(recipe), true) + '</article>').join('') || empty('No recipes are currently issued.')) + '</div>';
    }

    function dialogue(node) {
      const lines = typeof node.dialogue === 'string'
        ? [{ text: node.dialogue }]
        : (node.dialogue && typeof node.dialogue === 'object' && !Array.isArray(node.dialogue))
          ? [node.dialogue]
          : list(node.dialogue);
      return lines.map(line => {
        if (typeof line === 'string') line = { text: line };
        if (!line || typeof line.text !== 'string') return '';
        return '<blockquote class="fieldwork-dialogue">' + (line.speaker ? '<cite>' + escape(line.speaker) + '</cite>' : '') + '<p>' + escape(line.text) + '</p></blockquote>';
      }).join('') + (node.description ? '<p>' + escape(node.description) + '</p>' : '') + (node.prompt ? '<p class="fieldwork-prompt">' + escape(node.prompt) + '</p>' : '');
    }

    function skillCheckHint(check) {
      if (!check) return '';
      if (typeof check === 'string') return '<p class="fieldwork-prompt"><b>Skill check:</b> ' + escape(words(check)) + '</p>';
      if (typeof check !== 'object') return '';
      const name = check.label || check.name || words(check.skill || check.skillId || 'skill');
      const met = typeof check.passed === 'boolean' ? check.passed : typeof check.met === 'boolean' ? check.met : typeof check.unlocked === 'boolean' ? check.unlocked : null;
      const note = check.hint || check.bonus || check.description || check.effect || '';
      return '<p class="fieldwork-prompt"><b>Skill check:</b> ' + escape(name) + (met === true ? ' · ✓ qualified' : met === false ? ' · unlearned' : '') + (note ? ' — ' + escape(note) : '') + '</p>';
    }

    function progress(board) {
      const nodes = list(board && board.nodes);
      const completed = Number(board && board.progress && board.progress.completed) || nodes.filter(node => node.status === 'completed').length;
      const total = Number(board && board.progress && board.progress.total) || nodes.length;
      return total ? '<div class="fieldwork-progress"><span>' + completed + ' / ' + total + (board.progress ? ' steps' : ' visible steps') + ' complete</span><progress value="' + completed + '" max="' + total + '">' + completed + '/' + total + '</progress></div>' : '';
    }

    function nodeCard(node, showActions = true, fallbackActions = null) {
      const isEvidence = node.type === 'evidence' || Boolean(node.evidence || node.evidenceBadge || node.clue);
      const evidenceLabel = typeof node.evidenceBadge === 'string' && node.evidenceBadge ? node.evidenceBadge : 'evidence';
      const evidenceLines = [
        ...(node.privateEvidence ? textLines(node.privateEvidence) : []),
        ...(typeof node.clue === 'string' ? [node.clue] : []),
        ...(typeof node.evidenceText === 'string' ? [node.evidenceText] : []),
        ...(typeof node.evidence === 'string' ? [node.evidence] : []),
      ];
      const issued = list(node.uiActions || node.actions);
      const usedActionRefs = new Set();
      const chosenId = node.chosenOption || node.selectedChoice || node.choice || '';
      let choicesHtml = '';
      if (node.type === 'choice' || list(node.options).length) {
        choicesHtml = '<div class="fieldwork-choices">' + list(node.options).map(option => {
          if (!option || typeof option !== 'object') return '';
          const optId = String(option.id || option.optionId || '');
          const matched = issued.find(a => a && a.body && (a.body.choice === optId || a.body.optionId === optId));
          if (matched) usedActionRefs.add(matched);
          const optAction = matched || (validAction(option.action) ? option.action : null) || (
            showActions && optId && selectedMystery && node.status !== 'completed' && node.status !== 'excluded'
              ? {
                  method: 'POST',
                  path: typeof option.path === 'string' && ACTION_PATH.test(option.path)
                    ? option.path
                    : '/v1/worldgraph/mysteries/' + encodeURIComponent(selectedMystery) + '/choices/' + encodeURIComponent(node.id),
                  body: (option.body && typeof option.body === 'object' && !Array.isArray(option.body))
                    ? option.body
                    : { ...(node.interactionId ? { interactionId: node.interactionId } : {}), optionId: optId },
                  available: option.available !== false && node.available !== false && !list(option.blockedBy).length && !list(node.blockedBy).length,
                  blockedBy: list(option.blockedBy),
                  label: option.label || ('Choose: ' + (option.title || words(optId))),
                  consequence: option.consequence || 'Commits this branch in the case.',
                }
              : null
          );
          return '<div><b>' + escape(option.title || words(optId)) + ((option.chosen || (chosenId && chosenId === optId)) ? ' ✓' : '') + '</b>'
            + (option.description ? '<p>' + escape(option.description) + '</p>' : '')
            + (option.heatDelta ? '<small>Heat impact: +' + count(option.heatDelta) + '</small>' : '')
            + (option.maxHeat != null ? '<small>Requires street heat ≤ ' + count(option.maxHeat) + '</small>' : '')
            + skillCheckHint(option.skillCheck || option.skillHint)
            + (option.consequence ? '<small>' + escape(option.consequence) + '</small>' : '')
            + (showActions && optAction ? actionButtons(option, option.title || words(optId), false, [optAction]) : '')
            + '</div>';
        }).join('') + '</div>';
      }
      const remainingActions = issued.filter(a => !usedActionRefs.has(a));
      const finalActions = remainingActions.length ? remainingActions : list(fallbackActions);
      return '<article class="fieldwork-node' + (node.status === 'completed' ? ' fieldwork-node--complete' : '') + '" data-fieldwork-node="' + escape(node.id) + '"><header><h3>' + escape(title(node)) + '</h3>'
        + (isEvidence ? stamp(evidenceLabel) : '') + (node.district ? stamp(node.district) : '') + stamp(node.status) + '</header>'
        + dialogue(node) + skillCheckHint(node.skillCheck || node.skillHint || node.skill)
        + evidenceLines.map(line => '<blockquote class="fieldwork-clue">' + escape(line) + '</blockquote>').join('')
        + choicesHtml
        + blockers(node.blockedBy) + (showActions ? actionButtons(node, title(node), true, finalActions) : '') + '</article>';
    }

    function mysteriesView() {
      const board = boards.mysteries || {}, cases = list(board.mysteries);
      const index = cases.map(item => '<article class="fieldwork-card" data-fieldwork-case="' + escape(item.graphId) + '"><header><h3>' + escape(item.title || words(item.graphId)) + '</h3>' + stamp(item.status) + '</header>'
        + dialogue(item) + (item.instanceId ? '<button type="button" data-fieldwork-mystery="' + escape(item.graphId) + '">Read this journal</button>' : '')
        + actionButtons(item, item.title || 'Investigation') + '</article>').join('');
      const detail = mysteryDetail ? '<section class="fieldwork-case"><div class="fieldwork-case__heading"><h2>' + escape(cases.find(item => item.graphId === selectedMystery)?.title || 'Investigation') + '</h2>' + stamp(mysteryDetail.status) + '</div>'
        + dialogue(mysteryDetail) + progress(mysteryDetail) + nextLead(mysteryDetail) + list(mysteryDetail.nodes).map(node => nodeCard(node)).join('') + actionButtons(mysteryDetail, 'Investigation') + '</section>' : '';
      const historical = list(board.historicalInstances).map(instance => '<article class="fieldwork-card"><header><h3>' + escape(instance.title || words(instance.graphId)) + '</h3>' + stamp(instance.status) + '</header><p>Recorded work from a previous character. Custody and escrow stay attached to that history.</p>' + actionButtons(instance, 'Historical investigation') + '</article>').join('');
      return '<div class="fieldwork-intro"><h2>Your journal</h2><p>Follow a lead, make your choice, and see where the story takes you. Your progress is saved as you go.</p></div>' + detail
        + (detail ? '<h2 class="fieldwork-section-title">Your stories</h2>' : '') + '<div class="fieldwork-grid">' + (index || empty('Meet The Fixer in your neighborhood to find your first lead.')) + '</div>'
        + (historical ? '<h2 class="fieldwork-section-title">Unfinished records</h2><div class="fieldwork-grid">' + historical + '</div>' : '');
    }

    function nextLead(board) {
      if (board.status === 'completed') return '<aside class="fieldwork-next-lead fieldwork-next-lead--complete"><span aria-hidden="true">✓</span><div><h3>Case closed</h3><p>Your choices and the outcome are recorded. Explore your inventory or pick another story below.</p><button type="button" data-fieldwork-keepsakes>View inventory &amp; keepsakes</button></div></aside>';
      const next = list(board.nodes).find(node => list(node.uiActions || node.actions).some(action => validAction(action) && action.available));
      return next ? '<aside class="fieldwork-next-lead"><div><h3>Your next lead</h3><p>' + escape(title(next)) + '</p><button type="button" data-fieldwork-lead="' + escape(next.id) + '">Review this step ↓</button></div></aside>' : '';
    }

    function operationsView() {
      const board = boards.operations || {}, operations = list(board.operations), catalog = list(board.catalog);
      const activeOps = operations.filter(item => Boolean(item && (item.operationId || ['forming', 'active', 'in_progress', 'ready', 'completed', 'canceled'].includes(item.status))));
      const openableRaw = [...catalog, ...operations.filter(item => item && !item.operationId && (item.graphId || item.id) && !activeOps.includes(item))];
      const seenOpen = new Set();
      const openable = openableRaw.filter(item => {
        const key = String(item.graphId || item.id || item.operationNodeId || '');
        if (!key || seenOpen.has(key)) return false;
        seenOpen.add(key);
        return true;
      });
      const catalogCards = openable.map(item => {
        const gid = String(item.graphId || item.id || '');
        const issued = list(item.uiActions || item.actions);
        const roleLabels = list(item.roles).map(r => typeof r === 'string' ? words(r) : (r.title || words(r.roleId || r.id || 'role')));
        const fallbackOpen = !issued.length && gid ? [{
          method: 'POST',
          path: '/v1/worldgraph/operations/' + encodeURIComponent(gid) + '/open',
          body: {},
          available: item.available !== false && !list(item.blockedBy).length,
          blockedBy: list(item.blockedBy),
          label: 'Open Operation',
          consequence: 'Opens a shared Crew operation board so crewmates can claim roles and contribute steps.',
        }] : null;
        return '<article class="fieldwork-card" data-fieldwork-op-catalog="' + escape(gid) + '"><header><h3>' + escape(item.title || words(item.operationNodeId || gid)) + '</h3>' + stamp(item.available === false ? 'requirements' : 'openable') + '</header>'
          + (item.description ? '<p>' + escape(item.description) + '</p>' : '')
          + '<p>' + count(item.minimumDistinctAccounts || roleLabels.length || 3) + ' distinct Crew members required' + (roleLabels.length ? ' · Roles: ' + roleLabels.map(escape).join(' / ') : '') + '.</p>'
          + blockers(item.blockedBy)
          + actionButtons(item, item.title || 'Crew operation', true, issued.length ? issued : fallbackOpen) + '</article>';
      }).join('');
      const activeCards = activeOps.map(item => {
        const oid = String(item.operationId || item.id || '');
        const filled = item.filledRoleCount ?? list(item.roles).filter(r => r.filled).length;
        const required = item.requiredRoleCount ?? (list(item.roles).length || item.minimumDistinctAccounts || 3);
        return '<article class="fieldwork-card" data-fieldwork-op-item="' + escape(oid) + '"><header><h3>' + escape(item.title || words(item.operationNodeId || item.graphId || oid)) + '</h3>' + stamp(item.status || 'forming') + '</header>'
          + (item.description ? '<p>' + escape(item.description) + '</p>' : '')
          + '<p>' + count(filled) + ' / ' + count(required) + ' roles filled.</p>' + blockers(item.blockedBy)
          + (oid ? '<button type="button" data-fieldwork-operation="' + escape(oid) + '">Open operation board</button>' : '')
          + actionButtons(item, item.title || 'Crew operation', true) + '</article>';
      }).join('');
      let detail = '';
      if (operationDetail) {
        const opId = String(operationDetail.operationId || operationDetail.id || selectedOperation || '');
        const opClosed = ['completed', 'canceled', 'abandoned'].includes(operationDetail.status);
        const roles = list(operationDetail.roles);
        const myRole = roles.find(r => r.mine || (r.characterId && r.characterId === characterId)) || (roleDetail?.roleId ? { roleId: roleDetail.roleId } : null);
        const steps = list(operationDetail.nodes?.length ? operationDetail.nodes : operationDetail.steps);
        const roleCards = roles.map(role => {
          const rid = String(role.roleId || role.id || '');
          const issuedRole = list(role.uiActions || role.actions);
          const canClaimFallback = !issuedRole.length && !role.filled && !myRole && !opClosed && opId && rid;
          const fallbackClaim = canClaimFallback ? [{
            method: 'POST',
            path: '/v1/worldgraph/operations/' + encodeURIComponent(opId) + '/roles/' + encodeURIComponent(rid) + '/claim',
            body: {},
            available: role.available !== false && !list(role.blockedBy).length,
            blockedBy: list(role.blockedBy),
            label: 'Claim Role',
            consequence: 'Assigns you as ' + (role.title || words(rid)) + ' and unlocks this role’s private clue and steps.',
          }] : null;
          const holder = role.holderName || role.claimedBy || role.characterName || '';
          return '<article class="fieldwork-card" data-fieldwork-role="' + escape(rid) + '"><header><h3>' + escape(role.title || words(rid)) + '</h3>' + stamp(role.mine ? 'your role' : role.filled ? 'filled' : 'open') + '</header>'
            + (role.description ? '<p>' + escape(role.description) + '</p>' : '')
            + '<p>' + (holder ? 'Claimed by ' + escape(holder) + ' · ' : '') + count(role.contributions) + ' contributions</p>'
            + blockers(role.blockedBy)
            + actionButtons(role, role.title || 'Crew role', true, issuedRole.length ? issuedRole : fallbackClaim) + '</article>';
        }).join('');
        const roleInfo = roleDetail?.role && typeof roleDetail.role === 'object' ? roleDetail.role : roleDetail;
        const roleClues = roleDetail ? [
          ...(typeof roleInfo?.clue === 'string' ? [roleInfo.clue] : []),
          ...(typeof roleInfo?.privateClue === 'string' ? [roleInfo.privateClue] : []),
          ...(typeof roleInfo?.briefing === 'string' ? [roleInfo.briefing] : []),
          ...(roleInfo?.privateEvidence ? textLines(roleInfo.privateEvidence) : []),
          ...(roleInfo !== roleDetail && roleDetail.privateEvidence ? textLines(roleDetail.privateEvidence) : []),
        ] : [];
        const roleNodes = roleDetail ? list(roleDetail.nodes?.length ? roleDetail.nodes : roleDetail.steps) : [];
        const rolePanel = roleDetail
          ? '<div class="fieldwork-role"><h2>Your role' + (roleInfo?.title || roleInfo?.roleId ? ' · ' + escape(roleInfo.title || words(roleInfo.roleId)) : '') + '</h2>'
            + (roleInfo?.summary ? '<p>' + escape(roleInfo.summary) + '</p>' : '<p>Only your assigned role receives these private clues and staged contribution actions.</p>')
            + roleClues.map(line => '<blockquote class="fieldwork-clue">' + escape(line) + '</blockquote>').join('')
            + roleNodes.map(node => {
              const issuedStep = list(node.uiActions || node.actions);
              const fallbackStep = !issuedStep.length && !opClosed && node.status !== 'completed' && node.status !== 'excluded' && opId && node.id ? [{
                method: 'POST',
                path: '/v1/worldgraph/operations/' + encodeURIComponent(opId) + '/steps/' + encodeURIComponent(node.id) + '/contribute',
                body: {},
                available: node.available !== false && !list(node.blockedBy).length,
                blockedBy: list(node.blockedBy),
                label: 'Contribute Step',
                consequence: 'Records your role contribution toward ' + title(node) + '.',
              }] : null;
              return nodeCard(node, true, fallbackStep);
            }).join('') + '</div>'
          : '';
        const sharedNodes = steps.map(node => {
          const isMyStep = myRole && node.roleId && node.roleId === (myRole.roleId || myRole.id);
          const issuedStep = list(node.uiActions || node.actions);
          const showStepActions = Boolean(issuedStep.length || node.canContribute || isMyStep);
          const fallbackStep = !issuedStep.length && showStepActions && !opClosed && node.status !== 'completed' && node.status !== 'excluded' && opId && node.id ? [{
            method: 'POST',
            path: '/v1/worldgraph/operations/' + encodeURIComponent(opId) + '/steps/' + encodeURIComponent(node.id) + '/contribute',
            body: {},
            available: node.available !== false && !list(node.blockedBy).length,
            blockedBy: list(node.blockedBy),
            label: 'Contribute Step',
            consequence: 'Records your role contribution toward ' + title(node) + '.',
          }] : null;
          return nodeCard(node, showStepActions, fallbackStep);
        }).join('');
        const opActions = [...list(operationDetail.uiActions || operationDetail.actions)];
        const hasPath = suffix => opActions.some(a => typeof a?.path === 'string' && a.path.endsWith(suffix));
        if (!opClosed && opId && !hasPath('/complete') && (operationDetail.canComplete || (steps.length > 0 && steps.every(s => s.status === 'completed')))) {
          opActions.push({
            method: 'POST',
            path: '/v1/worldgraph/operations/' + encodeURIComponent(opId) + '/complete',
            body: {},
            available: operationDetail.canComplete !== false,
            blockedBy: [],
            label: 'Complete Operation',
            consequence: 'Finalizes the completed operation and distributes its recorded rewards.',
          });
        }
        if (!opClosed && opId && !hasPath('/cancel') && (operationDetail.canCancel || operationDetail.isOpener || operationDetail.mine)) {
          opActions.push({
            method: 'POST',
            path: '/v1/worldgraph/operations/' + encodeURIComponent(opId) + '/cancel',
            body: {},
            available: true,
            blockedBy: [],
            label: 'Cancel Operation',
            consequence: 'Cancels the operation and returns held escrow to its recorded depositors.',
          });
        }
        detail = '<section class="fieldwork-case"><div class="fieldwork-case__heading"><h2>' + escape(operationDetail.title || words(operationDetail.graphId || 'Crew operation')) + '</h2>' + stamp(operationDetail.status) + '</div>'
          + (operationDetail.description ? '<p>' + escape(operationDetail.description) + '</p>' : '')
          + '<p>' + count(operationDetail.filledRoleCount ?? roles.filter(r => r.filled).length) + ' / ' + count(operationDetail.requiredRoleCount ?? roles.length) + ' roles filled</p>'
          + '<div class="fieldwork-grid">' + roleCards + '</div>'
          + progress(operationDetail) + sharedNodes + rolePanel
          + actionButtons(operationDetail, operationDetail.title || 'Crew operation', false, opActions) + '</section>';
      }
      const currentIds = new Set(activeOps.map(item => item.operationId || item.id).filter(Boolean));
      const recovery = list(board.recoverableOperations).filter(item => !currentIds.has(item.operationId))
        .map(item => '<article class="fieldwork-card"><header><h3>' + escape(item.title || 'Recorded Crew operation') + '</h3>' + stamp(item.status) + '</header><p>Work you opened with an earlier Crew. Closing it returns held items to their recorded depositors.</p>' + actionButtons(item, 'Recorded Crew operation') + '</article>').join('');
      return '<div class="fieldwork-intro"><h2>The shared job</h2><p>Open a Crew operation, claim an issued role, follow its private clues and contribute your staged steps.</p></div>'
        + (catalogCards ? '<h2 class="fieldwork-section-title">Openable Crew operations</h2><div class="fieldwork-grid">' + catalogCards + '</div>' : '')
        + (activeCards ? '<h2 class="fieldwork-section-title">Active Crew operations</h2><div class="fieldwork-grid">' + activeCards + '</div>' : (!catalogCards ? '<div class="fieldwork-grid">' + empty('No shared operations are currently issued.') + '</div>' : ''))
        + detail
        + (recovery ? '<h2 class="fieldwork-section-title">Recover earlier work</h2><div class="fieldwork-grid">' + recovery + '</div>' : '');
    }

    function draw() {
      if (destroyed) return;
      document.dispatchEvent(new CustomEvent('omerta:fieldwork-before-render', { detail: { root, view, characterId } }));
      actions.clear(); actionSequence = 0;
      const pane = panes[view], label = VIEWS.find(([key]) => key === view)[1];
      const content = view === 'recipes' ? recipesView() : view === 'mysteries' ? mysteriesView() : view === 'operations' ? operationsView() : inventoryView();
      const paneNotice = pane.error ? '<div class="fieldwork-pane-error" role="alert"><b>' + escape(label) + ' could not load.</b><p>' + escape(pane.error) + '</p>'
        + (boards[view] ? '<p>Your last loaded record is shown. Retry to use current actions.</p>' : '')
        + '<button type="button" data-fieldwork-pane-retry="' + view + '"' + (loading || busy ? ' disabled' : '') + '>Retry ' + escape(label) + '</button></div>' : '';
      root.innerHTML = '<header class="fieldwork-mast"><div><span>Inventory &amp; fieldwork</span><h2 class="fieldwork-title">The field office</h2><p>Your materials, investigations and shared work in one place.</p></div><button type="button" data-fieldwork-city' + (busy ? ' disabled' : '') + '>Return to the neighborhood</button></header>'
        + '<div class="fieldwork-toolbar"><nav aria-label="Fieldwork sections">' + VIEWS.map(([id, label]) => '<button type="button" data-fieldwork-view="' + id + '" aria-pressed="' + String(view === id) + '"' + (busy ? ' disabled' : '') + '>' + label + '</button>').join('') + '</nav><button type="button" data-fieldwork-refresh' + (loading || busy || sessionUnavailable ? ' disabled' : '') + '>' + (loading ? 'Updating…' : 'Refresh') + '</button></div>'
        + (notice ? '<div class="fieldwork-notice' + (noticeBad ? ' fieldwork-notice--error' : '') + '" role="' + (noticeBad ? 'alert' : 'status') + '">' + escape(notice)
          + (retry ? '<button type="button" data-fieldwork-retry' + (busy || loading ? ' disabled' : '') + '>Retry this same action</button><button type="button" data-fieldwork-dismiss>Dismiss</button>' : '') + '</div>' : '')
        + '<div class="fieldwork-body" aria-busy="' + String(busy || pane.loading) + '">'
        + (sessionUnavailable ? '<div class="fieldwork-empty" role="status">Restore your session to read your records.</div>' : paneNotice
          + (boards[view] ? content : pane.loading ? '<div class="fieldwork-empty" role="status">Opening ' + escape(label) + '…</div>' : '')) + '</div>';
      root.querySelectorAll('[data-fieldwork-view]').forEach(button => { button.onclick = () => selectView(button.dataset.fieldworkView); });
      root.querySelector('[data-fieldwork-city]').onclick = () => { if (options.onNavigate) options.onNavigate('map'); };
      root.querySelector('[data-fieldwork-refresh]').onclick = () => { recoveryRequired = false; load(); };
      root.querySelector('[data-fieldwork-pane-retry]')?.addEventListener('click', async event => {
        const button = event.currentTarget, key = view, identity = characterId;
        recoveryRequired = false; await load([key]);
        if (active() && key === view && identity === characterId && document.activeElement === document.body) {
          (root.querySelector('[data-fieldwork-pane-retry]') || root.querySelector('[data-fieldwork-view="' + key + '"]'))?.focus({ preventScroll: true });
        }
      });
      root.querySelector('[data-fieldwork-retry]')?.addEventListener('click', () => run(retry.entry, retry.key, true));
      root.querySelector('[data-fieldwork-dismiss]')?.addEventListener('click', () => { retry = null; notice = ''; draw(); });
      root.querySelectorAll('[data-fieldwork-action]').forEach(button => { button.onclick = () => { const entry = actions.get(button.dataset.fieldworkAction); if (entry) run(entry); }; });
      root.querySelector('[data-fieldwork-wg-list-form]')?.addEventListener('submit', event => {
        event.preventDefault();
        const form = event.currentTarget;
        const templateId = String(form.elements.templateId?.value || '').trim();
        const qty = Math.floor(Number(form.elements.qty?.value || 0));
        const price = Math.floor(Number(form.elements.price?.value || 0));
        if (!templateId || !(qty >= 1 && qty <= 9999) || !(price >= 100 && price <= 50_000_000)) {
          notice = 'Choose a material, whole quantity (1–9,999), and cash price between $100 and $50,000,000 to list.'; noticeBad = true; draw(); return;
        }
        run({
          action: {
            method: 'POST',
            path: '/v1/market/wg/list',
            body: { templateId, qty, price },
            available: true,
            label: 'List ' + qty + '× ' + words(templateId),
            consequence: 'Escrows ' + qty + '× ' + words(templateId) + ' on the Materials Exchange for $' + count(price) + '.',
          },
          context: 'List material on exchange',
          description: 'Escrows ' + qty + '× ' + words(templateId) + ' on the Materials Exchange for $' + count(price) + '.',
        });
      });
      root.querySelectorAll('[data-fieldwork-mystery]').forEach(button => { button.onclick = () => { selectedMystery = button.dataset.fieldworkMystery; mysteryDetail = null; load(['mysteries']); }; });
      root.querySelectorAll('[data-fieldwork-operation]').forEach(button => { button.onclick = () => { selectedOperation = button.dataset.fieldworkOperation; operationDetail = roleDetail = null; load(['operations']); }; });
      root.querySelector('[data-fieldwork-keepsakes]')?.addEventListener('click', () => selectView('inventory'));
      root.querySelector('[data-fieldwork-lead]')?.addEventListener('click', event => {
        const card = [...root.querySelectorAll('[data-fieldwork-node]')].find(node => node.dataset.fieldworkNode === event.currentTarget.dataset.fieldworkLead);
        if (card) { card.tabIndex = -1; card.scrollIntoView({ block: 'center', behavior: 'instant' }); card.focus({ preventScroll: true }); }
      });
      document.dispatchEvent(new CustomEvent('omerta:fieldwork-rendered', { detail: { root, view, boards, mysteryDetail, operationDetail, roleDetail, loading, busy, characterId } }));
    }

    function selectView(nextView) {
      // Explicit navigation shares the section buttons' guard; refreshes retain the reader's view.
      if (!active() || busy || !VIEWS.some(([id]) => id === nextView)) return false;
      view = nextView; draw(); return true;
    }

    function readError(response) {
      const error = new Error(response?.body?.message || 'The record could not be read. Retry to try again.');
      error.status = response?.code; error.code = response?.body?.error;
      return error;
    }
    const sessionError = error => error.status === 401 || ['no_character', 'token_revoked'].includes(error.code);

    async function read(path, token) {
      const response = await options.api('GET', path);
      if (destroyed || token !== revision) return null;
      if (!response || response.code >= 400) throw readError(response);
      if (!response.body || typeof response.body !== 'object' || Array.isArray(response.body)) throw new Error('The record is incomplete. Retry to read it again.');
      return response.body;
    }

    async function restoreSession(error) {
      sessionUnavailable = true; revision++; loading = false;
      for (const key of Object.keys(boards)) delete boards[key];
      for (const pane of Object.values(panes)) { pane.loading = false; pane.error = ''; }
      selectedMystery = selectedOperation = ''; mysteryDetail = operationDetail = roleDetail = exchangeBoard = null;
      retry = null; cancelConfirmation?.(); notice = error.message; noticeBad = true; draw();
      const token = revision;
      // The existing session refresh owns logout and character-recovery screens.
      try {
        const refreshed = options.refresh ? await options.refresh() : null;
        if (!active() || token !== revision) return;
        const who = refreshed?.body?.player?.character || refreshed?.body?.player || refreshed?.body?.character || refreshed?.body;
        if (refreshed?.code < 400 && typeof who?.id === 'string') {
          const changed = who.id !== characterId;
          options.character = who; characterId = who.id; sessionUnavailable = false; recoveryRequired = !changed;
          notice = changed ? '' : 'Your session is available. Reload your records to continue.'; noticeBad = false;
          if (changed) await load();
          else {
            for (const pane of Object.values(panes)) pane.error = 'Retry this record after the session check.';
            draw();
          }
        }
      } catch { /* records remain hidden until the session is restored */ }
    }

    async function load(requested = Object.keys(READS)) {
      if (!active() || sessionUnavailable) return;
      const token = ++revision;
      const pending = Object.keys(READS).filter(key => panes[key]?.loading && !boards[key]);
      const keys = [...new Set([...requested, ...pending])].filter(key => Object.hasOwn(READS, key));
      for (const key of Object.keys(panes)) {
        if (!keys.includes(key)) panes[key].loading = false;
      }
      for (const key of keys) { panes[key].loading = true; panes[key].error = ''; }
      loading = true; draw();
      try {
        for (const key of keys) {
          try {
            const board = await read(READS[key], token);
            if (!board) return;
            const fields = key === 'inventory' ? ['stacks', 'items'] : [key];
            if (fields.some(field => !Array.isArray(board[field]))) throw new Error('The record is incomplete. Retry to read it again.');
            boards[key] = board;
            if (key === 'inventory') {
              try {
                const exResp = await options.api('GET', '/v1/market/wg');
                if (destroyed || token !== revision) return;
                if (exResp && exResp.code >= 200 && exResp.code < 400 && exResp.body && typeof exResp.body === 'object') {
                  exchangeBoard = exResp.body;
                } else {
                  exchangeBoard = { listings: [] };
                }
              } catch {
                if (destroyed || token !== revision) return;
                exchangeBoard = { listings: [] };
              }
            }
            if (key === 'mysteries') {
              if (!selectedMystery) selectedMystery = (board.mysteries.find(item => item.instanceId && item.status === 'active')
                || board.mysteries.find(item => item.instanceId))?.graphId || '';
              if (selectedMystery && board.mysteries.some(item => item.graphId === selectedMystery && item.instanceId)) {
                const detail = await read('/v1/worldgraph/mysteries/' + encodeURIComponent(selectedMystery), token);
                if (!detail) return;
                if (!Array.isArray(detail.nodes)) throw new Error('The journal is incomplete. Retry to read it again.');
                mysteryDetail = detail;
              } else mysteryDetail = null;
            }
            if (key === 'operations') {
              const activeIds = board.operations.map(item => item && (item.operationId || (['forming', 'active', 'in_progress', 'ready', 'completed', 'canceled'].includes(item.status) ? item.id : null))).filter(Boolean);
              if (!selectedOperation) selectedOperation = activeIds[0] || '';
              if (selectedOperation && activeIds.includes(selectedOperation)) {
                const rawDetail = await read('/v1/worldgraph/operations/' + encodeURIComponent(selectedOperation), token);
                if (!rawDetail) return;
                const detail = (rawDetail.operation && typeof rawDetail.operation === 'object' && !Array.isArray(rawDetail.operation))
                  ? rawDetail.operation
                  : rawDetail;
                if (!Array.isArray(detail.nodes) && Array.isArray(detail.steps)) detail.nodes = detail.steps;
                if (!Array.isArray(detail.nodes) || !Array.isArray(detail.roles)) throw new Error('The operation is incomplete. Retry to read it again.');
                operationDetail = detail;
                const role = await options.api('GET', '/v1/worldgraph/operations/' + encodeURIComponent(selectedOperation) + '/role');
                if (destroyed || token !== revision) return;
                if (sessionError(readError(role))) throw readError(role);
                const roleAbsent = role && [400, 403, 404].includes(role.code) && ['operation_unavailable', 'no_role', 'role_not_assigned', 'not_assigned'].includes(role.body?.error || (role.code === 404 ? 'operation_unavailable' : ''));
                if (!role || (role.code >= 400 && !roleAbsent)) throw readError(role);
                if (role.code < 400 && role.body && !Array.isArray(role.body.nodes) && Array.isArray(role.body.steps)) role.body.nodes = role.body.steps;
                roleDetail = role.code < 400 && role.body ? role.body : null;
              } else operationDetail = roleDetail = null;
            }
            panes[key].error = '';
          } catch (error) {
            if (token !== revision || destroyed) return;
            if (sessionError(error)) { await restoreSession(error); return; }
            panes[key].error = error.message || 'The record could not be read.';
          } finally {
            if (token === revision && !destroyed) { panes[key].loading = false; draw(); }
          }
        }
      } finally {
        if (token === revision && !destroyed) { loading = false; draw(); }
      }
    }

    function consequence(action, context, entity) {
      if (action.path.includes('/recipes/') && entity) {
        const terms = [];
        for (const [key, label] of [['inputs', 'Consumes'], ['outputs', 'Creates']]) {
          const items = list(entity[key]).filter(item => Number.isFinite(item.quantity ?? item.qty) && (item.quantity ?? item.qty) > 0);
          if (items.length) terms.push(label + ': ' + items.map(item => count(item.quantity ?? item.qty) + '× ' + (item.title || words(item.templateId || item.assetType || 'item'))).join(', ') + '.');
        }
        if (Number.isFinite(entity.cashCost)) terms.push('Cash cost: $' + count(entity.cashCost) + '.');
        if (action.consequence) terms.push(action.consequence);
        if (terms.length) return terms.join(' ');
      }
      if (action.consequence) return action.consequence;
      if (action.path.includes('/salvage/')) return 'This consumes the selected vehicle. The server determines the materials recovered.';
      if (action.path.endsWith('/craft')) return 'This consumes the listed materials and cash cost for ' + context + '.';
      if (action.path.endsWith('/assign-current-character')) return 'This transfers the item to the current character. It does not automatically pass to another life.';
      if (action.path.includes('/choices/')) return 'This commits a branch in the case. You cannot replace it with another choice later.';
      if (action.path.endsWith('/cancel')) return 'This ends the run and returns its recorded escrow according to the game rules.';
      return '';
    }

    async function confirmAction(action, description) {
      if (!description) return true;
      if (options.confirm) return await options.confirm(action.label || 'Confirm this action', description, { yes: 'Confirm', danger: true }) === true;
      return new Promise(resolve => {
        const returnFocus = document.activeElement;
        const panel = document.createElement('div');
        panel.className = 'fieldwork-confirm'; panel.setAttribute('role', 'alertdialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', action.label || 'Confirm this action');
        panel.innerHTML = '<div><h2>' + escape(action.label || 'Confirm this action') + '</h2><p>' + escape(description) + '</p><button type="button" data-fieldwork-cancel>Cancel</button><button type="button" data-fieldwork-confirm>Confirm</button></div>';
        root.append(panel);
        const finish = result => { cancelConfirmation = null; panel.remove(); if (returnFocus?.isConnected) returnFocus.focus(); resolve(result); };
        cancelConfirmation = () => finish(false);
        panel.querySelector('[data-fieldwork-cancel]').onclick = () => finish(false);
        panel.querySelector('[data-fieldwork-confirm]').onclick = () => finish(true);
        panel.addEventListener('keydown', event => {
          if (event.key === 'Escape') { event.preventDefault(); finish(false); }
          if (event.key === 'Tab') {
            const buttons = [...panel.querySelectorAll('button')], index = buttons.indexOf(document.activeElement);
            event.preventDefault(); buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
          }
        });
        panel.querySelector('[data-fieldwork-cancel]').focus();
      });
    }

    async function run(entry, retainedKey, alreadyConfirmed = false) {
      if (!active() || sessionUnavailable || busy || loading || !entry || !validAction(entry.action) || entry.action.available === false
        || (!alreadyConfirmed && panes[view].error)) return;
      const action = entry.action;
      const key = retainedKey || crypto.randomUUID();
      const attemptedCharacter = characterId;
      busy = true; draw();
      try {
        if (!alreadyConfirmed && !await confirmAction(action, entry.description)) return;
        if (!active() || attemptedCharacter !== characterId) return;
        const response = await options.act(action.method, action.path, action.body || {}, { label: action.label || entry.context, idempotencyKey: key });
        if (destroyed) return;
        if (attemptedCharacter !== characterId) { await load(); return; }
        if (sessionError(readError(response))) { await restoreSession(readError(response)); return; }
        if (!response || response.ignored || !(response.code >= 200 && response.code < 400)) {
          notice = response?.body?.message || 'The action was not confirmed. Refresh the record before deciding what to do next.';
          noticeBad = true;
          retry = !response || response.code >= 500 || ['offline', 'in_progress', 'idempotency_in_progress'].includes(response.body?.error) ? { entry, key } : null;
        } else {
          notice = (action.label || entry.context) + ' completed.'; noticeBad = false; retry = null;
          const started = action.path.match(/^\/v1\/worldgraph\/mysteries\/([^/]+)\/start$/);
          if (started) { selectedMystery = decodeURIComponent(started[1]); mysteryDetail = null; }
          const openedOp = (response.body?.operation && typeof response.body.operation === 'object' && !Array.isArray(response.body.operation))
            ? response.body.operation
            : response.body;
          if (action.path.endsWith('/open') && (openedOp?.operationId || openedOp?.id)) {
            selectedOperation = openedOp.operationId || openedOp.id; operationDetail = roleDetail = null;
          }
          if (options.refresh) {
            const refreshed = await options.refresh();
            if (refreshed?.code < 400 && refreshed.body) options.character = refreshed.body.character || refreshed.body;
          }
          await load();
        }
      } catch (error) {
        if (!destroyed) { notice = 'The response could not be confirmed. Retry this same action to recover its result.'; noticeBad = true; retry = { entry, key }; }
      } finally {
        if (!destroyed) { busy = false; draw(); }
      }
    }

    const navigateFieldwork = event => {
      if (!active() || busy || !event.detail || !VIEWS.some(([id]) => id === event.detail.view)) return;
      view = event.detail.view;
      if (typeof event.detail.graphId === 'string') selectedMystery = event.detail.graphId;
      if (typeof event.detail.operationId === 'string') selectedOperation = event.detail.operationId;
      load([view]);
    };
    document.addEventListener('omerta:fieldwork-navigate', navigateFieldwork);
    draw(); load();
    return {
      selectView,
      update(nextOptions) {
        const nextId = nextOptions?.character && nextOptions.character.id;
        options = { ...options, ...nextOptions };
        if (nextId && nextId !== characterId) {
          characterId = nextId; revision++; selectedMystery = selectedOperation = ''; mysteryDetail = operationDetail = roleDetail = null;
          for (const key of Object.keys(boards)) delete boards[key];
          for (const pane of Object.values(panes)) { pane.loading = false; pane.error = ''; }
          sessionUnavailable = false; recoveryRequired = false;
          retry = null; cancelConfirmation?.();
          loading = false; load(); return;
        }
        if (!busy && !loading && !recoveryRequired) load();
      },
      destroy() { destroyed = true; revision++; cancelConfirmation?.(); actions.clear(); document.removeEventListener('omerta:fieldwork-navigate', navigateFieldwork); root.remove(); },
    };
  }

  window.OmertaFieldwork = Object.freeze({ mount });
})();
