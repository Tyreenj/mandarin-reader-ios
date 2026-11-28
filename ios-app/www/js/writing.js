// Handwriting practice: animated stroke order, trace-over-outline, and write-from-memory,
// built on Hanzi Writer. Stroke data comes from the server (/api/hanzi/<char>), which caches it.
(() => {
  const $ = (id) => document.getElementById(id);
  const isCJK = (ch) => /[㐀-䶿一-鿿]/.test(ch);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  };
  const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const MAX_WORDS = 30;      // keep a session a manageable length
  const MAX_CHARS = 300;     // server prefetch limit

  // ---------- stroke data ----------
  const charCache = new Map();
  function loadChar(ch) {
    if (charCache.has(ch)) return charCache.get(ch);
    const p = fetch('/api/hanzi/' + encodeURIComponent(ch)).then(async (r) => {
      if (!r.ok) { let d = {}; try { d = await r.json(); } catch (e) {} throw new Error(d.detail || 'No stroke data'); }
      return r.json();
    });
    charCache.set(ch, p);
    p.catch(() => charCache.delete(ch));
    return p;
  }

  // ---------- state ----------
  let allWords = [], decks = [];
  let units = [], ui = 0, results = {};
  let mode = 'trace';
  let writer = null, token = 0, loopTimer = null;
  let nextStroke = 0, curData = null, curSize = 0, curPad = 0;

  // ---------- setup screen ----------
  function status(t) {
    $('wStatus').textContent = t;
    $('wStatus').classList.toggle('w-hidden', !t);
  }

  function weakChars() { return store.get('mr_write_weak', []); }

  function fillSources() {
    const sel = $('wSource');
    const opts = [['all', `All my vocabulary (${allWords.length})`]];
    decks.forEach((d) => opts.push(['deck:' + d.id, `Deck: ${d.name} (${d.word_count})`]));
    if (weakChars().length) opts.push(['weak', `Characters I struggled with (${weakChars().length})`]);
    opts.push(['custom', 'Type characters…']);
    sel.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
  }
  function syncCustomVisibility() {
    $('wCustomWrap').classList.toggle('w-hidden', $('wSource').value !== 'custom');
  }
  $('wSource').addEventListener('change', syncCustomVisibility);

  async function init() {
    $('wShuffle').checked = store.get('mr_write_shuffle', true);
    $('wNumbers').checked = store.get('mr_write_numbers', true);
    $('wPencilOnly').checked = store.get('mr_pencil_only', false);
    $('wSpeed').value = store.get('mr_write_speed', 1.25);
    try {
      const [w, d] = await Promise.all([fetch('/api/words').then((r) => r.json()), fetch('/api/decks').then((r) => r.json())]);
      allWords = w; decks = d;
    } catch (e) { /* offline: custom mode still shows the error banner from the fetch shim */ }
    fillSources();
    const params = new URLSearchParams(location.search);
    if (params.get('word')) {
      $('wSource').value = 'custom'; $('wCustom').value = params.get('word');
      syncCustomVisibility(); start();
    } else if (params.get('deck')) {
      $('wSource').value = 'deck:' + params.get('deck'); syncCustomVisibility(); start();
    } else syncCustomVisibility();
  }

  async function collectItems() {
    const src = $('wSource').value;
    if (src === 'custom') {
      return $('wCustom').value.split(/[\s,，、;；]+/).filter(Boolean).map((t) => ({ hanzi: t }));
    }
    if (src === 'weak') return weakChars().map((c) => ({ hanzi: c }));
    if (src.startsWith('deck:')) {
      const r = await fetch(`/api/decks/${src.slice(5)}/words`);
      return (r.ok ? await r.json() : []).map((w) => ({ hanzi: w.hanzi, pinyin: w.pinyin, definition: w.definition }));
    }
    return allWords.map((w) => ({ hanzi: w.hanzi, pinyin: w.pinyin, definition: w.definition }));
  }

  async function start(itemsOverride) {
    $('wStart').disabled = true;
    status('Preparing stroke data…');
    try {
      let items = itemsOverride || await collectItems();
      items = items.filter((i) => [...i.hanzi].some(isCJK));
      if (!items.length) { status('Nothing to practise yet — track words while reading, or choose "Type characters…".'); return; }
      store.set('mr_write_shuffle', $('wShuffle').checked);
      if ($('wShuffle').checked) items = shuffle(items);
      items = items.slice(0, MAX_WORDS);

      let chars = [...new Set(items.flatMap((i) => [...i.hanzi].filter(isCJK)))].slice(0, MAX_CHARS);
      let missing = new Set();
      try {
        const r = await fetch('/api/hanzi/prefetch', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chars }),
        });
        if (r.ok) missing = new Set((await r.json()).missing);
      } catch (e) { /* individual loads will report errors */ }

      units = items.flatMap((it) => [...it.hanzi].filter((c) => isCJK(c) && !missing.has(c)).map((ch) => ({ ch, item: it })));
      if (!units.length) {
        status(missing.size
          ? "Couldn't get stroke data. The server needs internet access once for each new character."
          : 'Nothing to practise.');
        return;
      }
      status(missing.size ? `No stroke data for: ${[...missing].join(' ')} (skipped).` : '');
      ui = 0; results = {};
      $('wSummary').classList.add('w-hidden');
      $('wSetup').classList.add('w-hidden');          // free up screen height for the board
      $('wStage').classList.remove('w-hidden');
      showUnit();
    } finally { $('wStart').disabled = false; }
  }
  $('wStart').addEventListener('click', () => start());

  // ---------- board ----------
  function boardSize() {
    const cols = matchMedia('(min-width: 1000px) and (orientation: landscape)').matches;
    // Fit the space beside the sidebar; in landscape leave room for the panel next to the board.
    const space = $('wStage').clientWidth || window.innerWidth - 48;
    const base = cols
      ? Math.min(space - 340, window.innerHeight - 190, 600)
      : Math.min(space - 2, window.innerHeight - 250, 640);
    return Math.floor(Math.max(240, base));
  }

  function setFeedback(text, cls, button) {
    const el = $('wFeedback');
    el.className = 'w-feedback' + (cls ? ' ' + cls : '');
    el.textContent = text || '';
    if (button) {
      const b = document.createElement('button');
      b.className = 'w-primary'; b.textContent = button.label; b.addEventListener('click', button.onClick);
      el.appendChild(b);
    }
  }

  function showUnit() {
    clearTimeout(loopTimer);
    const u = units[ui];
    $('wWord').textContent = u.item.hanzi;
    $('wPinyin').textContent = u.item.pinyin || '';
    $('wDef').textContent = u.item.definition || '';
    $('wProgress').textContent = `Character ${ui + 1} of ${units.length}`;
    const sibs = units.map((x, i) => [x, i]).filter(([x]) => x.item === u.item);
    $('wChips').innerHTML = sibs.map(([x, i]) =>
      `<button class="w-chip ${i === ui ? 'active' : ''} ${results[i] ? 'done' : ''}" data-i="${i}">${esc(x.ch)}</button>`).join('');
    $('wChips').querySelectorAll('.w-chip').forEach((b) => b.addEventListener('click', () => { ui = +b.dataset.i; showUnit(); }));
    $('wPrev').disabled = ui === 0;
    $('wNext').textContent = ui === units.length - 1 ? 'Finish ✓' : 'Next →';
    $('wFinish').classList.toggle('w-hidden', ui === units.length - 1);
    $('wHint').disabled = mode === 'watch';
    buildBoard();
  }

  async function buildBoard() {
    const u = units[ui];
    const my = ++token;
    clearTimeout(loopTimer);
    if (writer) { try { writer.cancelQuiz(); } catch (e) {} writer = null; }
    const size = boardSize(), pad = Math.round(size * 0.06);
    curSize = size; curPad = pad;
    const board = $('wBoard');
    board.style.width = size + 'px'; board.style.height = size + 'px';
    $('wHost').innerHTML = ''; $('wNums').innerHTML = '';
    setFeedback('Loading…', '');
    let data;
    try { data = await loadChar(u.ch); }
    catch (e) { if (my === token) setFeedback(`Could not load stroke data for ${u.ch}: ${e.message}`, 'bad'); return; }
    if (my !== token) return;
    curData = data;
    setFeedback('', '');

    const speed = parseFloat($('wSpeed').value) || 1;
    writer = HanziWriter.create($('wHost'), u.ch, {
      width: size, height: size, padding: pad,
      charDataLoader: (c, ok) => ok(data),
      showOutline: mode !== 'recall',
      showCharacter: false,
      strokeColor: css('--ink') || '#22252B',
      outlineColor: css('--hairline') || '#D8D3C4',
      highlightColor: css('--jade') || '#4F7566',
      drawingColor: css('--seal') || '#B23A2E',
      drawingWidth: Math.max(6, Math.round(size / 45)),
      strokeAnimationSpeed: speed,
      delayBetweenStrokes: Math.round(350 / speed),
    });
    drawNumbers();
    if (mode === 'watch') watchLoop(); else startQuiz();
  }

  // numbered start-points for each stroke (overlay)
  function strokeXY(p) {
    const t = HanziWriter.getScalingTransform(curSize, curSize, curPad);
    return [t.x + t.scale * p[0], (curSize - t.y) - t.scale * p[1]];
  }
  function drawNumbers() {
    const nums = $('wNums');
    nums.setAttribute('viewBox', `0 0 ${curSize} ${curSize}`);
    nums.setAttribute('width', curSize); nums.setAttribute('height', curSize);
    nums.innerHTML = '';
    if (!$('wNumbers').checked || mode === 'recall' || !curData) return;
    nums.innerHTML = curData.medians.map((m, i) => {
      const [x, y] = strokeXY(m[0]);
      return `<g data-i="${i}"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11"/><text x="${x.toFixed(1)}" y="${y.toFixed(1)}">${i + 1}</text></g>`;
    }).join('');
  }

  // flash the next stroke (manual hint)
  function hint() {
    if (!curData || mode === 'watch' || nextStroke >= curData.strokes.length) return;
    const t = HanziWriter.getScalingTransform(curSize, curSize, curPad);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('transform', `translate(${t.x}, ${curSize - t.y}) scale(${t.scale}, ${-t.scale})`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', curData.strokes[nextStroke]);
    path.setAttribute('fill', css('--amber') || '#B8863B');
    path.setAttribute('opacity', '0.75');
    g.appendChild(path);
    $('wNums').appendChild(g);
    setTimeout(() => g.remove(), 1400);
  }

  function watchLoop() {
    const w = writer;
    if (!w || mode !== 'watch') return;
    setFeedback('Watch the stroke order…', '');
    w.animateCharacter({
      onComplete: () => {
        loopTimer = setTimeout(() => { if (writer === w && mode === 'watch') watchLoop(); }, 1400);
      },
    });
  }

  function startQuiz() {
    if (!writer) return;
    nextStroke = 0;
    drawNumbers();
    setFeedback(mode === 'recall' ? 'Write it from memory, stroke by stroke.' : 'Trace the strokes in order.', '');
    writer.quiz({
      leniency: 1.2,
      showHintAfterMisses: mode === 'trace' ? 2 : 3,
      highlightOnComplete: true,
      onCorrectStroke: (d) => {
        nextStroke = d.strokeNum + 1;
        const g = $('wNums').querySelector(`g[data-i="${d.strokeNum}"]`); if (g) g.remove();
        setFeedback(d.strokesRemaining ? `Stroke ${d.strokeNum + 1} ✓  ${d.strokesRemaining} to go` : '', 'ok');
      },
      onMistake: (d) => setFeedback(`Not quite — stroke ${d.strokeNum + 1}. Try again.`, 'bad'),
      onComplete: (d) => finishUnit(d.totalMistakes),
    });
  }

  function finishUnit(mistakes) {
    results[ui] = { ch: units[ui].ch, mistakes, mode };
    const chip = $('wChips').querySelector(`.w-chip[data-i="${ui}"]`);
    if (chip) chip.classList.add('done');
    const msg = mistakes === 0 ? 'Perfect! ✓' : `Done — ${mistakes} mistake${mistakes === 1 ? '' : 's'}.`;
    if (mode === 'trace') {
      setFeedback(msg, mistakes ? 'bad' : 'ok', { label: 'Try from memory', onClick: () => setMode('recall') });
    } else {
      setFeedback(msg, mistakes ? 'bad' : 'ok', ui < units.length - 1
        ? { label: 'Next character →', onClick: next } : { label: 'Finish ✓', onClick: next });
    }
  }

  // ---------- controls ----------
  function setMode(m) {
    mode = m;
    document.querySelectorAll('#wModes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    $('wHint').disabled = m === 'watch';
    buildBoard();
  }
  document.querySelectorAll('#wModes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  function replay() {
    if (!writer) return;
    if (mode === 'watch') { clearTimeout(loopTimer); watchLoop(); return; }
    const w = writer;
    setFeedback('Watch the strokes…', '');
    w.animateCharacter({ onComplete: () => { if (writer === w) startQuiz(); } });
  }
  function next() { if (ui < units.length - 1) { ui++; showUnit(); } else summary(); }
  function prev() { if (ui > 0) { ui--; showUnit(); } }

  $('wReplay').addEventListener('click', replay);
  $('wHint').addEventListener('click', hint);
  $('wRestart').addEventListener('click', () => { delete results[ui]; showUnit(); });
  $('wNext').addEventListener('click', next);
  $('wPrev').addEventListener('click', prev);
  $('wFinish').addEventListener('click', summary);
  $('wNumbers').addEventListener('change', () => { store.set('mr_write_numbers', $('wNumbers').checked); drawNumbers(); });
  $('wSpeed').addEventListener('change', () => { store.set('mr_write_speed', parseFloat($('wSpeed').value)); if (units.length) buildBoard(); });
  $('wPencilOnly').addEventListener('change', () => store.set('mr_pencil_only', $('wPencilOnly').checked));

  // ---------- Apple Pencil handling ----------
  // iOS reports touch.touchType === 'stylus' for the Pencil and 'direct' for fingers/palms.
  // With "Pencil only" on, finger touches on the board are swallowed (palm rejection).
  // The first time a Pencil is seen we switch it on automatically (unless the user chose already).
  ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) => {
    $('wBoard').addEventListener(type, (e) => {
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      if (t.touchType === 'stylus') {
        if (type === 'touchstart' && store.get('mr_pencil_only', null) === null) {
          $('wPencilOnly').checked = true; store.set('mr_pencil_only', true);
          status('Apple Pencil detected — finger touches on the board are now ignored (change under Options).');
        }
        return;
      }
      if (t.touchType === 'direct' && $('wPencilOnly').checked) { e.stopPropagation(); e.preventDefault(); }
    }, { capture: true, passive: false });
  });

  // ---------- summary ----------
  function summary() {
    clearTimeout(loopTimer); token++;
    if (writer) { try { writer.cancelQuiz(); } catch (e) {} writer = null; }
    const done = Object.values(results);
    const weak = new Set(weakChars());
    done.forEach((r) => (r.mistakes > 0 ? weak.add(r.ch) : weak.delete(r.ch)));
    store.set('mr_write_weak', [...weak]);

    const perfect = done.filter((r) => r.mistakes === 0).length;
    $('wSumTitle').textContent = done.length ? 'Session complete' : 'No characters completed';
    $('wSumSub').textContent = done.length
      ? `${done.length} character${done.length === 1 ? '' : 's'} practised · ${perfect} without a mistake` : 'Complete a character to see results here.';
    $('wSumGrid').innerHTML = done.map((r) =>
      `<div class="w-sum-item ${r.mistakes ? 'weak' : ''}"><span class="zh">${esc(r.ch)}</span><span class="n">${r.mistakes ? r.mistakes + ' ✗' : '✓'}</span></div>`).join('');
    const missed = [...new Set(done.filter((r) => r.mistakes > 0).map((r) => r.ch))];
    $('wAgainWeak').classList.toggle('w-hidden', !missed.length);
    $('wAgainWeak').onclick = () => start(missed.map((c) => ({ hanzi: c })));
    $('wStage').classList.add('w-hidden');
    $('wSummary').classList.remove('w-hidden');
    fillSources();
  }
  $('wBackSetup').addEventListener('click', () => {
    $('wSummary').classList.add('w-hidden'); $('wStage').classList.add('w-hidden'); status('');
    $('wSetup').classList.remove('w-hidden');
    syncCustomVisibility();
  });

  // ---------- keyboard + resize ----------
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.matches && e.target.matches('input, textarea, select')) return;
    if ($('wStage').classList.contains('w-hidden')) return;
    const k = e.key.toLowerCase();
    if (k === 'arrowright' || (k === 'enter' && !(e.target.closest && e.target.closest('button')))) { e.preventDefault(); next(); }
    else if (k === 'arrowleft') { e.preventDefault(); prev(); }
    else if (k === 'h') hint();
    else if (k === 'r') replay();
    else if (k === '1') setMode('watch');
    else if (k === '2') setMode('trace');
    else if (k === '3') setMode('recall');
  });

  let resizeT;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (units.length && !$('wStage').classList.contains('w-hidden') && boardSize() !== curSize) buildBoard();
    }, 250);
  });

  init();
})();
