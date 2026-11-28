// The reader: pages sized to the screen (or continuous scroll), word popups, display settings,
// read-aloud, chapter difficulty, AI analysis and quiz.
(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const storyId = Number(params.get('id'));
  const area = $('pageArea'), viewport = $('viewport'), text = $('storyText'), tooltip = $('tooltip');
  const CJK = /[㐀-䶿一-鿿]/;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  let story = null;
  let tokens = [], spans = [], offsets = [], total = 1, sentences = [];
  let words = [], statusMap = new Map();
  let page = 0, pageCount = 1, step = 1;
  let anchor = 0;                 // character offset of the top of the current page: survives re-layout
  let ready = false;

  // ---------- reading settings (per device) ----------
  const FONTS = {
    serif: "'Noto Serif SC', 'Songti SC', 'SimSun', serif",
    sans: "'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', sans-serif",
    kai: "'Kaiti SC', 'STKaiti', 'KaiTi', 'Noto Serif SC', serif",
  };
  const reduceMotion = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const DEFAULTS = {
    size: window.innerWidth >= 768 ? 26 : 21, line: 2.1, font: 'serif', pinyin: 'off', highlight: false, layout: 'pages',
    turn: reduceMotion ? 'none' : 'flip',
  };
  const prefs = (() => {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('mr_reader') || '{}')); }
    catch (e) { return Object.assign({}, DEFAULTS); }
  })();
  const savePrefs = () => { try { localStorage.setItem('mr_reader', JSON.stringify(prefs)); } catch (e) {} };
  const paged = () => prefs.layout !== 'scroll';

  function applyStyle() {
    text.style.setProperty('--reader-size', prefs.size + 'px');
    text.style.setProperty('--reader-line', prefs.line);
    text.style.setProperty('--reader-font', FONTS[prefs.font] || FONTS.serif);
    text.classList.toggle('highlight', prefs.highlight);
    area.classList.toggle('scrolling', !paged());
  }

  // ---------- rendering ----------
  function render() {
    text.innerHTML = '';
    spans = []; offsets = []; sentences = [];
    let offset = 0, paragraph = document.createElement('p'), lastKey = null;
    text.appendChild(paragraph);
    tokens.forEach((tok, i) => {
      offsets[i] = offset;
      if (tok.br) {
        offset += 1;
        spans[i] = null;
        paragraph = document.createElement('p');
        text.appendChild(paragraph);
        lastKey = null;
        return;
      }
      offset += tok.word.length;
      const span = document.createElement('span');
      span.className = tok.punct ? 'punct' : 'word';
      span.dataset.i = i;
      span.textContent = tok.word;
      paragraph.appendChild(span);
      spans[i] = span;
      const key = tok.s !== undefined ? tok.s : tok.sentence;
      if (key !== lastKey || !sentences.length) { sentences.push({ text: tok.sentence || '', tokens: [] }); lastKey = key; }
      sentences[sentences.length - 1].tokens.push(i);
    });
    total = Math.max(1, offset);
    sentences = sentences.filter((s) => CJK.test(s.text));
    applyWordMarks();
  }

  // Pinyin over words and highlighting, according to what you know.
  function applyWordMarks() {
    tokens.forEach((tok, i) => {
      const span = spans[i];
      if (!span || tok.punct) return;
      const status = statusMap.get(tok.word);
      span.classList.toggle('is-new', !status);
      span.classList.toggle('is-learning', !!status && status !== 'known');
      const show = !!tok.pinyin && (prefs.pinyin === 'all' || (prefs.pinyin === 'new' && status !== 'known'));
      if (show !== !!span.firstElementChild) {
        span.textContent = tok.word;
        if (show) {
          const ruby = document.createElement('ruby');
          const rt = document.createElement('rt');
          ruby.textContent = tok.word;
          rt.textContent = tok.pinyin.replace(/ /g, '');
          ruby.appendChild(rt);
          span.textContent = '';
          span.appendChild(ruby);
        }
      }
    });
  }

  function setWords(list) {
    words = list;
    statusMap = new Map(list.map((w) => [w.hanzi, w.status]));
    if (!story) return;
    applyWordMarks();
    const r = Difficulty.analyze(tokens, words);
    $('diffPct').textContent = r.total ? r.knownPct + '%' : '';
  }

  // ---------- pagination ----------
  const present = (i) => { while (i < spans.length - 1 && !spans[i]) i += 1; return spans[i]; };
  function rectOf(i) {
    const span = present(i);
    if (!span) return null;
    return span.getClientRects()[0] || span.getBoundingClientRect();
  }
  function pageOf(i) {
    const r = rectOf(i);
    return r ? Math.max(0, Math.floor((r.left - text.getBoundingClientRect().left + 2) / step)) : 0;
  }
  // First token for which test() is true, assuming it stays true afterwards (binary search).
  function firstWhere(test) {
    let lo = 0, hi = tokens.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (test(mid)) hi = mid; else lo = mid + 1;
    }
    while (lo < tokens.length - 1 && !spans[lo]) lo += 1;
    return lo;
  }
  const firstOnPage = (p) => firstWhere((i) => pageOf(i) >= p);
  const tokenAt = (offset) => {
    let i = firstWhere((k) => offsets[k] >= offset);
    if (offsets[i] > offset && i > 0) i -= 1;
    while (i > 0 && !spans[i]) i -= 1;
    return i;
  };

  function layout() {
    if (!ready || !area.clientWidth) return;
    endTurn();
    const width = area.clientWidth;
    // Wide margins are the tap zones for turning pages.
    const gutter = paged() ? Math.max(40, Math.min(110, Math.round(width * 0.09))) : Math.max(18, Math.round(width * 0.06));
    const column = Math.max(200, Math.min(width - 2 * gutter, 860));
    viewport.style.left = Math.round((width - column) / 2) + 'px';
    viewport.style.width = column + 'px';
    text.style.transform = '';
    if (paged()) {
      const gap = 80;
      step = column + gap;
      text.style.width = column + 'px';
      text.style.height = viewport.clientHeight + 'px';
      text.style.columnWidth = column + 'px';
      text.style.columnGap = gap + 'px';
      reflow();
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
      pageCount = pageOf(tokens.length - 1) + 1;
      showPage(pageOf(tokenAt(anchor)), { keepAnchor: true });
    } else {
      text.style.width = text.style.height = text.style.columnWidth = text.style.columnGap = '';
      reflow();
      const r = rectOf(tokenAt(anchor));
      if (anchor > 0 && r) viewport.scrollTop += r.top - viewport.getBoundingClientRect().top - 18;
      else viewport.scrollTop = 0;
      updateLabel();
    }
  }

  function updateLabel() {
    const chapter = story && story.book ? ` · Chapter ${story.book.chapter_number}/${story.book.chapter_count}` : '';
    let fraction;
    if (paged()) {
      $('pageLabel').textContent = `Page ${page + 1} of ${pageCount}${chapter}`;
      fraction = (page + 1) / pageCount;
    } else {
      const max = viewport.scrollHeight - viewport.clientHeight;
      fraction = max > 0 ? viewport.scrollTop / max : 1;
      $('pageLabel').textContent = `${Math.round(fraction * 100)}%${chapter}`;
    }
    $('progressFill').style.width = Math.min(100, fraction * 100) + '%';
    const atStart = paged() ? page === 0 : viewport.scrollTop <= 2;
    $('edgePrev').classList.toggle('off', atStart && !(story && story.book && story.book.prev_id));
    $('prevBtn').disabled = atStart && !(story && story.book && story.book.prev_id);
  }

  // WebKit doesn't always re-flow columns after a style change; hiding the text for an instant forces it.
  function reflow() {
    text.style.display = 'none';
    void text.offsetHeight;
    text.style.display = '';
  }

  const place = (p) => { text.style.transform = `translateX(${-p * step}px)`; };

  function showPage(target, options) {
    const next = Math.max(0, Math.min(pageCount - 1, target));
    const direction = Math.sign(next - page);
    endTurn();
    const animate = direction && !(options && options.keepAnchor) && prefs.turn !== 'none' &&
      !document.hidden && $('tab-read').classList.contains('active');
    page = next;
    if (animate) turnAnimation(direction, next); else place(next);
    if (!(options && options.keepAnchor)) { anchor = offsets[firstOnPage(page)]; queueSave(); }
    updateLabel();
  }

  // ---------- page-turn animation ----------
  // A "leaf" is a copy of one page laid over the real one. "Flip" folds it over like paper: a fold
  // line sweeps across, the part already turned shows its back (the same page, mirrored and faint)
  // and the page underneath appears. Going back runs the same turn in reverse. "Slide" just moves
  // the copy aside.
  let turning = null, layoutWaiting = false;
  // A font arriving (new characters on the new page) mustn't cut the animation off.
  const relayout = () => { if (turning) layoutWaiting = true; else layout(); };
  const layer = (className, ...children) => {
    const el = document.createElement('div');
    el.className = className;
    el.append(...children.filter(Boolean));
    return el;
  };
  // pageNumber null = a blank sheet.
  function pageCopy(pageNumber) {
    if (pageNumber === null) return null;
    const copy = viewport.cloneNode(true);
    copy.removeAttribute('id');
    const words = copy.firstElementChild;
    words.removeAttribute('id');
    words.style.transform = `translateX(${-pageNumber * step}px)`;
    return copy;
  }

  // The part of the page on one side of the fold line, which runs from (top, 0) to (bottom, height).
  // side 1 = right of the line, -1 = left of it.
  function sideOfFold(width, height, top, bottom, side) {
    const distance = ([x, y]) => side * (x - top - ((bottom - top) * y) / height);
    const corners = [[0, 0], [width, 0], [width, height], [0, height]], shape = [];
    corners.forEach((a, i) => {
      const b = corners[(i + 1) % 4], da = distance(a), db = distance(b);
      if (da >= 0) shape.push(a);
      if (da * db < 0) {
        const k = da / (da - db);
        shape.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
      }
    });
    return shape.length > 2 ? `polygon(${shape.map(([x, y]) => `${x}px ${y}px`).join(',')})` : 'polygon(0 0, 0 0, 0 0)';
  }

  // Draws the fold at progress t: 0 = the page lies flat, 1 = it has turned right over.
  function drawFold({ width, height, shadow, front, back, light }, t) {
    const ease = (v) => { const c = Math.max(0, Math.min(1, v)); return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(2 - 2 * c, 3) / 2; };
    // The bottom corner leads, so the page lifts from the corner as it would under a finger.
    const reach = (progress) => width - (width + 40) * ease(progress);
    const top = reach((t - 0.12) / 0.88), bottom = reach(t / 0.9);
    const length = Math.hypot(bottom - top, height);
    const ux = (bottom - top) / length, uy = height / length;
    const turned = sideOfFold(width, height, top, bottom, 1);
    front.style.clipPath = sideOfFold(width, height, top, bottom, -1);
    shadow.style.clipPath = back.style.clipPath = turned;
    // The turned part is its own reflection in the fold line.
    const a = 2 * ux * ux - 1, b = 2 * ux * uy, d = 2 * uy * uy - 1;
    back.style.transform = `matrix(${a}, ${b}, ${b}, ${d}, ${top - a * top}, ${-b * top})`;
    // Light and shadow run square to the fold: find where the fold falls along that gradient.
    const angle = Math.atan2(uy, ux);
    const run = Math.abs(width * Math.sin(angle)) + Math.abs(height * Math.cos(angle));
    const at = uy * (top - width / 2) + (ux * height) / 2 + run / 2;
    const span = Math.max(2, (width - (top + bottom) / 2) * uy);
    const gradient = (stops) => `linear-gradient(${angle}rad, ${stops.map(([color, px]) => `${color} ${at + px}px`).join(', ')})`;
    light.style.backgroundImage = gradient([['var(--fold-crease)', 0], ['var(--fold-gloss)', Math.min(26, span * 0.2)],
      ['transparent', Math.min(190, span * 0.65)], ['var(--fold-edge)', span]]);
    shadow.style.backgroundImage = gradient([['var(--fold-shadow)', 0], ['transparent', Math.min(80, span * 0.5) + 8]]);
  }

  function endTurn() {
    if (!turning) return;
    const { leaf, finish } = turning;
    turning = null;
    finish();
    leaf.remove();
    if (layoutWaiting) { layoutWaiting = false; layout(); }
  }

  // pageNumber: the page being left (forward) or arrived at (back). finish() runs when it's over.
  function runTurn(pageNumber, forward, finish) {
    const flip = prefs.turn === 'flip';
    const duration = flip ? 750 : 300;
    let leaf, parts = null;
    if (flip) {
      const light = layer('fold-light');
      parts = {
        width: area.clientWidth, height: area.clientHeight, light,
        shadow: layer('fold-shadow'),
        front: layer('fold-front', pageCopy(pageNumber)),
        back: layer('fold-back', pageCopy(pageNumber), light),
      };
      leaf = layer('leaf', parts.shadow, parts.front, layer('fold-cast', parts.back));
    } else {
      leaf = layer('leaf slide', pageCopy(pageNumber));
    }
    leaf.setAttribute('aria-hidden', 'true');
    turning = { leaf, finish };
    const current = () => turning && turning.leaf === leaf;
    if (flip) {
      drawFold(parts, forward ? 0 : 1);
      area.appendChild(leaf);
      let started = null;
      const frame = (now) => {
        if (!current()) return;
        if (started === null) started = now;
        const t = Math.min(1, (now - started) / duration);
        drawFold(parts, forward ? t : 1 - t);
        if (t < 1) requestAnimationFrame(frame); else endTurn();
      };
      requestAnimationFrame(frame);
    } else {
      area.appendChild(leaf);
      if (!leaf.animate) { endTurn(); return; }
      const flat = { transform: 'translateX(0%)' }, away = { transform: 'translateX(-102%)' };
      leaf.animate(forward ? [flat, away] : [away, flat], { duration, easing: 'cubic-bezier(0.36, 0.07, 0.34, 1)', fill: 'both' })
        .onfinish = () => { if (current()) endTurn(); };
    }
    // Never leave a page stuck over the text if the browser pauses animations.
    setTimeout(() => { if (current()) endTurn(); }, duration + 400);
  }

  function turnAnimation(direction, next) {
    const previous = Math.round(-parseFloat((text.style.transform.match(/-?[\d.]+/) || [0])[0]) / step) || 0;
    if (direction > 0) {
      runTurn(previous, true, () => {});
      place(next);
    } else {
      runTurn(next, false, () => place(next));
    }
  }

  // ---------- position ----------
  let saveTimer = null, unsaved = false;
  function queueSave() {
    unsaved = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosition, 350);
  }
  function savePosition() {
    if (!unsaved || !ready) return;
    unsaved = false;
    clearTimeout(saveTimer);
    post(`/api/stories/${storyId}/scroll`, { fraction: Math.min(1, anchor / total) }).catch(() => {});
  }
  window.addEventListener('pagehide', savePosition);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePosition(); });

  viewport.addEventListener('scroll', () => {
    if (paged() || !ready) { viewport.scrollLeft = 0; return; }
    hideTooltip();
    clearTimeout(viewport._t);
    viewport._t = setTimeout(() => {
      const top = viewport.getBoundingClientRect().top;
      anchor = viewport.scrollTop <= 2 ? 0 : offsets[firstWhere((i) => { const r = rectOf(i); return r && r.top >= top; })];
      queueSave();
      updateLabel();
    }, 250);
  });

  // ---------- turning pages ----------
  const openChapter = (id, at) => { savePosition(); location.replace(`read.html?id=${id}&at=${at}`); };

  async function finishText() {
    unsaved = false; clearTimeout(saveTimer);
    await post(`/api/stories/${storyId}/progress`, { status: 'finished' }).catch(() => {});
    if (story.book && story.book.next_id) { openChapter(story.book.next_id, 'start'); return; }
    const sheet = UI.sheet(story.book ? 'You finished the book 🎉' : 'You finished the story 🎉');
    const back = story.book ? `book.html?id=${story.book.id}` : 'catalogue.html';
    sheet.body.innerHTML = `<p class="section-desc">Marked as finished.</p><div class="btn-row">
      <button type="button" class="btn btn-primary" data-do="quiz">Take the quiz</button>
      <button type="button" class="btn" data-do="again">Read again</button>
      <a class="btn" href="${back}">${story.book ? 'Contents' : 'Back to catalogue'}</a></div>`;
    sheet.body.querySelector('[data-do="quiz"]').onclick = () => { sheet.close(); showTab('quiz'); };
    sheet.body.querySelector('[data-do="again"]').onclick = () => {
      sheet.close(); anchor = 0; if (paged()) showPage(0); else { viewport.scrollTop = 0; queueSave(); }
    };
  }

  function turn(direction, byUser = true) {
    if (!ready) return;
    hideTooltip();
    if (byUser && playing) pausePlayback();
    if (!paged()) {
      const max = viewport.scrollHeight - viewport.clientHeight;
      if (direction > 0 && viewport.scrollTop >= max - 2) finishText();
      else if (direction < 0 && viewport.scrollTop <= 2 && story.book && story.book.prev_id) openChapter(story.book.prev_id, 'end');
      else viewport.scrollBy({ top: direction * viewport.clientHeight * 0.88, behavior: 'smooth' });
      return;
    }
    if (direction > 0) { if (page < pageCount - 1) showPage(page + 1); else finishText(); }
    else if (page > 0) showPage(page - 1);
    else if (story.book && story.book.prev_id) openChapter(story.book.prev_id, 'end');
  }
  $('prevBtn').addEventListener('click', () => turn(-1));
  $('nextBtn').addEventListener('click', () => turn(1));

  // Swipe (finger or Pencil)
  let swipeStart = null, swipedAt = 0, pointer = '';
  area.addEventListener('pointerdown', (e) => {
    pointer = e.pointerType;
    swipeStart = pointer === 'mouse' ? null : { x: e.clientX, y: e.clientY };
  });
  area.addEventListener('pointerup', (e) => {
    if (!swipeStart || !paged()) return;
    const dx = e.clientX - swipeStart.x, dy = e.clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) { swipedAt = Date.now(); turn(dx < 0 ? 1 : -1); }
  });

  // Tap: a word opens its popup; the left/right side of the screen turns the page.
  area.addEventListener('click', (e) => {
    if (Date.now() - swipedAt < 400) return;
    if (panel) { closeSettings(); return; }
    const word = e.target.closest('.word');
    if (word) {
      // A second tap closes the popup. (With a mouse, hovering already opened it, so a click keeps it.)
      const same = !tooltip.classList.contains('hidden') && tooltip.dataset.i === word.dataset.i;
      if (same && pointer !== 'mouse') hideTooltip(); else if (!same) showTooltipFor(word); else cancelHide();
      return;
    }
    if (!tooltip.classList.contains('hidden')) { hideTooltip(); return; }
    if (!paged()) return;
    const box = area.getBoundingClientRect();
    const x = (e.clientX - box.left) / box.width;
    if (x < 0.3) turn(-1); else if (x > 0.7) turn(1);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hideTooltip(); closeSettings(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (!$('tab-read').classList.contains('active')) return;
    if (e.target.closest && e.target.closest('input, textarea, select, button, a')) return;
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); turn(1); }
    else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); turn(-1); }
  });

  // ---------- word popup ----------
  let hideTimer = null, selected = null;
  function cancelHide() { clearTimeout(hideTimer); hideTimer = null; }
  function scheduleHide() { cancelHide(); hideTimer = setTimeout(hideTooltip, 350); }
  function hideTooltip() {
    cancelHide();
    tooltip.classList.add('hidden');
    if (selected) selected.classList.remove('selected');
    selected = null;
  }

  function showTooltipFor(el) {
    hideTooltip();
    const tok = tokens[el.dataset.i];
    const def = (tok.definitions || []).join('; ');
    selected = el;
    el.classList.add('selected');
    tooltip.dataset.i = el.dataset.i;
    tooltip.innerHTML = `
      <div class="tooltip-head"><strong>${esc(tok.word)}</strong> <span class="py">${esc(tok.pinyin)}</span> ${sayButton(tok.word)}</div>
      <div><span class="tooltip-def-text">${def ? esc(def) : '<em>no dictionary entry</em>'}</span></div>
      <button type="button" class="ask-ai-btn">Ask AI for definition</button>
      ${tok.sentence ? `<div class="tooltip-sentence">${esc(tok.sentence)}</div>
      <div class="tooltip-extra">${sayButton(tok.sentence, 'Sentence')}<button type="button" class="say-btn explain-btn">Explain sentence</button></div>` : ''}
      <div class="tooltip-actions">
        <button type="button" class="know-btn" data-grade="know">I know this</button>
        <button type="button" class="learn-btn" data-grade="learn">Still learning</button>
      </div>`;
    tooltip.classList.remove('hidden');
    const r = el.getBoundingClientRect();
    const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
    tooltip.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    let top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    tooltip.style.top = top + 'px';
  }

  // Hover — real mouse/trackpad only. (Touch taps synthesize mouseover on iOS, which raced
  // with the tap handler and could open-then-immediately-close the popup.)
  text.addEventListener('pointerover', (e) => {
    const word = e.target.closest('.word');
    if (e.pointerType === 'mouse' && word) { if (word !== selected) showTooltipFor(word); else cancelHide(); }
  });
  text.addEventListener('pointerout', (e) => { if (e.pointerType === 'mouse' && e.target.closest('.word')) scheduleHide(); });
  tooltip.addEventListener('mouseenter', cancelHide);
  tooltip.addEventListener('mouseleave', scheduleHide);
  document.addEventListener('click', (e) => {
    if (tooltip.classList.contains('hidden') || tooltip.contains(e.target) || area.contains(e.target)) return;
    hideTooltip();
  });

  tooltip.addEventListener('click', async (e) => {
    const tok = tokens[tooltip.dataset.i];
    if (!tok) return;
    if (e.target.classList.contains('ask-ai-btn')) {
      const button = e.target;
      button.textContent = 'Asking AI...';
      button.disabled = true;
      const res = await post('/api/words/define', { word: tok.word, context: tok.sentence || '' });
      if (!res.ok) {
        button.textContent = 'Ask AI for definition'; button.disabled = false;
        UI.toast(await UI.detail(res, 'Could not get an AI definition.'));
        return;
      }
      const data = await res.json();
      tok.pinyin = data.pinyin || tok.pinyin;
      tok.definitions = data.definitions || [];
      if (tooltip.dataset.i && tokens[tooltip.dataset.i] === tok) {
        tooltip.querySelector('.py').textContent = tok.pinyin;
        tooltip.querySelector('.tooltip-def-text').textContent = tok.definitions.join('; ') || 'No definition found.';
        button.remove();
      }
      return;
    }
    if (e.target.classList.contains('explain-btn')) { explain(tok.sentence); hideTooltip(); return; }
    const grade = e.target.dataset.grade;
    if (!grade) return;
    const body = { hanzi: tok.word, pinyin: tok.pinyin, definition: (tok.definitions || []).join('; ').slice(0, 512), sentence: tok.sentence || '' };
    hideTooltip();
    const res = grade === 'know'
      ? await post('/api/words/mark-known', { ...body, grade: 5 })
      : await post('/api/words/review', { ...body, grade: 2 });
    if (!res.ok) { UI.toast(await UI.detail(res, 'Could not save that word.')); return; }
    UI.toast(grade === 'know' ? `${tok.word} marked as known` : `${tok.word} added to your study words`);
    const next = words.filter((w) => w.hanzi !== tok.word);
    next.push({ hanzi: tok.word, status: grade === 'know' ? 'known' : 'learning' });
    setWords(next);
    if (prefs.pinyin === 'new') layout();
  });

  async function explain(sentence) {
    if (playing) pausePlayback();
    const sheet = UI.sheet('Explain sentence');
    const head = `<p class="explain-sentence">${esc(sentence)} ${sayButton(sentence)}</p>`;
    sheet.body.innerHTML = head + '<p class="section-desc">Asking your AI… (this can take a while on a slow computer)</p>';
    const res = await post('/api/words/explain', { sentence: sentence.slice(0, 600) });
    if (!res.ok) { sheet.body.innerHTML = head + `<p class="error">${esc(await UI.detail(res, 'Could not explain this sentence.'))}</p>`; return; }
    const data = await res.json();
    sheet.body.innerHTML = head + `<p>${esc(data.translation_en)}</p>
      ${(data.breakdown || []).map((b) => `<div class="explain-chunk"><span class="zh">${esc(b.chunk)}</span><span><span class="py">${esc(b.pinyin)}</span><br>${esc(b.meaning_en)}</span></div>`).join('')}
      ${(data.grammar || []).length ? '<h3>Grammar</h3>' + data.grammar.map((g) => `<p><strong>${esc(g.pattern)}</strong> — ${esc(g.explanation_en)}</p>`).join('') : ''}`;
  }

  // ---------- read aloud ----------
  let playing = false, current = 0, run = 0, flipTimer = null;
  const mark = (index, on) => sentences[index] && sentences[index].tokens.forEach((i) => spans[i] && spans[i].classList.toggle('speaking', on));
  function reveal(i) {
    if (paged()) { const p = pageOf(i); if (p !== page) showPage(p); }
    else {
      const r = rectOf(i), v = viewport.getBoundingClientRect();
      if (r && (r.top < v.top || r.bottom > v.bottom - 20)) viewport.scrollBy({ top: r.top - v.top - v.height * 0.25, behavior: 'smooth' });
    }
  }
  function sentenceOnScreen() {
    const first = paged() ? firstOnPage(page) : tokenAt(anchor);
    const k = sentences.findIndex((s) => s.tokens[s.tokens.length - 1] >= first);
    return Math.max(0, k);
  }
  function setPlayButton() { $('plPlay').innerHTML = `<i class="ic ic-${playing ? 'pause' : 'play'}"></i>`; $('listenBtn').classList.toggle('active', !$('player').classList.contains('hidden')); }

  async function playFrom(index) {
    const mine = ++run;
    playing = true;
    $('player').classList.remove('hidden');
    setPlayButton();
    layout();
    for (let k = index; k < sentences.length; k += 1) {
      sentences.forEach((s, i) => mark(i, false));
      current = k;
      mark(k, true);
      const ids = sentences[k].tokens;
      reveal(ids[0]);
      clearTimeout(flipTimer);
      if (paged() && pageOf(ids[ids.length - 1]) > pageOf(ids[0])) {
        // the sentence runs onto the next page: turn roughly when the voice gets there
        const split = ids.find((i) => pageOf(i) > pageOf(ids[0]));
        flipTimer = setTimeout(() => { if (mine === run) showPage(pageOf(split)); }, ((offsets[split] - offsets[ids[0]]) * 260) / Speech.rate);
      }
      let finished;
      const coming = sentences[k + 1] ? sentences[k + 1].text : '';
      try { finished = await Speech.speak(sentences[k].text, { next: coming }); }
      catch (e) { UI.toast(e.message); finished = false; }
      if (mine !== run) return;                 // paused, skipped or stopped from the controls
      if (!finished) { pausePlayback(); return; }
    }
    stopPlayback();
    UI.toast('End of ' + (story.book ? 'chapter' : 'story'));
  }
  function pausePlayback() {
    run += 1; playing = false; clearTimeout(flipTimer);
    Speech.stop();
    setPlayButton();
  }
  function stopPlayback() {
    pausePlayback();
    sentences.forEach((s, i) => mark(i, false));
    $('player').classList.add('hidden');
    setPlayButton();
    layout();
  }
  $('listenBtn').addEventListener('click', () => {
    if (!ready || !sentences.length) return;
    if (!$('player').classList.contains('hidden')) { stopPlayback(); return; }
    showTab('read');
    $('player').classList.remove('hidden');
    layout();                                    // the player takes some page height
    playFrom(sentenceOnScreen());
  });
  $('plPlay').addEventListener('click', () => {
    if (playing) { pausePlayback(); return; }
    // resume the highlighted sentence if it's still on screen, otherwise start from this page
    const ids = sentences[current] && sentences[current].tokens;
    const visible = ids && (!paged() || ids.some((i) => pageOf(i) === page));
    playFrom(visible ? current : sentenceOnScreen());
  });
  $('plPrev').addEventListener('click', () => playFrom(Math.max(0, current - 1)));
  $('plNext').addEventListener('click', () => playFrom(Math.min(sentences.length - 1, current + 1)));
  $('plStop').addEventListener('click', stopPlayback);
  $('plRate').value = String(Speech.rate);
  $('plRate').addEventListener('change', () => { Speech.rate = Number($('plRate').value); if (playing) playFrom(current); });

  // ---------- display settings ----------
  const segmented = (name, value, options) => `<div class="segmented" data-name="${name}">${options.map(([v, label]) =>
    `<button type="button" data-v="${v}" class="${String(v) === String(value) ? 'active' : ''}">${label}</button>`).join('')}</div>`;

  // A side panel that leaves the page visible, so every change can be seen as you make it. It's an
  // ordinary part of the page rather than a pop-up window.
  let panel = null;
  function closeSettings() {
    if (!panel) return;
    panel.remove();
    panel = null;
    document.body.classList.remove('panel-open');
    $('displayBtn').classList.remove('active');
    $('displayBtn').setAttribute('aria-expanded', 'false');
  }
  function openSettings() {
    if (playing) pausePlayback();
    hideTooltip();
    panel = document.createElement('aside');
    panel.className = 'mr-reading-panel';
    panel.setAttribute('aria-label', 'Reading settings');
    panel.innerHTML = `<div class="sheet-head"><h2>Reading settings</h2>
      <button type="button" class="icon-btn" data-close aria-label="Close">✕</button></div><div class="sheet-body"></div>`;
    const body = panel.querySelector('.sheet-body');
    body.innerHTML = `
      <div class="setting-row"><span>Text size <small id="sizeValue">${prefs.size} px</small></span>
        <span class="size-control">
          <button type="button" class="btn" data-size="-2" aria-label="Smaller text">A−</button>
          <input type="range" id="setSize" min="16" max="44" step="1" value="${prefs.size}" aria-label="Text size">
          <button type="button" class="btn" data-size="2" aria-label="Larger text">A+</button>
        </span></div>
      <div class="setting-row"><span>Line spacing</span>${segmented('line', prefs.line, [[1.7, 'Tight'], [2.1, 'Normal'], [2.6, 'Relaxed']])}</div>
      <div class="setting-row"><span>Font</span>${segmented('font', prefs.font, [['serif', '宋体'], ['sans', '黑体'], ['kai', '楷体']])}</div>
      <div class="setting-row"><span>Pinyin above words</span>${segmented('pinyin', prefs.pinyin, [['off', 'Off'], ['new', "Words I don't know"], ['all', 'All']])}</div>
      <div class="setting-row"><label>Underline new and learning words <input type="checkbox" class="toggle" id="setHighlight" ${prefs.highlight ? 'checked' : ''}></label></div>
      <div class="setting-row"><span>Layout</span>${segmented('layout', prefs.layout, [['pages', 'Pages'], ['scroll', 'Scroll']])}</div>
      <div class="setting-row"><span>Page turn</span>${segmented('turn', prefs.turn, [['flip', 'Flip'], ['slide', 'Slide'], ['none', 'Off']])}</div>
      <div class="setting-row"><span>Appearance</span>${segmented('appearance', Theme.mode, [['system', 'Auto'], ['light', 'Light'], ['dark', 'Dark']])}</div>
      <div id="voiceRows"></div>`;
    panel.querySelector('[data-close]').addEventListener('click', closeSettings);
    document.body.appendChild(panel);
    document.body.classList.add('panel-open');          // on wide screens the page moves over
    $('displayBtn').classList.add('active');
    $('displayBtn').setAttribute('aria-expanded', 'true');
    const refresh = () => { savePrefs(); applyStyle(); applyWordMarks(); layout(); };
    const slider = body.querySelector('#setSize');
    const setSize = (value) => {
      prefs.size = Math.max(16, Math.min(44, value));
      slider.value = prefs.size;
      body.querySelector('#sizeValue').textContent = prefs.size + ' px';
      refresh();
    };
    slider.addEventListener('input', () => setSize(Number(slider.value)));
    body.querySelectorAll('[data-size]').forEach((b) => b.addEventListener('click', () => setSize(prefs.size + Number(b.dataset.size))));
    body.querySelector('#setHighlight').addEventListener('change', (e) => { prefs.highlight = e.target.checked; refresh(); });
    body.querySelectorAll('.segmented button').forEach((b) => b.addEventListener('click', () => {
      const name = b.parentElement.dataset.name;
      b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      if (name === 'appearance') { Theme.mode = b.dataset.v; return; }
      prefs[name] = name === 'line' ? Number(b.dataset.v) : b.dataset.v;
      refresh();
    }));
    Speech.settings(body.querySelector('#voiceRows'));
  }
  $('displayBtn').addEventListener('click', () => { if (panel) closeSettings(); else openSettings(); });

  $('diffBtn').addEventListener('click', () => {
    if (!story) return;
    if (playing) pausePlayback();
    hideTooltip();
    Difficulty.open(story.title_zh, tokens, (list) => { setWords(list); layout(); });
  });

  // ---------- tabs ----------
  function showTab(name) {
    document.querySelectorAll('.tab-btn-seg').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
    hideTooltip();
    if (name !== 'read') closeSettings();
    if (name === 'read') layout(); else if (playing) pausePlayback();
  }
  document.querySelectorAll('.tab-btn-seg').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  // ---------- AI analysis and quiz ----------
  // Both are written as soon as a story is opened (unless saved already), one after the other so the
  // graphics card isn't asked for two things at once. Leaving the story cancels what isn't finished.
  const AI = {
    analysis: { status: 'analysisStatus', button: 'loadAnalysisBtn', make: 'Analyze this story with AI', writing: 'Writing the analysis…' },
    quiz: { status: 'quizStatus', button: 'loadQuizBtn', make: 'Generate comprehension quiz', writing: 'Writing the quiz…' },
  };
  const jobs = {
    analysis: { data: null, busy: false, waiting: false, error: '' },
    quiz: { data: null, busy: false, waiting: false, error: '' },
  };
  let leaving = new AbortController();

  function drawStatus(kind) {
    const job = jobs[kind], ui = AI[kind], status = $(ui.status), button = $(ui.button);
    const replacing = job.busy && !!job.data;
    status.textContent = job.busy ? `${replacing ? 'Writing a new quiz…' : ui.writing} You can keep reading.`
      : job.error || (job.waiting ? 'The quiz is written after the analysis.' : '');
    status.classList.toggle('busy', job.busy);
    status.classList.toggle('error', !job.busy && !!job.error);
    // The analysis is written once; the quiz can always be replaced.
    button.hidden = job.waiting || (job.busy && !job.data) || (kind === 'analysis' && !!job.data);
    button.disabled = job.busy;
    button.textContent = replacing ? 'Writing a new quiz…' : kind === 'quiz' && job.data ? 'New quiz' : job.error ? 'Try again' : ui.make;
  }

  function showAnalysis(data) {
    $('analysisResult').innerHTML = `
      <h3>Summary</h3><p>${esc(data.summary_en)}</p>
      <h3>Estimated level</h3><p>${esc(data.estimated_hsk_level)}</p>
      <h3>Key vocabulary</h3>
      <ul>${(data.key_vocabulary || []).map((v) => `<li><strong>${esc(v.word)}</strong> ${esc(v.pinyin)} — ${esc(v.meaning_en)} ${sayButton(v.word)}</li>`).join('')}</ul>
      <h3>Key grammar points</h3>
      <ul>${(data.key_grammar_points || []).map((g) => `<li><strong>${esc(g.pattern)}</strong> — ${esc(g.explanation_en)}</li>`).join('')}</ul>`;
  }

  function showQuiz(quiz) {
    $('quizArea').innerHTML = (quiz.questions || []).map((q, i) => `
      <div class="quiz-q">
        <p><strong>Q${i + 1}.</strong> ${esc(q.question)}</p>
        ${q.type === 'multiple_choice'
          ? (q.options || []).map((opt, oi) => `<label class="quiz-option"><input type="radio" name="q${i}" value="${oi}"> <span>${esc(opt)}</span></label>`).join('')
          : `<textarea name="q${i}" rows="2"></textarea>`}
      </div>`).join('') + '<button id="submitQuizBtn">Submit answers</button><div id="quizResults"></div>';

    $('submitQuizBtn').addEventListener('click', async () => {
      const answers = quiz.questions.map((q, i) => {
        const el = q.type === 'multiple_choice'
          ? document.querySelector(`[name="q${i}"]:checked`) : document.querySelector(`[name="q${i}"]`);
        return { question_index: i, answer: el ? el.value : '' };
      });
      const submit = $('submitQuizBtn'), results = $('quizResults');
      submit.textContent = 'Grading...'; submit.disabled = true;
      const res = await post(`/api/quiz/${storyId}/submit`, { quiz, answers });
      if (!res.ok) {
        results.innerHTML = `<p class="error">${esc(await UI.detail(res, 'Could not grade the quiz.'))}</p>`;
        submit.textContent = 'Submit answers'; submit.disabled = false;
        return;
      }
      const result = await res.json();
      submit.textContent = 'Submitted';
      results.innerHTML = `
        <h3>${result.marked === 0 ? 'Not marked' : `Score: ${Math.round(result.overall_score * 100)}%`}</h3>
        ${result.results.map((r) => `<p class="${r.ungraded ? '' : r.correct ? 'correct' : 'incorrect'}">Q${r.question_index + 1}: ${r.ungraded ? '•' : r.correct ? '✓' : '✗'} ${esc(r.feedback)}</p>`).join('')}`;
    });
  }

  function show(kind, data) {
    jobs[kind].data = data;
    jobs[kind].error = '';
    if (kind === 'analysis') showAnalysis(data); else showQuiz(data);
  }

  // Resolves true when it was written; false if it failed or the story was left.
  async function generate(kind) {
    const job = jobs[kind], signal = leaving.signal;
    if (job.busy || signal.aborted) return false;
    const fresh = kind === 'quiz' && !!job.data;
    Object.assign(job, { busy: true, waiting: false, error: '' });
    drawStatus(kind);
    try {
      const url = kind === 'analysis' ? `/api/stories/${storyId}/analyze` : `/api/quiz/${storyId}/generate${fresh ? '?new=true' : ''}`;
      const res = await fetch(url, { method: 'POST', signal });              // cancelled if you leave
      if (!res.ok) throw new Error(await UI.detail(res, 'The AI could not do that.'));
      show(kind, await res.json());
    } catch (e) {
      if (signal.aborted) return false;
      job.error = ['Failed to fetch', 'Load failed'].includes(e.message) ? "Can't reach your AI server." : e.message;
    }
    job.busy = false;
    drawStatus(kind);
    return !job.error;
  }

  async function prepareAI() {
    const signal = leaving.signal;
    const res = await fetch(`/api/stories/${storyId}/ai`).catch(() => null);
    const saved = res && res.ok ? await res.json() : null;
    if (signal.aborted) return;
    const kinds = ['analysis', 'quiz'];
    if (saved) kinds.forEach((kind) => { if (saved[kind] && !jobs[kind].data) show(kind, saved[kind]); });
    if (kinds.every((kind) => jobs[kind].data)) { kinds.forEach(drawStatus); return; }
    // Without the AI server (or Wi-Fi), say so once and leave a button to try again.
    if (!Server.configured() || !(await Server.reachable())) {
      if (signal.aborted) return;
      const reason = Server.configured() ? 'Your AI server can’t be reached right now.' : 'Connect your AI server in Settings to write this.';
      kinds.forEach((kind) => { if (!jobs[kind].data) jobs[kind].error = reason; drawStatus(kind); });
      return;
    }
    jobs.quiz.waiting = !jobs.quiz.data && !jobs.analysis.data;
    kinds.forEach(drawStatus);
    if (!jobs.analysis.data && !(await generate('analysis'))) {
      jobs.quiz.waiting = false;                  // the AI isn't answering: don't keep asking
      drawStatus('quiz');
      return;
    }
    if (!jobs.quiz.data && !signal.aborted) await generate('quiz');
  }
  $('loadAnalysisBtn').addEventListener('click', () => generate('analysis'));
  $('loadQuizBtn').addEventListener('click', () => generate('quiz'));
  window.addEventListener('pagehide', () => leaving.abort());
  // Brought back by the Back button: carry on where it stopped.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted || !ready) return;
    leaving = new AbortController();
    Object.values(jobs).forEach((job) => { job.busy = false; });
    prepareAI();
  });

  // ---------- load ----------
  applyStyle();
  async function load() {
    const wordsLoaded = fetch('/api/words').then((r) => (r.ok ? r.json() : [])).catch(() => []);
    const res = await fetch(`/api/stories/${storyId}`);
    if (!res.ok) throw new Error(await UI.detail(res, 'Could not load this story.'));
    story = await res.json();
    tokens = story.segmented;
    document.title = story.title_zh + ' — Mandarin Reader';
    $('storyTitleZh').textContent = story.title_zh;
    $('storyTitleEn').textContent = story.book ? story.book.title : (story.title_en || '');
    if (story.book) $('backLink').href = `book.html?id=${story.book.id}`;
    words = await wordsLoaded;
    statusMap = new Map(words.map((w) => [w.hanzi, w.status]));
    render();
    setWords(words);
    ready = true;

    const at = params.get('at');
    anchor = at ? 0 : Math.round((story.scroll_position || 0) * total);
    layout();
    if (at === 'end') {
      if (paged()) showPage(pageCount - 1); else viewport.scrollTop = viewport.scrollHeight;
    }
    if (at) {
      history.replaceState(null, '', `read.html?id=${storyId}`);
      // Arriving from the neighbouring chapter: finish the page turn.
      if (paged() && prefs.turn !== 'none') {
        if (at === 'end') { const shown = page; runTurn(shown, false, () => place(shown)); }
        else runTurn(null, true, () => {});
      }
    }
    queueSave();                                  // remembers this as the chapter you're on
    setTimeout(prepareAI, 800);                   // not for chapters you only pass through

    // Fonts arriving or the window changing size move the page breaks.
    if (document.fonts) {
      document.fonts.ready.then(relayout);
      document.fonts.addEventListener('loadingdone', relayout);
    }
    let resizeTimer;
    new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { hideTooltip(); layout(); }, 120); }).observe(area);
  }
  load().catch((e) => {
    $('pageLabel').textContent = '';
    text.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  });
})();
