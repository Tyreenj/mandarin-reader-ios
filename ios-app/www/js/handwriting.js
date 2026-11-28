// A small "write this word from memory" pad used by review cards and dictation.
// (The Write page has its own, fuller practice mode in writing.js.)
(function () {
  const isCJK = (ch) => /[㐀-䶿一-鿿]/.test(ch);
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const pencilOnly = () => { try { return JSON.parse(localStorage.getItem('mr_pencil_only')); } catch (e) { return null; } };

  async function loadChar(ch) {
    const res = await fetch('/api/hanzi/' + encodeURIComponent(ch));
    if (!res.ok) throw new Error('No stroke data for ' + ch);
    return res.json();
  }

  // iOS reports touch.touchType === 'stylus' for the Pencil: once seen, ignore fingers and palms.
  function guardPencil(board) {
    ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) => {
      board.addEventListener(type, (e) => {
        const t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        if (t.touchType === 'stylus') {
          if (type === 'touchstart' && pencilOnly() === null) {
            try { localStorage.setItem('mr_pencil_only', 'true'); } catch (err) {}
            if (window.UI) UI.toast('Apple Pencil detected — finger touches on the board are now ignored.');
          }
        } else if (t.touchType === 'direct' && pencilOnly()) { e.stopPropagation(); e.preventDefault(); }
      }, { capture: true, passive: false });
    });
  }

  // Rejects if stroke data isn't available. onDone({mistakes, hints, length}) after the last character.
  async function create(container, word, onDone) {
    const chars = [...word].filter(isCJK);
    if (!chars.length) throw new Error('Nothing to write');
    const data = await Promise.all(chars.map(loadChar));

    container.innerHTML = `
      <div class="pad-wrap">
        <div class="pad-slots">${chars.map(() => '<span></span>').join('')}</div>
        <div class="w-board">
          <svg class="w-grid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <line x1="0" y1="50" x2="100" y2="50"/><line x1="50" y1="0" x2="50" y2="100"/>
            <line x1="0" y1="0" x2="100" y2="100"/><line x1="100" y1="0" x2="0" y2="100"/>
          </svg>
          <div class="w-host"></div><svg class="w-nums"></svg>
        </div>
        <div class="pad-msg">Write it from memory, stroke by stroke.</div>
      </div>`;
    const board = container.querySelector('.w-board'), host = container.querySelector('.w-host');
    const overlay = container.querySelector('.w-nums'), msg = container.querySelector('.pad-msg');
    const slots = [...container.querySelectorAll('.pad-slots span')];
    const space = container.clientWidth || window.innerWidth - 90;
    const size = Math.floor(Math.max(220, Math.min(space - 4, window.innerHeight * 0.42, 400)));
    const padding = Math.round(size * 0.06);
    board.style.width = board.style.height = size + 'px';
    overlay.setAttribute('width', size); overlay.setAttribute('height', size);
    guardPencil(board);

    let index = 0, nextStroke = 0, mistakes = 0, charMistakes = 0, hints = 0, writer = null, finished = false;

    function start() {
      nextStroke = 0; charMistakes = 0;
      slots.forEach((s, i) => s.classList.toggle('now', i === index));
      host.innerHTML = ''; overlay.innerHTML = '';
      writer = HanziWriter.create(host, chars[index], {
        width: size, height: size, padding,
        charDataLoader: (c, ok) => ok(data[index]),
        showOutline: false, showCharacter: false,
        strokeColor: css('--ink'), outlineColor: css('--hairline'), highlightColor: css('--jade'),
        drawingColor: css('--seal'), drawingWidth: Math.max(6, Math.round(size / 45)),
      });
      writer.quiz({
        leniency: 1.2, showHintAfterMisses: 3, highlightOnComplete: true,
        onCorrectStroke: (d) => {
          nextStroke = d.strokeNum + 1;
          msg.textContent = d.strokesRemaining ? `Stroke ${d.strokeNum + 1} ✓` : '';
        },
        onMistake: (d) => { mistakes += 1; charMistakes += 1; msg.textContent = `Not quite — try stroke ${d.strokeNum + 1} again.`; },
        onComplete: () => {
          const slot = slots[index];
          slot.textContent = chars[index];
          slot.className = charMistakes ? 'bad' : 'ok';
          index += 1;
          if (index < chars.length) setTimeout(() => { if (!finished) start(); }, 650);
          else { finished = true; msg.textContent = ''; onDone({ mistakes, hints, length: chars.length }); }
        },
      });
    }

    // Briefly show the next stroke.
    function hint() {
      const d = data[index];
      if (finished || !d || nextStroke >= d.strokes.length) return;
      hints += 1;
      const t = HanziWriter.getScalingTransform(size, size, padding);
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('transform', `translate(${t.x}, ${size - t.y}) scale(${t.scale}, ${-t.scale})`);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d.strokes[nextStroke]);
      path.setAttribute('fill', css('--amber'));
      path.setAttribute('opacity', '0.75');
      g.appendChild(path);
      overlay.appendChild(g);
      setTimeout(() => g.remove(), 1400);
    }

    function destroy() { finished = true; if (writer) { try { writer.cancelQuiz(); } catch (e) {} } }

    start();
    return { hint, destroy };
  }

  // Review grade (0–5, as used by the scheduler) suggested by how the writing went.
  // Perfect = Easy; a slip or so per character = Hard (shorter gaps from then on);
  // anything more, or needing a hint = back again tomorrow.
  function suggestGrade({ mistakes, hints, length }) {
    if (!mistakes && !hints) return 5;
    if (!hints && mistakes <= length) return 3;
    return 1;
  }

  window.WritingPad = { create, loadChar, suggestGrade, isCJK };
})();
