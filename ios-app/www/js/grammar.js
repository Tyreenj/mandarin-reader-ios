// Practising one grammar point: rounds of the built-in exercises (marked here, so they work
// offline), plus extra ones written by the AI when the server has one.
(() => {
  const $ = (id) => document.getElementById(id);
  const grammarId = Number(new URLSearchParams(location.search).get('id'));
  const ROUND = 10;
  const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const speakable = (s) => s.replace(/[（(][^）)]*[）)]/g, '').replace(/[A-Za-z].*$/, '').trim();

  // How each exercise went last time (on this device), so a round starts with what needs work.
  const history = (() => { try { return JSON.parse(localStorage.getItem('mr_grammar') || '{}'); } catch (e) { return {}; } })();
  const remember = (id, right) => {
    history[id] = right ? Math.min(9, (history[id] || 0) + 1) : 0;
    try { localStorage.setItem('mr_grammar', JSON.stringify(history)); } catch (e) {}
  };
  // Missed ones first, then new ones, then those known for the shortest time.
  const pickRound = (all, count) => shuffle(all)
    .sort((a, b) => rank(a) - rank(b)).slice(0, count);
  const rank = (ex) => (history[ex.id] === undefined ? 1 : history[ex.id] === 0 ? 0 : 1 + history[ex.id]);

  let exercises = [], questions = [], index = 0, right = 0, missed = [], isRetry = false, onEnter = null, choose = null;

  async function load() {
    let point;
    try {
      const res = await fetch(`/api/grammar/${grammarId}`);
      if (!res.ok) throw new Error(await UI.detail(res, 'This grammar point could not be loaded.'));
      point = await res.json();
    } catch (e) {
      $('grammarDetail').innerHTML = `<p class="empty">${esc(['Failed to fetch', 'Load failed'].includes(e.message)
        ? 'Can’t reach your server, and this grammar point hasn’t been saved on this device yet.' : e.message)}</p>`;
      return;
    }
    $('grammarDetail').innerHTML = `
      <span class="level-badge">${esc(point.level)}</span>
      <h1>${esc(point.title_zh)}</h1>
      <p class="title-en">${esc(point.title_en)}</p>
      <p>${esc(point.explanation)}</p>
      <h3>Examples</h3>
      <ul>${point.example_sentences.map((s) => `<li>${esc(s)} ${sayButton(speakable(s))}</li>`).join('')}</ul>`;
    exercises = point.exercises || [];
    $('aiArea').classList.remove('hidden');
    intro();
  }

  function intro() {
    onEnter = choose = null;
    if (!exercises.length) {
      // An older server doesn't send exercises; points added by hand may have none.
      $('practice').innerHTML = '<p class="section-desc">No built-in exercises for this point. If you expected some, update your server.</p>';
      return;
    }
    const known = exercises.filter((e) => history[e.id] > 0).length;
    const count = Math.min(ROUND, exercises.length);
    $('practice').innerHTML = `
      <div class="gx-intro">
        <div><h2>Practice</h2><p class="section-desc">${exercises.length} exercises · ${known} answered correctly last time</p></div>
        <div class="btn-row">
          <button type="button" class="btn btn-primary" id="startBtn">Practise ${count}</button>
          ${exercises.length > count ? `<button type="button" class="btn" id="allBtn">All ${exercises.length}</button>` : ''}
        </div>
      </div>`;
    $('startBtn').onclick = () => start(pickRound(exercises, count));
    if ($('allBtn')) $('allBtn').onclick = () => start(pickRound(exercises, exercises.length));
  }

  function start(round, retry) {
    questions = shuffle(round); index = 0; right = 0; missed = []; isRetry = !!retry;
    show();
    $('practice').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  function show() {
    onEnter = choose = null;
    if (index >= questions.length) { summary(); return; }
    const q = questions[index];
    $('practice').innerHTML = `
      <div class="drill-status"><span>Question ${index + 1} of ${questions.length}</span><span id="score">${right} correct</span>
        <button type="button" class="btn" id="endBtn">End</button></div>
      <div class="drill-card" id="card"></div>`;
    $('endBtn').onclick = intro;
    ({ fill: showFill, pick: showPick, order: showOrder })[q.type](q);
  }

  // The sentence an exercise teaches, written out in full.
  function solution(q) {
    if (q.type === 'fill') return q.sentence.replace('___', q.answer).replace(/\s*\([^)]*\)\s*$/, '');
    if (q.type === 'pick') return q.answer;
    return q.answers[0].join('') + (/[吗呢]$/.test(q.answers[0].join('')) || /\?\s*$/.test(q.en) ? '？' : '。');
  }

  function answered(q, correct, shown) {
    if (correct) right += 1; else missed.push(q);
    remember(q.id, correct);
    $('score').textContent = `${right} correct`;
    const full = shown || solution(q);
    $('feedback').innerHTML = `
      <p class="${correct ? 'correct' : 'incorrect'}">${correct ? '✓ Correct' : '✗ Not quite'}</p>
      <p class="gx-solution">${esc(full)} ${sayButton(full)}</p>
      ${q.type === 'order' ? '' : `<p class="section-desc">${esc(q.en)}</p>`}
      ${q.note ? `<p class="gx-note">${esc(q.note)}</p>` : ''}
      <button type="button" class="btn btn-primary" id="nextBtn">${index === questions.length - 1 ? 'See results' : 'Next →'}</button>`;
    onEnter = () => { index += 1; show(); };
    choose = null;
    $('nextBtn').onclick = onEnter;
    $('nextBtn').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function choices(q, className) {
    const options = shuffle(q.options);
    const html = `<div class="choice-grid ${className}">${options.map((o, i) =>
      `<button type="button" data-i="${i}">${esc(o)}</button>`).join('')}</div>`;
    const wire = () => {
      const buttons = [...$('card').querySelectorAll('.choice-grid button')];
      let done = false;
      choose = (i) => {
        if (done || !buttons[i]) return;
        done = true;
        const correct = options[i] === q.answer;
        buttons.forEach((b, k) => { b.disabled = true; if (options[k] === q.answer) b.classList.add('right'); });
        if (!correct) buttons[i].classList.add('wrong');
        const blank = $('card').querySelector('.gx-blank');
        if (blank) { blank.textContent = q.answer; blank.classList.add('filled'); }
        answered(q, correct);
      };
      buttons.forEach((b, i) => b.addEventListener('click', () => choose(i)));
    };
    return { html, wire };
  }

  function showFill(q) {
    const c = choices(q, 'gx-words');
    const [before, after] = q.sentence.split('___');
    $('card').innerHTML = `<p class="gx-task">Fill the gap</p>
      <p class="gx-sentence">${esc(before)}<span class="gx-blank">　　</span>${esc(after)}</p>
      <p class="section-desc">${esc(q.en)}</p>${c.html}<div class="drill-feedback" id="feedback"></div>`;
    c.wire();
  }

  function showPick(q) {
    const c = choices(q, 'gx-sentences');
    $('card').innerHTML = `<p class="gx-task">Which sentence is correct?</p>
      <p class="gx-english">${esc(q.en)}</p>${c.html}<div class="drill-feedback" id="feedback"></div>`;
    c.wire();
  }

  function showOrder(q) {
    // Never start with the tiles already in a right order.
    let tiles = shuffle(q.tiles.map((text, id) => ({ text, id })));
    const inOrder = (list) => q.answers.some((a) => a.join('') === list.map((t) => t.text).join(''));
    for (let i = 0; i < 8 && inOrder(tiles); i++) tiles = shuffle(tiles);
    const placed = [];
    let done = false;
    $('card').innerHTML = `<p class="gx-task">Put the words in order</p>
      <p class="gx-english">${esc(q.en)}</p>
      <div class="gx-line" id="line" aria-label="Your sentence"></div>
      <div class="gx-bank" id="bank" aria-label="Words to use"></div>
      <div class="drill-feedback" id="feedback"><div class="btn-row" style="justify-content:center">
        <button type="button" class="btn" id="clearBtn">Clear</button>
        <button type="button" class="btn btn-primary" id="checkBtn">Check</button></div></div>`;
    const tile = (t, used) => `<button type="button" class="gx-tile" data-id="${t.id}" ${used || done ? 'disabled' : ''}>${esc(t.text)}</button>`;
    const draw = () => {
      $('line').innerHTML = placed.length ? placed.map((t) => tile(t, false)).join('') : '<span class="gx-hint">Tap the words below</span>';
      $('bank').innerHTML = tiles.map((t) => tile(t, placed.includes(t))).join('');
      if (!done) $('checkBtn').disabled = placed.length !== tiles.length;
    };
    const find = (el) => tiles.find((t) => t.id === Number(el.dataset.id));
    $('bank').addEventListener('click', (e) => {
      const b = e.target.closest('.gx-tile');
      if (b && !done && !placed.includes(find(b))) { placed.push(find(b)); draw(); }
    });
    $('line').addEventListener('click', (e) => {
      const b = e.target.closest('.gx-tile');
      if (b && !done) { placed.splice(placed.indexOf(find(b)), 1); draw(); }
    });
    $('clearBtn').onclick = () => { placed.length = 0; draw(); };
    $('checkBtn').onclick = onEnter = () => {
      if (done) return;
      if (placed.length !== tiles.length) { UI.toast('Use all the words first.'); return; }
      done = true;
      const correct = inOrder(placed);
      draw();
      $('line').classList.add(correct ? 'right' : 'wrong');
      const punctuation = solution(q).slice(-1);
      // A different accepted order is shown the way you wrote it.
      answered(q, correct, correct ? placed.map((t) => t.text).join('') + punctuation : '');
    };
    draw();
  }

  async function summary() {
    const total = questions.length;
    $('practice').innerHTML = `<div class="drill-card">
      <div class="diff-headline">${right} / ${total}</div>
      <p>${right === total ? 'All correct, great work!' : 'Look over the ones you missed:'}</p>
      <ul class="pick-list">${missed.map((q) => `<li><label><span class="info"><span class="zh">${esc(solution(q))}</span><br>${esc(q.en)}</span>${sayButton(solution(q))}</label></li>`).join('')}</ul>
      <div class="btn-row" style="justify-content:center">
        ${missed.length ? '<button type="button" class="btn btn-primary" id="retryBtn">Practise the missed ones</button>' : ''}
        <button type="button" class="btn ${missed.length ? '' : 'btn-primary'}" id="againBtn">New round</button>
        <button type="button" class="btn" id="doneBtn">Done</button>
      </div></div>`;
    const retry = [...missed];
    if ($('retryBtn')) $('retryBtn').onclick = () => start(retry, true);
    $('againBtn').onclick = () => start(pickRound(exercises, Math.min(ROUND, exercises.length)));
    $('doneBtn').onclick = intro;
    // Going over missed ones again isn't a new score.
    if (!isRetry) {
      try {
        await fetch(`/api/grammar/${grammarId}/score`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ correct: right, total }),
        });
      } catch (e) {}
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target.matches && e.target.matches('input, textarea, select'))) return;
    if (e.key === 'Enter' && onEnter && !(e.target.closest && e.target.closest('button'))) { e.preventDefault(); onEnter(); }
    else if (choose && /^[1-9]$/.test(e.key)) choose(Number(e.key) - 1);
  });

  // ---------- extra exercises from the AI ----------
  const AI_BUTTON = 'Write new ones with AI';
  $('loadExercisesBtn').addEventListener('click', async () => {
    const btn = $('loadExercisesBtn'), area = $('exerciseArea');
    btn.textContent = 'Writing…'; btn.disabled = true; area.innerHTML = '';
    const reset = (message) => {
      area.innerHTML = `<p class="error">${esc(message)}</p>`;
      btn.textContent = AI_BUTTON; btn.disabled = false;
    };
    let made;
    try {
      const res = await fetch(`/api/grammar/${grammarId}/generate`, { method: 'POST' });
      if (!res.ok) { reset(await UI.detail(res, 'The AI could not write exercises.')); return; }
      made = (await res.json()).exercises;
      if (!Array.isArray(made) || !made.length) throw new Error('empty');
    } catch (e) { reset('The AI’s exercises couldn’t be read. Try again.'); return; }
    area.innerHTML = made.map((ex, i) => `
      <div class="quiz-q">
        <p><strong>${i + 1}.</strong> ${esc(ex.prompt_zh || ex.prompt_en)}</p>
        ${ex.hint_en ? `<p class="hint">${esc(ex.hint_en)}</p>` : ''}
        <input type="text" name="ex${i}" placeholder="Your answer" autocapitalize="off" autocorrect="off">
      </div>`).join('') + '<button type="button" id="submitExBtn">Submit answers</button><div id="exResults"></div>';
    btn.classList.add('hidden');
    $('submitExBtn').addEventListener('click', async () => {
      const answers = made.map((ex, i) => ({ exercise_index: i, answer: area.querySelector(`[name="ex${i}"]`).value }));
      const submit = $('submitExBtn');
      submit.textContent = 'Grading…'; submit.disabled = true;
      try {
        const res = await fetch(`/api/grammar/${grammarId}/submit`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ exercises: made, answers }),
        });
        if (!res.ok) throw new Error(await UI.detail(res, 'Could not grade the answers.'));
        const result = await res.json();
        $('exResults').innerHTML = `<h3>Score: ${Math.round(result.overall_score * 100)}%</h3>
          ${result.results.map((r) => `<p class="${r.correct ? 'correct' : 'incorrect'}">${r.correct ? '✓' : '✗'} ${esc(r.feedback)}
          ${r.corrected_answer ? `<br><em>Suggested: ${esc(r.corrected_answer)}</em>` : ''}</p>`).join('')}`;
        submit.classList.add('hidden');
        btn.textContent = AI_BUTTON; btn.disabled = false; btn.classList.remove('hidden');
      } catch (e) {
        $('exResults').innerHTML = `<p class="error">${esc(e.message)}</p>`;
        submit.textContent = 'Submit answers'; submit.disabled = false;
      }
    });
  });

  load();
})();
