// Every street job passes through this interactive lock. Only the server grades
// the submitted moves; the browser's progress and alarm display are feedback.
(() => {
  'use strict';
  const symbols = ['I', 'II', 'III', 'IV'];
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const quietMotion = () => {
    try {
      return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
        || document.body?.dataset?.celebration === 'quiet';
    } catch { return false; }
  };
  const pulse = (element, className, ms = 220) => {
    if (!element || quietMotion()) return;
    element.classList.remove(className);
    void element.offsetWidth;
    element.classList.add(className);
    setTimeout(() => { element.classList.remove(className); }, ms);
  };
  const sound = (name, detail) => {
    try { window.OmertaAudio?.play?.(name, detail); } catch { /* silent fallback */ }
  };
  let active = false;

  window.playOmertaCrimeMinigame = async ({ path, approach = 'standard', request, label = 'Street job', returnFocus, isCurrent = () => true }) => {
    if (active || typeof request !== 'function') return null;
    active = true;
    const previousFocus = returnFocus || document.activeElement;
    const dialog = node('dialog', null, 'crime-minigame');
    dialog.setAttribute('aria-labelledby', 'crime-lock-title');
    dialog.setAttribute('aria-describedby', 'crime-lock-rules');
    const frame = node('div', null, 'crime-lock-frame');
    const eyebrow = node('p', 'REQUIRED · HIGH-TIER SCORE', 'crime-lock-eyebrow');
    const heading = node('h2', 'Crack the lock'); heading.id = 'crime-lock-title';
    const job = node('p', label, 'crime-lock-job');
    const rules = node('p', 'Memorize each signal, then repeat it on the pins. Each mistake cuts your crime odds by 15%. Three alarms fail the job.', 'crime-lock-rules');
    rules.id = 'crime-lock-rules';
    const status = node('p', 'Casing the lock…', 'crime-lock-status');
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); status.setAttribute('aria-atomic', 'true');
    const board = node('div', null, 'crime-lock-board'); board.setAttribute('aria-busy', 'true');
    const terms = node('p', 'A clean lock keeps your full crime odds. Nerve and the street cooldown apply when the minigame ends.', 'crime-lock-terms');
    const actions = node('div', null, 'crime-lock-actions');
    actions.style.cssText = 'display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap';
    const quickBypass = node('button', 'Quick crack (85%)', 'act crime-lock-bypass');
    quickBypass.type = 'button'; quickBypass.hidden = true; quickBypass.dataset.crimeBypass = '';
    const autoCrackBtn = node('button', 'Precision Auto-Crack (100%)', 'act prime crime-lock-autocrack');
    autoCrackBtn.type = 'button'; autoCrackBtn.hidden = true; autoCrackBtn.dataset.crimeAutocrack = '';
    const cancel = node('button', 'Back out', 'act crime-lock-cancel'); cancel.type = 'button';
    actions.append(cancel, autoCrackBtn, quickBypass);
    frame.append(eyebrow, heading, job, rules, board, status, terms, actions);
    dialog.append(frame); document.body.append(dialog);
    let finish;
    const result = new Promise(resolve => { finish = resolve; });
    let settled = false;
    const close = value => {
      if (settled) return;
      settled = true;
      finish(value);
    };
    cancel.onclick = () => close(null);
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(null); });
    try {
      dialog.showModal();
      const response = await Promise.race([
        request('GET', `${path}/challenge?approach=${encodeURIComponent(approach)}`),
        result.then(() => null),
      ]);
      if (settled || !isCurrent()) return null;
      const game = response?.body?.minigame;
      if (response?.code !== 200 || game?.kind !== 'signal-lock' || !game.rounds?.length) {
        status.textContent = response?.body?.message || 'The lock could not be loaded. Back out and try again.';
        board.setAttribute('aria-busy', 'false');
        cancel.focus();
        return await result;
      }
      board.setAttribute('aria-busy', 'false');
      const forgiveMistakes = Math.max(0, Math.floor(Number(game.forgiveMistakes || 0)));
      const maxMistakes = Math.max(1, Math.floor(Number(game.maxMistakes || 3)));
      rules.textContent = forgiveMistakes > 0
        ? `Memorize each signal, then repeat it on the pins. A clean zero-mistake lock earns +10% cash & respect. Your buffer forgives the first ${forgiveMistakes === 1 ? 'mistake' : `${forgiveMistakes} mistakes`}; each alarm beyond that cuts crime odds by 15%. ${maxMistakes} alarms fail the job.`
        : `Memorize each signal, then repeat it on the pins. A clean zero-mistake lock earns +10% cash & respect. Each mistake cuts crime odds by 15%. ${maxMistakes} alarms fail the job.`;
      quickBypass.hidden = false;
      const expiresMs = new Date(game.expiresAt).getTime();
      const totalTimerMs = Math.max(1000, expiresMs - Date.now());
      const timerWrap = node('div', null, 'crime-lock-timer');
      const timerLabel = node('span', '', 'crime-lock-timer-label');
      const timerTrack = node('div', null, 'crime-lock-timer-track');
      const timerFill = node('i', null, 'crime-lock-timer-fill');
      timerTrack.append(timerFill);
      timerWrap.append(timerLabel, timerTrack);
      const updateTimer = () => {
        const leftMs = Math.max(0, expiresMs - Date.now());
        const secs = Math.ceil(leftMs / 1000);
        const m = Math.floor(secs / 60), s = String(secs % 60).padStart(2, '0');
        timerLabel.textContent = leftMs > 0 ? `Lock expires in ${m}:${s}` : 'Lock expired — back out and retry';
        const pct = Math.max(0, Math.min(100, Math.round((leftMs / totalTimerMs) * 100)));
        timerFill.style.width = `${pct}%`;
        timerWrap.classList.toggle('is-urgent', secs <= 45);
      };
      updateTimer();
      const timerHandle = setInterval(() => {
        if (settled) { clearInterval(timerHandle); return; }
        updateTimer();
      }, 1000);
      const origClose = close;
      const closeWithTimer = (val) => { clearInterval(timerHandle); origClose(val); };
      cancel.onclick = () => closeWithTimer(null);
      const ac = response?.body?.autoCrack;
      if (ac && typeof ac === 'object') {
        const rem = Math.max(0, Number(ac.remaining ?? 0));
        const lim = Math.max(1, Number(ac.limit ?? 3));
        const durCost = Math.max(1, Number(ac.durabilityCost ?? 20));
        if (ac.eligible) {
          autoCrackBtn.hidden = false;
          autoCrackBtn.disabled = false;
          autoCrackBtn.textContent = `Auto-Crack (100% · ${rem}/${lim})`;
          autoCrackBtn.title = `Uses ${durCost} durability on equipped Precision Lock Tool (${Number(ac.toolDurability ?? 0)} left). Preserves full 100% base crime odds; manual clean solve still earns +10% bonus.`;
          autoCrackBtn.onclick = () => {
            if (settled || !isCurrent()) return;
            sound('lock_open');
            closeWithTimer({ autoCrack: true });
          };
        } else if (ac.reason === 'limit' || ac.reason === 'durability') {
          autoCrackBtn.hidden = false;
          autoCrackBtn.disabled = true;
          autoCrackBtn.textContent = ac.reason === 'limit'
            ? `Auto-Crack (0/${lim} today)`
            : `Auto-Crack (need ${durCost} tool dur)`;
          autoCrackBtn.title = ac.reason === 'limit'
            ? 'All daily Precision Auto-Crack charges used; resets at 00:00 UTC.'
            : `Repair your Precision Lock Tool (${Number(ac.toolDurability ?? 0)}/${durCost} durability).`;
        }
      }
      quickBypass.onclick = () => {
        if (settled || !isCurrent()) return;
        if (Date.now() >= expiresMs) {
          status.textContent = 'The lock changed. Back out and start a fresh attempt.';
          cancel.focus(); return;
        }
        sound('ok');
        closeWithTimer({ token: game.token, bypass: true });
      };
      const moves = [];
      let round = 0, progress = 0, mistakes = 0, entering = false;
      const stages = node('ol', null, 'crime-lock-stages');
      const alarm = node('div', null, 'crime-lock-alarm');
      const sequence = node('div', null, 'crime-lock-sequence'); sequence.dataset.crimeSequence = '';
      const begin = node('button', 'Enter sequence', 'act prime crime-lock-begin');
      begin.type = 'button'; begin.dataset.crimeBegin = '';
      const pad = node('div', null, 'crime-lock-pads'); pad.setAttribute('role', 'group'); pad.setAttribute('aria-label', 'Lock pins');
      const buttons = symbols.map((symbol, index) => {
        const button = node('button', null, 'crime-lock-pad');
        button.type = 'button'; button.dataset.crimePad = String(index);
        button.setAttribute('aria-label', `Pin ${symbol} (${index + 1})`);
        button.append(node('span', symbol), node('small', `PIN ${index + 1}`));
        button.onclick = () => press(index);
        pad.append(button);
        return button;
      });
      board.append(timerWrap, stages, alarm, sequence, begin, pad);
      const render = () => {
        stages.replaceChildren(...game.rounds.map((_, index) => {
          const stage = node('li', `${index < round ? '✓' : index + 1} · ${['Outer lock', 'Inner lock', 'The release'][index] || 'Lock'}`);
          if (index === round) stage.setAttribute('aria-current', 'step');
          if (index < round) stage.className = 'complete';
          return stage;
        }));
        alarm.replaceChildren(node('span', 'ALARM'));
        for (let index = 0; index < maxMistakes; index++) alarm.append(node('i', null, index < mistakes ? 'tripped' : ''));
        const effMistakes = Math.max(0, mistakes - forgiveMistakes);
        const oddsPct = Math.max(0, 100 - effMistakes * 15);
        const finalTry = mistakes === maxMistakes - 1;
        alarm.classList.toggle('is-final-attempt', finalTry);
        alarm.append(node('span', `${mistakes}/${maxMistakes} · ${oddsPct}% of crime odds${finalTry ? ' · FINAL ATTEMPT' : ''}`));
        alarm.setAttribute('aria-label', `${mistakes} of ${maxMistakes} alarms`);
        sequence.replaceChildren(...game.rounds[round].map((value, index) => {
          const chip = node('span', entering ? index < progress ? '✓' : '·' : symbols[value], entering && index < progress ? 'matched' : '');
          if (!entering) chip.dataset.crimeValue = String(value);
          return chip;
        }));
        sequence.setAttribute('aria-label', entering ? `${progress} of ${game.rounds[round].length} pins entered` : `Memorize: ${game.rounds[round].map(value => symbols[value]).join(', ')}`);
        begin.hidden = entering;
        buttons.forEach(button => { button.disabled = !entering; });
      };
      function press(value) {
        if (!entering || settled) return;
        if (!isCurrent()) { close(null); return; }
        if (Date.now() >= new Date(game.expiresAt).getTime()) {
          entering = false; render(); begin.hidden = true;
          status.textContent = 'The lock changed. Back out and start a fresh attempt.';
          cancel.focus(); return;
        }
        moves.push(value);
        if (value === game.rounds[round][progress]) {
          progress++;
          pulse(buttons[value], 'is-hit', 180);
          status.textContent = `Pin set. ${progress} of ${game.rounds[round].length}.`;
          if (progress === game.rounds[round].length) {
            round++; progress = 0; entering = false;
            if (round === game.rounds.length) {
              sound('lock_open');
              closeWithTimer({ token: game.token, moves });
              return;
            }
            sound('lock_stage', round);
            pulse(board, 'is-stage-clear', 280);
            status.textContent = `Lock ${round} cleared. Memorize the next signal.`;
          } else {
            sound('lock_pin', progress - 1);
          }
        } else {
          mistakes++; progress = 0;
          sound('bad');
          pulse(buttons[value], 'is-miss', 240);
          pulse(board, 'is-alarm', 240);
          if (mistakes >= maxMistakes) { closeWithTimer({ token: game.token, moves }); return; }
          status.textContent = `Wrong pin. Alarm ${mistakes} of ${maxMistakes}. Repeat this signal from the start.`;
        }
        render();
        if (!entering) begin.focus();
      }
      begin.onclick = () => {
        entering = true; render();
        sound('click');
        pulse(sequence, 'is-armed', 220);
        status.textContent = `Repeat the ${game.rounds[round].length}-pin signal. Use the buttons or keys 1 to 4.`;
        buttons[0].focus();
      };
      dialog.addEventListener('keydown', event => {
        if (entering && /^[1-4]$/.test(event.key) && !event.ctrlKey && !event.altKey && !event.metaKey && !event.repeat) {
          event.preventDefault(); press(Number(event.key) - 1);
        }
      });
      render(); status.textContent = 'Study the signal. Select “Enter sequence” when you are ready.'; begin.focus();
      return await result;
    } catch {
      if (!dialog.open) {
        close(null);
        return null;
      }
      if (!settled) {
        board.setAttribute('aria-busy', 'false');
        status.textContent = 'The lock could not be loaded. Back out and try again.';
        cancel.focus();
        return await result;
      }
      return null;
    } finally {
      if (dialog.open) dialog.close();
      dialog.remove(); active = false;
      if (previousFocus?.isConnected) previousFocus.focus();
      else {
        const replacement = [...document.querySelectorAll('[data-do]')].find(button => {
          if (button.dataset.do !== `POST ${path}`) return false;
          try { return (JSON.parse(button.dataset.body || '{}').approach || 'standard') === approach; }
          catch { return false; }
        });
        replacement?.focus();
      }
    }
  };
})();
