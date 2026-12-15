/* Crew planning is explicit metadata. The issued operation controls remain authoritative. */
(() => {
  'use strict';
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const words = (v) => String(v || '').replace(/[_:-]+/g, ' ');
  const path = '/v1/ux/crew-workspace';
  window.createOmertaCoordination = ({ getState, read, navigate, notify, action }) => {
    let account = '', character = '', epoch = 0, crewId, observedAt = 0, observeAllowed = true, board = null, loadedAt = 0, loading = false, busy = false, scope = 'crew', activeScope = 'auto', pendingFrame = false, rafId = 0, destroyed = false, unavailable = '', stage = '', issuedTarget = null, fieldworkView = null;
    const drafts = new Map();
    const localTime = (v) => new Date(v).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    const key = () => String(getState().session?.accountId || getState().me?.accountId || getState().me?.id || '');
    const actor = () => String(getState().me?.id || '');
    const inFamily = () => Boolean(getState().me?.gang);
    const desiredScope = () => getState().currentTab === 'family' ? 'family' : 'auto';
    const onActiveTab = () => { const tab = getState().currentTab; return ['crew', 'fieldwork'].includes(tab) || (tab === 'family' && inFamily()); };
    const context = () => ({ account, character, epoch });
    const current = (requested) => !destroyed && requested.account === key() && requested.character === actor() && requested.epoch === epoch;
    const reset = () => { const next = key(), nextActor = actor(); if (next !== account || nextActor !== character) { account = next; character = nextActor; epoch++; crewId = undefined; observedAt = 0; observeAllowed = true; board = null; loading = busy = false; loadedAt = 0; scope = 'crew'; activeScope = 'auto'; unavailable = ''; stage = ''; issuedTarget = fieldworkView = null; drafts.clear(); document.getElementById('ux-coordination')?.remove(); } };
    const schedule = () => { if (!destroyed && onActiveTab() && !pendingFrame) { pendingFrame = true; rafId = requestAnimationFrame(() => { pendingFrame = false; rafId = 0; if (!destroyed) render(); }); } };
    const accept = (body, freshRead = false) => {
      const at = Date.parse(body?.serverTime) || 0;
      if (at < observedAt) return false;
      if (body?.available === false && body.reason === 'no_crew' && body.crew === null) {
        epoch++; crewId = null; observedAt = at; observeAllowed = false; board = null; loadedAt = Date.now(); loading = busy = false; scope = 'crew'; stage = ''; issuedTarget = fieldworkView = null; unavailable = body.message || 'Join a crew to use its planning room.'; schedule(); return true;
      }
      if (!body?.crew || !body.members?.some((member) => member.mine && member.characterId === character)) return false;
      if (observedAt && (!freshRead && at === observedAt || !observeAllowed && at <= observedAt)) return false;
      if (!freshRead && (!observeAllowed || crewId !== undefined && crewId !== body.crew.id)) return false;
      crewId = body.crew.id; observedAt = at; observeAllowed = true; board = body; loadedAt = Date.now(); unavailable = ''; return true;
    };
    const draftKey = (type, name, subject = scope) => `${account}:${crewId || 'none'}:${type === 'presence' ? 'crew' : subject}:${type}:${name}`;
    const rememberDraft = (event) => {
      const field = event.target, form = field.closest?.('#ux-coordination form[data-coord-form]');
      if (!form || !field.name || !field.matches('input,select,textarea')) return;
      drafts.set(draftKey(form.dataset.coordForm, field.name), field.value);
    };
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const listenerOpts = ac ? { signal: ac.signal } : undefined;
    document.addEventListener('input', rememberDraft, listenerOpts);
    document.addEventListener('change', rememberDraft, listenerOpts);
    const operation = () => board?.operations?.find((o) => o.id === scope);
    const subjectBody = () => scope === 'crew' ? {} : { operationId: scope };
    const row = (title, content) => `<div class="ux-coord-block"><h4>${esc(title)}</h4>${content}</div>`;
    const scopeSelect = () => `<label>Planning for<select data-coord-scope><option value="crew">The crew</option>${(board?.operations || []).map((o) => `<option value="${esc(o.id)}"${scope === o.id ? ' selected' : ''}>${esc(o.title)} · ${esc(o.status)}</option>`).join('')}</select></label>`;
    const form = (type, title, content, button) => `<details class="ux-coord-form"><summary>${esc(title)}</summary><form data-coord-form="${type}">${content}<button type="submit" class="act">${esc(button)}</button></form></details>`;
    const signals = (kind) => (board?.signals || []).filter((s) => s.kind === kind && s.subjectId === (kind === 'presence' ? 'crew' : scope));
    const own = (kind) => signals(kind).find((s) => s.mine);
    const field = (label, name, max, value = '', multiline = false, required = true) => `<label>${esc(label)}${multiline ? `<textarea name="${name}" maxlength="${max}"${required ? ' required' : ''}>${esc(value)}</textarea>` : `<input name="${name}" maxlength="${max}" value="${esc(value)}"${required ? ' required' : ''}>`}</label>`;
    const isFamilyScope = () => board?.scope === 'family' || board?.crew?.scope === 'family' || String(board?.crew?.id || '').startsWith('family:');
    const shareText = (note) => {
      const d = note.data, family = isFamilyScope(), tag = family ? 'Family' : 'Crew', group = family ? 'family' : 'crew';
      if (note.kind === 'help') return `[${tag} help] ${d.title}. Next: ${d.nextStep || 'Open the planning room'}`.slice(0, 240);
      if (['handoff', 'debrief'].includes(note.kind)) return `[${tag} ${note.kind}] ${d.title}: ${d.status}; ${d.contributionCount} recorded contributions; ${(d.awaitedSteps || []).length} shared steps pending.`.slice(0, 240);
      if (note.kind === 'clue') return `[Shared lead] ${d.title} · ${d.status}. Reference in the ${group} planning room.`.slice(0, 240);
      return `[${tag} planning] ${d.title} · Open the ${group} planning room to ${['poll', 'availability'].includes(note.kind) ? 'vote' : 'review the next step'}.`.slice(0, 240);
    };
    function operationFlow(op) {
      const notes = board.notes.filter((note) => note.operationId === op.id), plans = notes.filter((note) => note.kind === 'plan' && note.status === 'open');
      const filled = op.roles.filter((role) => role.filled).length, ready = signals('readiness'), mine = own('readiness');
      const closed = ['completed', 'canceled', 'abandoned'].includes(op.status), debriefs = notes.filter((note) => note.kind === 'debrief');
      const steps = op.summary.completedSteps || [], pending = op.summary.awaitedSteps || [];
      const stages = [
        { id: 'brief', label: 'Brief', done: plans.length > 0, fact: `${plans.length} open ${plans.length === 1 ? 'plan' : 'plans'}` },
        { id: 'roles', label: 'Roles', done: op.roles.length > 0 && filled === op.roles.length, fact: `${filled}/${op.roles.length} issued roles filled` },
        { id: 'ready', label: 'Your readiness', done: mine?.data.value === 'ready', fact: mine ? words(mine.data.value) : 'Not set' },
        { id: 'execute', label: 'Execute', done: op.status === 'completed', fact: closed ? words(op.status) : `${steps.length} shared steps recorded` },
        { id: 'debrief', label: 'Debrief', done: debriefs.length > 0, fact: debriefs.length ? 'Record filed' : closed ? 'Ready to review' : 'After the operation closes' },
      ];
      const next = closed ? 'debrief' : stages.find((entry) => !entry.done)?.id || 'execute';
      const selected = stages.some((entry) => entry.id === stage) ? stage : next;
      const content = {
        brief: `<h4 id="ux-coord-stage-title">Agree on the next move</h4><p>${plans.length ? plans.map((note) => `${esc(note.data.title)}${note.data.nextStep ? ` · ${esc(note.data.nextStep)}` : ''}`).join('<br>') : 'Write a shared objective and the next concrete action before the crew spends resources.'}</p><button type="button" class="act" data-coord-compose="plan">${plans.length ? 'Add a plan' : 'Write the operation plan'}</button>`,
        roles: `<h4 id="ux-coord-stage-title">Review the issued roles</h4><p>${filled} of ${op.roles.length} roles are filled. ${op.roles.filter((role) => !role.filled).map((role) => esc(role.title)).join(' · ') || 'Review your assigned role and its requirements in the operation board.'}</p><button type="button" class="act" data-coord-issued>Open this operation’s role controls</button><p class="d">Only the issued controls can assign a role. A plan or pledge cannot fill a position.</p>`,
        ready: `<h4 id="ux-coord-stage-title">Check your own preparation</h4><p>${ready.filter((signal) => signal.data.value === 'ready').length} current crewmates marked ready for this operation. Your status: ${esc(mine ? words(mine.data.value) : 'not set')}.</p><button type="button" class="act" data-coord-compose="readiness">Review your readiness</button><p class="d">Readiness is a voluntary planning signal. The operation board still checks roles, resources and permissions.</p>`,
        execute: `<h4 id="ux-coord-stage-title">${closed ? 'Review the recorded outcome' : 'Take your issued step'}</h4><p>${Number(op.summary.contributionCount)} recorded contributions · ${steps.length} completed shared steps.</p><p><b>${closed ? 'Shared steps left unfinished' : 'Next shared steps'}:</b> ${pending.length ? pending.slice(0, 3).map(esc).join(' · ') : 'No pending shared steps on the issued board.'}</p>${closed ? `<p>Recorded outcome: ${esc(words(op.status))}. Closing an operation does not imply success.</p>` : '<button type="button" class="act" data-coord-issued>Open this operation’s issued actions</button>'}`,
        debrief: `<h4 id="ux-coord-stage-title">${debriefs.length ? 'Keep the shared account' : 'Close with a factual debrief'}</h4>${debriefs.length ? '<p>The operation’s recorded outcome and contributions are filed below. Review what finished and what remains unfinished.</p><button type="button" class="act" data-coord-review-debrief>Read the debrief</button>' : closed ? '<p>The server can prepare an account of the actual outcome, contributions and unfinished shared steps.</p><button type="button" class="act" data-coord-review-debrief>Review debrief controls</button>' : '<p>A factual debrief becomes available after the issued operation is completed, canceled or abandoned. You can review the current shared steps while work continues.</p><button type="button" class="act" data-coord-stage="execute">Review current work</button>'}`,
      };
      return `<section class="ux-coord-flow" data-crew-playbook aria-label="Operation playbook"><div class="ux-coord-flow-heading"><div><span class="ux-kicker">Operation playbook</span><h4>${esc(op.title)}</h4></div><span class="chip">${esc(words(op.status))}</span></div><ol class="ux-coord-stages">${stages.map((entry) => `<li><button type="button" data-coord-stage="${entry.id}" data-complete="${entry.done}" aria-pressed="${selected === entry.id}"${next === entry.id ? ' aria-current="step"' : ''}><span>${entry.done ? '✓ ' : ''}${esc(entry.label)}</span><small>${esc(entry.fact)}</small></button></li>`).join('')}</ol><div class="ux-coord-stage" aria-labelledby="ux-coord-stage-title" tabindex="-1" data-coord-current-stage="${selected}">${content[selected]}</div><p class="d">Stage markers follow saved plans and server records. Reviewing a stage does not complete it.</p></section>`;
    }
    function operationPanel() {
      const op = operation();
      if (!op) return `<p class="d">Choose a shared operation above to follow its brief, roles, preparation, issued actions and debrief.</p><button type="button" class="act" data-coord-journal>Find issued Crew operations</button>`;
      const pending = op.summary.awaitedSteps || [];
      return operationFlow(op) + `<div class="ux-coord-roles">${op.roles.map((r) => `<div><strong>${esc(r.title)}</strong><span class="chip ${r.filled ? 'good' : ''}">${r.filled ? 'Filled' : 'Open position'}</span><small>${r.contributions} recorded contributions</small></div>`).join('')}</div><p><b>${['forming', 'active'].includes(op.status) ? 'Awaiting' : 'Shared steps left unfinished'}:</b> ${pending.length ? pending.slice(0, 3).map(esc).join(' · ') : 'No pending shared steps on the issued board.'}</p><p class="d">Planning signals do not assign roles or reserve resources. Use the issued controls in the Quest Journal.</p>`;
    }
    function memberSignals() {
      const ready = own('readiness'), pledge = own('pledge'), presence = own('presence');
      return row('Ready check', `<p>${signals('readiness').map((s) => `<span class="chip">${esc(s.name)} · ${esc(words(s.data.value))}</span>`).join(' ') || 'No one has marked readiness for this plan.'}</p>${form('readiness', 'Set your readiness', `<label>Your status<select name="value"><option value="ready"${ready?.data.value === 'ready' ? ' selected' : ''}>Ready</option><option value="waiting"${ready?.data.value === 'waiting' ? ' selected' : ''}>Waiting on a step</option><option value="not_ready"${ready?.data.value === 'not_ready' ? ' selected' : ''}>Not ready</option></select></label>${field('Optional note', 'note', 240, ready?.data.note || '', false, false)}`, 'Save my readiness')}`)
        + row('Contribution pledges', `<p class="d">Nonbinding intentions. Nothing is transferred, held, or reserved.</p><ul>${signals('pledge').map((s) => `<li>${esc(s.name)} intends ${Number(s.data.quantity).toLocaleString()} ${esc(s.data.what)}</li>`).join('') || '<li>No pledges for this plan yet.</li>'}</ul>${form('pledge', 'Set your pledge', `${field('What you intend to contribute', 'what', 80, pledge?.data.what || '')}<label>Quantity<input type="number" name="quantity" min="0" max="1000000" step="1" value="${Number(pledge?.data.quantity || 1)}" required></label>`, 'Save nonbinding pledge')}`)
        + row('Working presence', `<p class="d">Only explicit check-ins appear here. This is not online tracking.</p><ul>${signals('presence').map((s) => `<li><b>${esc(s.name)}</b> · ${esc(s.data.message)}<small>Check-in expires ${esc(localTime(s.expiresAt))}</small></li>`).join('') || '<li>No current check-ins.</li>'}</ul>${form('presence', 'Check in for a while', `${field('What you want the crew to know', 'message', 100, presence?.data.message || '')}<label>Expire after<select name="minutes"><option value="10">10 minutes</option><option value="30">30 minutes</option><option value="60">60 minutes</option></select></label>`, 'Publish my timed check-in')}${presence ? '<button type="button" class="act" data-coord-clear-presence>End my check-in</button>' : ''}`);
    }
    function composers() {
      const op = operation(), leads = (op?.nodes || []).filter((n) => ['evidence', 'operation_step'].includes(n.type) && n.status === 'completed');
      return form('plan', 'Start a plan', `${field('Plan title', 'title', 100)}${field('The next action to coordinate', 'nextStep', 240, '', true, false)}`, 'Post plan')
        + form('help', 'Draft an actionable help request', `${field('What you need help with', 'title', 100)}${field('Context you choose to share', 'details', 600, '', true)}${field('A concrete next step', 'nextStep', 240, '', true)}`, 'Post help request')
        + form('poll', 'Ask the crew to choose', `${field('Planning question', 'title', 100)}${field('Choices · one per line, 2–6 choices', 'options', 480, '', true)}<label>Voting closes in<select name="minutes"><option value="30">30 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option><option value="1440">24 hours</option></select></label>`, 'Open planning poll')
        + form('availability', 'Find a time together', `${field('Availability question', 'title', 100, 'When can we meet?')}<p class="d">Enter 2–6 times in your local time. Members see each option in their own timezone.</p>${[0, 1, 2].map((i) => `<label>Time option ${i + 1}${i === 2 ? ' (optional)' : ''}<input type="datetime-local" name="slot${i}"${i < 2 ? ' required' : ''}></label>`).join('')}<small>Your timezone: ${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}</small>`, 'Open availability poll')
        + (op ? row('Shared leads and handoffs', `<p class="d">Only completed shared leads can be referenced here. Role-private evidence stays with its assigned role.</p>${leads.length ? form('clue', 'Share an authorized lead reference', `<label>Completed shared lead<select name="nodeId">${leads.map((n) => `<option value="${esc(n.id)}">${esc(n.title)}</option>`).join('')}</select></label>`, 'Post shared lead reference') : '<p>No completed shared leads are available on this operation yet.</p>'}${form('handoff', 'Prepare a handoff summary', `<label>Current crewmate<select name="targetCharacterId">${(board.members || []).filter((m) => m.characterId && !m.mine).map((m) => `<option value="${esc(m.characterId)}">${esc(m.name)}</option>`).join('')}</select></label>${field('Optional note · share only what the crew should know', 'note', 240, '', true, false)}<p class="d">The server includes the shared status, open positions, and pending shared steps. Role permissions stay unchanged.</p>`, 'Post handoff summary')}${['completed', 'canceled', 'abandoned'].includes(op.status) ? '<button type="button" class="act" data-coord-debrief>Create factual operation debrief</button>' : ''}`) : '');
    }
    function noteMarkup(note) {
      const d = note.data, closed = note.status !== 'open' || (d.closesAt && Date.parse(d.closesAt) <= Date.now()), options = d.options || d.slots;
      const vote = options ? `<div class="ux-coord-votes">${options.map((o, index) => `<button type="button" class="act" data-coord-vote="${esc(note.id)}" data-option="${index}" aria-pressed="${note.myVote === index}"${closed ? ' disabled' : ''}><span>${esc(d.slots ? localTime(o) : o)}</span><b>${Number(note.votes?.[index] || 0)} votes${note.myVote === index ? ' · your choice' : ''}</b></button>`).join('')}</div><small>${d.slots ? `Shown in ${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)} · creator timezone ${esc(d.timezone)}. ` : ''}${closed ? 'Voting closed' : `Closes ${esc(localTime(d.closesAt))}`}. One current vote per crewmate; you can change yours.</small>` : '';
      const summary = ['handoff', 'debrief'].includes(note.kind) ? `<dl><div><dt>Shared status</dt><dd>${esc(d.status)}</dd></div><div><dt>Recorded contributions</dt><dd>${Number(d.contributionCount)}</dd></div><div><dt>Completed steps</dt><dd>${(d.completedSteps || []).map(esc).join(' · ') || 'None recorded'}</dd></div><div><dt>${['forming', 'active'].includes(d.status) ? 'Next shared steps' : 'Uncompleted shared steps'}</dt><dd>${(d.awaitedSteps || []).map(esc).join(' · ') || 'None pending'}</dd></div></dl>` : '';
      const preview = shareText(note), family = isFamilyScope(), roomName = family ? 'Family Room' : 'Crew Room', groupNoun = family ? 'family' : 'crew';
      return `<article class="ux-coord-note" data-coord-note-kind="${esc(note.kind)}"><div class="ux-coord-note-head"><span class="ux-kicker">${esc(words(note.kind))}</span><span class="chip">${esc(note.status)}</span></div><h4>${esc(d.title)}</h4><small>${esc(note.author)} · ${esc(localTime(note.createdAt))}</small>${d.details ? `<p>${esc(d.details)}</p>` : ''}${d.nextStep ? `<p><b>Next:</b> ${esc(d.nextStep)}</p>` : ''}${d.note ? `<p>${esc(d.note)}</p>` : ''}${summary}${vote}<details class="ux-coord-share"><summary>Preview a ${roomName} message</summary><p>${esc(preview)}</p><button type="button" class="act" data-coord-share="${esc(preview)}">Send this message to the ${groupNoun}</button></details>${note.canModerate ? `<div class="row">${note.status === 'open' ? `<button type="button" class="act" data-coord-close="${esc(note.id)}">Close entry</button>` : ''}<button type="button" class="act" data-coord-remove="${esc(note.id)}">Remove entry</button></div>` : ''}</article>`;
    }
    function paint() {
      const tab = getState().currentTab;
      if (destroyed || !account) return;
      if (tab === 'family' && !inFamily()) { document.getElementById('ux-coordination')?.remove(); return; }
      if (!['crew', 'fieldwork', 'family'].includes(tab)) return;
      const host = document.getElementById(`tab-${tab}`); if (!host) return;
      // refresh() also calls optional renderers while the Crew/Family renderer is still loading.
      // Wait for settled layout before mounting so controls keep their original order.
      if (tab === 'crew' && !host.querySelector('#crew-room,#crew-form')) return;
      if (tab === 'family' && !host.querySelector('[data-sect="fam-members"],[data-do="POST /v1/gangs/leave"]')) return;
      let root = document.getElementById('ux-coordination');
      if (!root || !host.contains(root)) { root?.remove(); root = document.createElement('section'); root.id = 'ux-coordination'; root.className = 'card ux-coordination'; host.append(root); }
      const focused = root.contains(document.activeElement) && document.activeElement.closest('form[data-coord-form]') ? {
        type: document.activeElement.closest('form[data-coord-form]').dataset.coordForm, name: document.activeElement.name,
        start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd,
      } : null;
      const roomTitle = activeScope === 'family' || isFamilyScope() ? 'Family planning room' : 'Crew planning room';
      if (!board) { root._markup = ""; root.innerHTML = `<h3>${roomTitle}</h3><p>${esc(unavailable || 'Opening the shared planning room…')}</p>${unavailable && crewId === null ? '<button class="act" type="button" data-coord-join>Find a crew</button> ' : ''}${unavailable ? '<button class="act" type="button" data-coord-retry>Refresh planning room</button>' : ''}`; root.querySelector('[data-coord-join]')?.addEventListener('click', () => navigate('crew')); root.querySelector('[data-coord-retry]')?.addEventListener('click', () => { loadedAt = 0; render(); }); return; }
      if (scope !== 'crew' && !board.operations.some((o) => o.id === scope)) { scope = 'crew'; stage = ''; issuedTarget = null; }
      const entries = board.notes.filter((n) => scope === 'crew' ? !n.operationId : n.operationId === scope);
      const markup = `<header><span class="ux-kicker">${esc(board.crew.name)} · deliberately shared</span><h3>${roomTitle}</h3><p>Plans, check-ins, and intentions. The game's issued controls decide all permissions and outcomes.</p></header>${scopeSelect()}${row('Roleboard and the next step', operationPanel())}<div class="ux-coord-grid">${memberSignals()}</div><div class="ux-coord-composers">${composers()}</div><div class="ux-coord-notes">${entries.map(noteMarkup).join('') || '<p>No entries for this plan yet. Start with a plan or an actionable help request.</p>'}</div><button type="button" class="act" data-coord-retry>Refresh planning room</button>`;
      const open = [...root.querySelectorAll('details[open]')].map((d) => d.querySelector('summary')?.textContent);
      if (root._markup !== markup) {
        root.innerHTML = markup; root._markup = markup;
        root.querySelectorAll('details').forEach((d) => { if (open.includes(d.querySelector('summary')?.textContent)) d.open = true; });
        root.querySelectorAll('form[data-coord-form]').forEach((form) => form.querySelectorAll('input[name],select[name],textarea[name]').forEach((field) => {
          const value = drafts.get(draftKey(form.dataset.coordForm, field.name));
          if (value !== undefined && (field.tagName !== 'SELECT' || [...field.options].some((o) => o.value === value))) field.value = value;
        }));
        if (focused) {
          const form = [...root.querySelectorAll('form[data-coord-form]')].find((f) => f.dataset.coordForm === focused.type);
          const field = [...(form?.querySelectorAll('input,select,textarea') || [])].find((f) => f.name === focused.name);
          field?.focus({ preventScroll: true });
          if (field && focused.start != null) try { field.setSelectionRange(focused.start, focused.end); } catch { /* Number and select controls do not have text selections. */ }
        }
      }
      bind(root);
    }
    async function submit(body, button, submittedDrafts = []) {
      if (busy) return; busy = true; if (button) button.disabled = true;
      const requested = context();
      const payload = activeScope === 'family' ? { ...body, scope: 'family' } : body;
      try {
        const reply = await action('POST', path, payload, { label: activeScope === 'family' ? 'Update family planning' : 'Update crew planning' });
        if (reply?.code >= 200 && reply.code < 300 && current(requested) && accept(reply.body, true)) {
          for (const [fieldKey, value] of submittedDrafts) if (drafts.get(fieldKey) === value) drafts.delete(fieldKey);
          stage = ''; notify('The shared planning room is updated.');
        }
      } catch { if (current(requested)) notify('The planning update could not be confirmed. Refresh the room before trying again.', true); }
      finally { if (current(requested)) { busy = false; if (button?.isConnected) button.disabled = false; paint(); } }
    }
    function openIssued() {
      issuedTarget = { ...context(), operationId: operation()?.id || '', opened: false };
      navigate('fieldwork');
      if (fieldworkView?.root?.isConnected) followIssued(fieldworkView);
    }
    function followIssued(detail) {
      if (!issuedTarget || !current(issuedTarget) || getState().currentTab !== 'fieldwork'
        || detail.characterId !== character || detail.loading || detail.busy || !detail.boards?.operations) return;
      if (!issuedTarget.opened) {
        issuedTarget.opened = true;
        document.dispatchEvent(new CustomEvent('omerta:fieldwork-navigate', { detail: { view: 'operations', ...(issuedTarget.operationId ? { operationId: issuedTarget.operationId } : {}) } }));
        return;
      }
      if (detail.view !== 'operations') return;
      const id = issuedTarget.operationId; issuedTarget = null;
      if (id && detail.operationDetail?.operationId !== id) { notify('That operation is no longer on your issued board. Review the current Crew operations.', true); return; }
      const target = detail.root.querySelector(id ? '.fieldwork-case' : '[data-fieldwork-view="operations"]');
      if (target) { if (!target.matches('button')) target.tabIndex = -1; target.scrollIntoView({ block: 'start', behavior: 'instant' }); target.focus({ preventScroll: true }); }
    }
    document.addEventListener('omerta:fieldwork-rendered', (event) => {
      reset();
      if (!account || event.detail?.characterId !== character) return;
      fieldworkView = event.detail; followIssued(fieldworkView); schedule();
    }, listenerOpts);
    function focusPlanning(root, selector) {
      const target = root.querySelector(selector); if (!target) return;
      const disclosure = target.closest('details'); if (disclosure) disclosure.open = true;
      if (!target.matches('button,input,select,textarea,a[href]')) target.tabIndex = -1;
      target.scrollIntoView({ block: 'center', behavior: 'instant' }); target.focus({ preventScroll: true });
    }
    function bind(root) {
      root.querySelector('[data-coord-scope]').onchange = (e) => { scope = e.target.value; stage = ''; issuedTarget = null; root._markup = ''; paint(); };
      root.querySelectorAll('[data-coord-journal],[data-coord-issued]').forEach((b) => { b.onclick = openIssued; });
      root.querySelectorAll('[data-coord-stage]').forEach((b) => { b.onclick = () => {
        stage = b.dataset.coordStage; paint(); root.querySelector('.ux-coord-stage')?.focus({ preventScroll: true });
      }; });
      root.querySelectorAll('[data-coord-compose]').forEach((b) => { b.onclick = () => {
        focusPlanning(root, `form[data-coord-form="${b.dataset.coordCompose}"] input,form[data-coord-form="${b.dataset.coordCompose}"] select`);
      }; });
      const reviewDebrief = root.querySelector('[data-coord-review-debrief]');
      if (reviewDebrief) reviewDebrief.onclick = () => {
        const filed = '.ux-coord-note[data-coord-note-kind="debrief"] h4';
        focusPlanning(root, root.querySelector(filed) ? filed : '[data-coord-debrief]');
      };
      root.querySelectorAll('[data-coord-retry]').forEach((b) => { b.onclick = () => { loadedAt = 0; render(); }; });
      root.querySelectorAll('[data-coord-form]').forEach((f) => { f.onsubmit = (event) => {
        event.preventDefault(); const values = Object.fromEntries(new FormData(f)), type = f.dataset.coordForm;
        let body = { type, ...values, ...subjectBody() };
        if (['pledge', 'presence', 'poll'].includes(type)) { const k = type === 'pledge' ? 'quantity' : 'minutes'; body[k] = Number(body[k]); }
        if (type === 'presence') delete body.operationId;
        if (type === 'poll') body.options = values.options.split('\n').map((v) => v.trim()).filter(Boolean);
        if (type === 'availability') {
          const rawSlots = [values.slot0, values.slot1, values.slot2].filter(Boolean);
          const isoSlots = [];
          for (const rawSlot of rawSlots) {
            const ms = Date.parse(rawSlot);
            if (!Number.isFinite(ms)) { notify('Enter a valid date and time for each availability slot.', true); return; }
            isoSlots.push(new Date(ms).toISOString());
          }
          body = { type, title: values.title, slots: isoSlots, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...subjectBody() };
        }
        const submittedDrafts = [...f.querySelectorAll('input[name],select[name],textarea[name]')].map((field) => [draftKey(type, field.name), field.value]);
        submit(body, f.querySelector('button[type=submit]'), submittedDrafts);
      }; });
      const clearPresence = root.querySelector('[data-coord-clear-presence]'), debrief = root.querySelector('[data-coord-debrief]');
      if (clearPresence) clearPresence.onclick = (e) => submit({ type: 'presence', message: '', minutes: 0 }, e.currentTarget);
      if (debrief) debrief.onclick = (e) => submit({ type: 'debrief', operationId: scope }, e.currentTarget);
      root.querySelectorAll('[data-coord-vote]').forEach((b) => { b.onclick = () => submit({ type: 'vote', noteId: b.dataset.coordVote, option: Number(b.dataset.option) }, b); });
      for (const type of ['close', 'remove']) root.querySelectorAll(`[data-coord-${type}]`).forEach((b) => { b.onclick = () => submit({ type, noteId: b.dataset[type === 'close' ? 'coordClose' : 'coordRemove'] }, b); });
      root.querySelectorAll('[data-coord-share]').forEach((b) => { b.onclick = async () => {
        if (busy) return; busy = true; b.disabled = true;
        const requested = context(), family = isFamilyScope(), chatPath = family ? '/v1/gangs/chat' : '/v1/crew/chat', roomName = family ? 'Family Room' : 'Crew Room';
        try {
          const r = await action('POST', chatPath, { text: b.dataset.coordShare }, { label: family ? 'Send family planning message' : 'Send crew planning message' });
          if (!current(requested)) return;
          if (r?.code >= 200 && r.code < 300) { if (b.isConnected) b.textContent = `Sent to the ${roomName}`; notify(`Your previewed message is in the ${roomName}.`); }
          else if (b.isConnected) b.disabled = false;
        } catch {
          if (current(requested)) {
            notify(family ? 'Could not send the family planning message.' : 'Could not send the crew planning message.', true);
            if (b.isConnected) b.disabled = false;
          }
        } finally { if (current(requested)) busy = false; }
      }; });
    }
    async function render() {
      if (destroyed) return;
      reset(); if (getState().currentTab !== 'fieldwork') issuedTarget = null;
      if (!account || !character) return;
      if (getState().currentTab === 'family' && !inFamily()) { document.getElementById('ux-coordination')?.remove(); return; }
      if (!onActiveTab()) return;
      const nextScope = desiredScope();
      if (nextScope !== activeScope) {
        activeScope = nextScope; epoch++; crewId = undefined; observedAt = 0; observeAllowed = true;
        board = null; loadedAt = 0; loading = false; unavailable = ''; scope = 'crew'; stage = ''; issuedTarget = null;
      }
      if (!loading && ((!board && !loadedAt) || Date.now() - loadedAt > 30000)) {
        loading = true; const requested = context(), tab = getState().currentTab;
        const readUrl = activeScope === 'family' ? `${path}?scope=family` : path;
        try { const reply = await read(readUrl); if (!current(requested)) return; loadedAt = Date.now(); if (reply?.code >= 200 && reply.code < 300) accept(reply.body, true); else unavailable = reply?.body?.message || 'Join a crew or family to use the shared planning room.'; }
        catch { if (current(requested)) { unavailable = 'The planning room could not load. Try refreshing it.'; loadedAt = Date.now(); } }
        finally { if (current(requested)) loading = false; }
        if (!current(requested) || tab !== getState().currentTab) return;
      }
      paint();
    }
    function observe(url, body) {
      if (destroyed) return;
      reset();
      if (!account || !character) return;
      const base = String(url || '').split('?')[0];
      if (base === path) accept(body);
      if (base === '/v1/crew') {
        const nextCrewId = body?.crew?.id || null;
        if (!(nextCrewId === null && (crewId === undefined || String(crewId).startsWith('family:'))) && crewId !== nextCrewId) {
          epoch++; crewId = nextCrewId; observeAllowed = false; board = null; loading = busy = false; loadedAt = 0; unavailable = ''; stage = ''; issuedTarget = fieldworkView = null;
        }
      }
      if (base.startsWith('/v1/gangs/') && getState().currentTab === 'family') {
        loadedAt = 0;
      }
      if (base === path || base === '/v1/crew' || base.startsWith('/v1/gangs') || base.startsWith('/v1/worldgraph/')) schedule();
    }
    return { render, observe, recordOperation(receipt, _before, _after, result) { if (!destroyed && result?.code >= 200 && result.code < 300 && String(receipt?.path).startsWith('/v1/worldgraph/')) { loadedAt = 0; render(); } }, destroy() { destroyed = true; epoch++; if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } pendingFrame = false; ac?.abort(); document.getElementById('ux-coordination')?.remove(); } };
  };
})();
