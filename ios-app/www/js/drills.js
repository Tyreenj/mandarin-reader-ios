// Listening and speaking drills: tones, listening, dictation, speaking. Works offline with saved words.
(() => {
  const $ = (id) => document.getElementById(id);
  const isCJK = WritingPad.isCJK;
  const cjkOnly = (s) => [...String(s || '')].filter(isCJK).join('');
  const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  // Used when you haven't saved enough words of your own yet.
  const STARTER = [
    ['你好', 'nǐ hǎo', 'hello'], ['谢谢', 'xiè xie', 'thank you'], ['朋友', 'péng you', 'friend'],
    ['学习', 'xué xí', 'to study'], ['喜欢', 'xǐ huan', 'to like'], ['老师', 'lǎo shī', 'teacher'],
    ['今天', 'jīn tiān', 'today'], ['明天', 'míng tiān', 'tomorrow'], ['喝水', 'hē shuǐ', 'to drink water'],
    ['苹果', 'píng guǒ', 'apple'], ['电脑', 'diàn nǎo', 'computer'], ['天气', 'tiān qì', 'weather'],
  ].map(([hanzi, pinyin, definition]) => ({ hanzi, pinyin, definition }));
  const STARTER_SENTENCES = ['你好，很高兴认识你。', '我喜欢看中文书。', '今天天气很好。', '他每天早上喝茶。', '我们明天一起去学校。'];

  const prefs = (() => {
    const d = { count: '10', answer: 'meaning', unit: 'words', input: 'type', pinyin: true };
    try { return Object.assign(d, JSON.parse(localStorage.getItem('mr_drills') || '{}')); } catch (e) { return d; }
  })();
  const savePrefs = () => { try { localStorage.setItem('mr_drills', JSON.stringify(prefs)); } catch (e) {} };

  let allWords = [], decks = [], pool = [], usingStarter = false;
  let drill = '', questions = [], index = 0, right = 0, missed = [], answered = false, onEnter = null, say = '';
  let pad = null, recorder = null, ownRange = null;

  // ---------- setup ----------
  document.querySelectorAll('.segmented[data-pref]').forEach((group) => {
    const key = group.dataset.pref;
    group.querySelectorAll('button').forEach((b) => {
      b.type = 'button';
      b.classList.toggle('active', String(prefs[key]) === b.dataset.v);
      b.addEventListener('click', () => {
        prefs[key] = b.dataset.v; savePrefs();
        group.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      });
    });
  });

  async function init() {
    const get = async (url) => { try { const r = await fetch(url); return r.ok ? await r.json() : []; } catch (e) { return []; } };
    [allWords, decks] = await Promise.all([get('/api/words'), get('/api/decks')]);
    $('source').innerHTML = `<option value="all">All my words (${allWords.length})</option>` +
      decks.map((d) => `<option value="${d.id}">Deck: ${esc(d.name)} (${d.word_count})</option>`).join('') +
      '<option value="starter">Starter words</option>';
    const wanted = new URLSearchParams(location.search).get('deck');
    if (wanted) $('source').value = wanted;
    if (!allWords.length && !wanted) $('source').value = 'starter';
  }

  async function loadPool() {
    const source = $('source').value;
    let words = allWords;
    if (source === 'starter') words = STARTER;
    else if (source !== 'all') {
      try { const r = await fetch(`/api/decks/${source}/words`); words = r.ok ? await r.json() : []; }
      catch (e) { words = []; }
    }
    usingStarter = source === 'starter';
    if (words.length < 4 && !usingStarter) {
      usingStarter = true;
      words = words.concat(STARTER.filter((s) => !words.some((w) => w.hanzi === s.hanzi)));
      $('sourceNote').textContent = 'That set has fewer than 4 words, so starter words were added.';
    } else $('sourceNote').textContent = '';
    pool = words.filter((w) => cjkOnly(w.hanzi));
  }

  // ---------- tones ----------
  function toneOf(syllable) {
    const numbered = syllable.match(/([1-5])$/);
    if (numbered) return Number(numbered[1]);
    const marks = syllable.normalize('NFD');
    return marks.includes('̄') ? 1 : marks.includes('́') ? 2 : marks.includes('̌') ? 3 : marks.includes('̀') ? 4 : 5;
  }
  function toneQuestion(w) {
    const chars = [...cjkOnly(w.hanzi)];
    const syllables = String(w.pinyin || '').trim().split(/[\s'’·-]+/).filter(Boolean);
    if (!chars.length || chars.length > 4 || syllables.length !== chars.length) return null;
    return { word: w, chars, syllables, tones: syllables.map(toneOf) };
  }
  // Tones that sound different in natural speech (3rd + 3rd, 不 and 一): either answer is accepted.
  function accepted(q, i) {
    const ok = [q.tones[i]], next = q.tones[i + 1];
    if (q.tones[i] === 3 && next === 3) ok.push(2);
    if (q.chars[i] === '不' && next === 4) ok.push(2);
    if (q.chars[i] === '一' && next) ok.push(next === 4 ? 2 : 4);
    return ok;
  }

  // The tones to aim for when saying the word (not always the dictionary ones). First = expected.
  function spoken(q) {
    return q.tones.map((tone, i) => {
      const next = q.tones[i + 1], char = q.chars[i];
      if (char === '不' && next === 4) return [2];
      if (char === '一' && next) return next === 4 ? [2, tone] : next === 5 ? [tone, 2, 4] : [4, tone];
      if (tone === 3 && next === 3) return q.tones[i + 2] === 3 ? [2, 3] : [2];
      return [tone];
    });
  }

  // ---------- running a drill ----------
  const sentencePool = () => {
    const own = [...new Set(pool.map((w) => (w.sentence || '').trim()).filter((s) => cjkOnly(s).length >= 4 && cjkOnly(s).length <= 40))];
    return own.length >= 3 ? own : own.concat(STARTER_SENTENCES);
  };

  function buildQuestions() {
    const count = Number(prefs.count);
    if (drill === 'tones') return shuffle(pool).map(toneQuestion).filter(Boolean).slice(0, count);
    if (drill === 'listen') {
      const usable = pool.filter((w) => prefs.answer === 'hanzi' || w.definition);
      const extra = usable.length < 4 ? STARTER.filter((s) => !usable.some((w) => w.hanzi === s.hanzi)) : [];
      const all = usable.concat(extra);
      return shuffle(all).slice(0, count).map((w) => {
        const key = prefs.answer === 'hanzi' ? 'hanzi' : 'definition';
        const others = shuffle(all.filter((o) => o.hanzi !== w.hanzi && o[key] !== w[key]));
        return { word: w, key, options: shuffle([w, ...others.slice(0, 3)]) };
      });
    }
    if (prefs.unit === 'sentences') return shuffle(sentencePool()).slice(0, count).map((text) => ({ text, word: null }));
    return shuffle(pool).slice(0, count).map((w) => ({ text: w.hanzi, word: w }));
  }

  async function start(kind, again) {
    drill = kind;
    Speech.stop();
    if (!again) { await loadPool(); questions = buildQuestions(); } else questions = shuffle(again);
    if (!questions.length) { UI.toast('No suitable words in that set for this drill.'); return; }
    index = 0; right = 0; missed = [];
    $('setup').classList.add('hidden');
    $('stage').classList.remove('hidden');
    show();
  }

  function cleanup() {
    Speech.stop();
    if (pad) { pad.destroy(); pad = null; }
    if (recorder) { recorder.cancel(); recorder = null; }
    onEnter = null;
  }

  function show() {
    cleanup();
    if (index >= questions.length) { summary(); return; }
    answered = false;
    $('progress').textContent = `Question ${index + 1} of ${questions.length}`;
    $('score').textContent = `${right} correct`;
    ({ tones: showTones, listen: showListen, dictation: showDictation, speaking: showSpeaking })[drill](questions[index]);
  }

  const audioButtons = () => `<button type="button" class="big-say" id="playBtn" aria-label="Play"><i class="ic ic-speaker"></i></button>
    <div style="margin-top:8px"><button type="button" class="say-btn" id="slowBtn"><i class="ic ic-slow"></i>Slower</button></div>`;
  function wireAudio(text) {
    say = text;
    $('playBtn').onclick = () => Speech.say(say);
    $('slowBtn').onclick = () => Speech.say(say, { rate: 0.55 });
    Speech.say(text);
  }

  function result(correct, html, item) {
    if (answered) return;
    answered = true;
    if (correct) right += 1; else missed.push(item);
    $('score').textContent = `${right} correct`;
    const box = $('feedback');
    box.innerHTML = `<p class="${correct ? 'correct' : 'incorrect'}">${correct ? '✓ Correct' : '✗ Not quite'}</p>${html}
      <button type="button" class="btn btn-primary" id="nextBtn">${index === questions.length - 1 ? 'See results' : 'Next →'}</button>`;
    onEnter = () => { index += 1; show(); };
    $('nextBtn').onclick = onEnter;
  }

  const answerLine = (w) => w
    ? `<p><span class="drill-prompt" style="font-size:30px">${esc(w.hanzi)}</span><br><span class="py">${esc(w.pinyin)}</span> ${esc(w.definition)}</p>` : '';

  function showTones(q) {
    const names = ['ˉ', 'ˊ', 'ˇ', 'ˋ', '·'];
    $('card').innerHTML = `${audioButtons()}
      <div style="margin-top:16px">${q.chars.map((c, i) => `
        <div class="tone-row" data-i="${i}"><span class="syl">${q.chars.length > 1 ? i + 1 : ''}</span>
          ${names.map((mark, t) => `<button type="button" data-t="${t + 1}" aria-label="${t === 4 ? 'neutral tone' : 'tone ' + (t + 1)}">${mark}<small>${t === 4 ? 'neutral' : t + 1}</small></button>`).join('')}
        </div>`).join('')}</div>
      <p class="section-desc">Pick the dictionary tone for each syllable. Natural speech changes some (two 3rd tones sound like 2nd + 3rd) — either is accepted.</p>
      <div class="drill-feedback" id="feedback"><button type="button" class="btn btn-primary" id="checkBtn">Check</button></div>`;
    const picks = q.tones.map(() => 0);
    $('card').querySelectorAll('.tone-row button').forEach((b) => b.addEventListener('click', () => {
      if (answered) return;
      const row = b.parentElement;
      picks[row.dataset.i] = Number(b.dataset.t);
      row.querySelectorAll('button').forEach((x) => x.classList.toggle('picked', x === b));
    }));
    onEnter = () => {
      if (picks.includes(0)) { UI.toast('Pick a tone for every syllable.'); return; }
      let correct = true;
      $('card').querySelectorAll('.tone-row').forEach((row, i) => {
        const ok = accepted(q, i).includes(picks[i]);
        if (!ok) correct = false;
        row.querySelector('.syl').textContent = q.chars[i];
        row.querySelectorAll('button').forEach((b) => {
          b.classList.remove('picked');
          if (Number(b.dataset.t) === q.tones[i]) b.classList.add('right');
          else if (Number(b.dataset.t) === picks[i]) b.classList.add(ok ? 'right' : 'wrong');
        });
      });
      result(correct, answerLine(q.word), q);
    };
    $('checkBtn').onclick = () => onEnter();
    wireAudio(q.word.hanzi);
  }

  function showListen(q) {
    $('card').innerHTML = `${audioButtons()}
      <div class="choice-grid">${q.options.map((o, i) => `<button type="button" data-i="${i}" ${q.key === 'hanzi' ? 'style="font-family:var(--font-zh);font-size:26px"' : ''}>${esc(o[q.key])}</button>`).join('')}</div>
      <div class="drill-feedback" id="feedback"></div>`;
    const buttons = [...$('card').querySelectorAll('.choice-grid button')];
    buttons.forEach((b) => b.addEventListener('click', () => {
      if (answered) return;
      const chosen = q.options[b.dataset.i];
      const correct = chosen.hanzi === q.word.hanzi;
      buttons.forEach((x) => { if (q.options[x.dataset.i].hanzi === q.word.hanzi) x.classList.add('right'); });
      if (!correct) b.classList.add('wrong');
      result(correct, answerLine(q.word), q);
    }));
    wireAudio(q.word.hanzi);
  }

  // Which characters of the target were matched (longest common subsequence).
  function matched(target, typed) {
    const a = [...target], b = [...typed];
    const t = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
      t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
    const hit = new Set();
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
      if (a[i] === b[j]) { hit.add(i); i++; j++; } else if (t[i + 1][j] >= t[i][j + 1]) i++; else j++;
    }
    return hit;
  }
  const marked = (target, typed) => {
    const hit = matched(target, typed);
    return `<div class="char-diff">${[...target].map((c, i) => `<span class="${hit.has(i) ? '' : 'miss'}">${esc(c)}</span>`).join('')}</div>`;
  };

  async function showDictation(q) {
    const handwrite = prefs.input === 'write' && q.word && cjkOnly(q.text).length <= 6;
    $('card').innerHTML = `${audioButtons()}
      <div id="answerArea">${handwrite ? '<div id="padArea"><p class="section-desc">Loading strokes…</p></div>'
        : '<input type="text" class="dictation-input" id="typed" placeholder="打字…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done">'}</div>
      <div class="drill-feedback" id="feedback">${handwrite
        ? '<div class="btn-row" style="justify-content:center"><button type="button" class="btn" id="hintBtn"><i class="ic ic-hint"></i>Hint</button><button type="button" class="btn" id="revealBtn">Show answer</button></div>'
        : '<button type="button" class="btn btn-primary" id="checkBtn">Check</button>'}</div>`;
    const explain = () => q.word ? answerLine(q.word) : `<p class="drill-prompt sentence">${esc(q.text)}</p>`;
    wireAudio(q.text);
    if (!handwrite) {
      const input = $('typed');
      onEnter = () => {
        const typed = cjkOnly(input.value), target = cjkOnly(q.text);
        if (!typed) { UI.toast('Type what you heard (characters).'); return; }
        input.disabled = true;
        result(typed === target, (typed === target ? '' : marked(target, typed)) + explain(), q);
      };
      $('checkBtn').onclick = () => onEnter();
      input.focus({ preventScroll: true });
      return;
    }
    const mine = index;
    try {
      const created = await WritingPad.create($('padArea'), q.text, (r) => {
        const clean = !r.hints && r.mistakes <= r.length;
        result(clean, `<p>${r.mistakes} stroke mistake${r.mistakes === 1 ? '' : 's'}${r.hints ? `, ${r.hints} hint(s)` : ''}</p>${explain()}`, q);
      });
      if (mine !== index || answered) { created.destroy(); return; }
      pad = created;
      $('hintBtn').onclick = () => pad.hint();
      $('revealBtn').onclick = () => { pad.destroy(); $('answerArea').innerHTML = ''; result(false, explain(), q); };
    } catch (e) {
      if (mine !== index) return;
      UI.toast("Stroke data isn't available for this word — type it instead.");
      prefs.input = 'type'; showDictation(q); prefs.input = 'write';
    }
  }

  // ---------- speaking ----------
  const plugin = () => (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpeechRecognition) || null;
  const WebRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

  const NEEDS_NET = 'Speech recognition needs the internet here. “Check my tones” works without it.';
  // Each returns {stop(), cancel(), done: Promise<string[]>}.
  async function listenNative() {
    const sr = plugin();
    const { available } = await sr.available();
    if (!available) throw new Error('Speech recognition is not available on this device.');
    const permission = await sr.requestPermissions();
    if (permission.speechRecognition !== 'granted') throw new Error('Allow microphone and speech recognition for this app in iPad Settings.');
    let matches = [], finish;
    const done = new Promise((resolve) => { finish = resolve; });
    await sr.removeAllListeners();
    await sr.addListener('partialResults', (data) => { if (data.matches && data.matches.length) matches = data.matches; });
    await sr.start({ language: 'zh-CN', maxResults: 5, partialResults: true, popup: false });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      try { await sr.stop(); } catch (e) {}
      setTimeout(() => finish(matches), 900);      // let the final result arrive
    };
    return { stop, cancel: stop, done };
  }
  function listenWeb() {
    const rec = new WebRecognition();
    rec.lang = 'zh-CN'; rec.maxAlternatives = 5; rec.interimResults = false; rec.continuous = false;
    const done = new Promise((resolve, reject) => {
      let matches = [];
      rec.onresult = (e) => { matches = [...e.results[0]].map((a) => a.transcript); };
      rec.onerror = (e) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        reject(new Error(e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'Microphone or speech recognition is blocked.'
          : e.error === 'network' ? NEEDS_NET : 'Speech recognition failed (' + e.error + ').'));
      };
      rec.onend = () => resolve(matches);
    });
    rec.start();
    return { stop: () => rec.stop(), cancel: () => rec.abort(), done };
  }

  const recognitionAvailable = () => !!(plugin() || WebRecognition);
  const recordingAvailable = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);

  async function record() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const media = new MediaRecorder(stream);
    const chunks = [];
    media.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((resolve) => {
      media.onstop = () => { stream.getTracks().forEach((t) => t.stop()); resolve(new Blob(chunks, { type: media.mimeType })); };
    });
    media.start();
    const stop = () => { if (media.state !== 'inactive') media.stop(); };
    return { stop, cancel: stop, done };
  }

  async function compareSpeech(target, matches) {
    const want = cjkOnly(target);
    const exact = matches.find((m) => cjkOnly(m) === want);
    if (exact) return { correct: true, heard: exact, note: '' };
    const heard = matches[0] || '';
    try {
      // Same sounds written with different characters still count (recognition picks the characters).
      const res = await fetch('/api/words/pinyin', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts: [want, ...matches.slice(0, 5).map(cjkOnly)] }),
      });
      if (res.ok) {
        const plain = (p) => p.normalize('NFD').replace(/[̀́̄̌]/g, '').replace(/\s/g, '');
        const [goal, ...others] = (await res.json()).pinyin.map(plain);
        const at = others.indexOf(goal);
        if (at >= 0) return { correct: true, heard: matches[at], note: 'Same sounds, different characters. Tones are not checked.' };
      }
    } catch (e) {}
    return { correct: false, heard, note: '' };
  }

  // ---------- tone check ----------
  const voiceRange = () => {
    try { const r = JSON.parse(localStorage.getItem('mr_voice_range')); return r && r.high > r.low ? r : null; } catch (e) { return null; }
  };
  const TIPS = {
    1: 'Keep it high and level.',
    2: 'Start in the middle and rise, as when asking “what?”.',
    3: 'Go down low and stay there. It only rises again when the word ends on it.',
    4: 'Start high and drop sharply.',
  };
  // Your pitch (solid) over the shape to aim for (dashed). The faint lines are your voice's range.
  function chart(yours, target) {
    const line = (values) => values.map((v, i) => `${(5 + (i * 90) / (values.length - 1)).toFixed(1)},${(64 - Math.min(6, Math.max(0, v)) * 10).toFixed(1)}`).join(' ');
    return `<svg viewBox="0 0 100 68" role="img" aria-label="Your pitch compared with the tone">
      <path class="edge" d="M2 14H98M2 54H98"/>
      ${target ? `<polyline class="aim" points="${line(target)}"/>` : ''}
      ${yours ? `<polyline class="yours" points="${line(yours)}"/>` : ''}</svg>`;
  }
  function toneCards(word, aims, syllables) {
    return syllables.map((s, i) => {
      const aim = aims[i][0];
      const label = {
        good: `✓ Tone ${s.heard}`,
        wrong: `✗ Sounded like tone ${s.heard}`,
        unsure: `? Not clearly tone ${aim}`,
        unheard: '? Couldn’t hear it',
        skip: 'Neutral: not checked',
      }[s.verdict];
      const changed = aim !== word.tones[i] ? `<small>Here it’s said as tone ${aim}.</small>` : '';
      const tip = s.verdict === 'wrong' || s.verdict === 'unsure' ? `<small>${TIPS[aim]}</small>` : '';
      return `<div class="tone-card ${s.verdict}"><div class="hz">${esc(word.chars[i])}</div><div class="py">${esc(word.syllables[i])}</div>
        ${chart(s.values, s.target)}<b>${label}</b>${changed}${tip}</div>`;
    }).join('');
  }

  const MIC = '<i class="ic ic-mic"></i>Speak';
  const TONES = '<i class="ic ic-tone"></i>Check my tones';
  const SETUP = '<i class="ic ic-mic"></i>Record mā má mǎ mà';
  const REC = '<i class="ic ic-record"></i>Record and compare';

  function showSpeaking(q) {
    const canRecognise = recognitionAvailable(), canRecord = recordingAvailable();
    const pinyin = q.word ? q.word.pinyin : '';
    // Tone checking needs a short word whose pinyin gives a tone for every character.
    const word = q.word && toneQuestion(q.word);
    const canCheck = !!word && ToneCheck.canRecord() && word.tones.some((t) => t !== 5);
    $('card').innerHTML = `
      <div class="drill-prompt ${q.word ? '' : 'sentence'}">${esc(q.text)}</div>
      ${q.word ? `<div class="py ${prefs.pinyin ? '' : 'hidden'}" id="pinyinLine">${esc(pinyin)}</div>
        <div class="section-desc">${esc(q.word.definition)}</div>
        <label class="check-row" style="justify-content:center"><input type="checkbox" class="toggle" id="showPinyin" ${prefs.pinyin ? 'checked' : ''}> Show pinyin</label>` : ''}
      <div class="btn-row" style="justify-content:center;margin-top:16px">
        ${sayButton(q.text, 'Listen')}
        ${canCheck ? `<button type="button" class="mic-btn" id="toneBtn">${TONES}</button>` : ''}
        ${canRecognise ? `<button type="button" class="mic-btn" id="micBtn">${MIC}</button>` : ''}
        ${canRecord && !plugin() && !canCheck ? `<button type="button" class="mic-btn" id="recBtn">${REC}</button>` : ''}
      </div>
      <p class="section-desc" style="margin-top:12px">${[
        canCheck ? '<b>Check my tones</b> measures the pitch of your voice, on this device.'
          : word ? '' : 'Tones are checked on words of up to 4 characters, not whole sentences.',
        canRecognise ? '<b>Speak</b> checks which words were heard, not the tones.'
          : canCheck ? '' : canRecord ? 'This browser has no speech recognition. Record yourself and compare with the model.'
            : 'The microphone needs the installed app, or the preview opened on this computer (localhost). Say it aloud, then grade yourself.',
      ].join(' ')}</p>
      <div id="toneResult" aria-live="polite"></div>
      <div id="playback"></div>
      <div class="drill-feedback" id="feedback"></div>
      <div class="btn-row" id="selfGrade" style="justify-content:center">
        <button type="button" class="btn" id="goodBtn">I said it well</button>
        <button type="button" class="btn" id="badBtn">Needs work</button>
      </div>`;
    const toggle = $('showPinyin');
    if (toggle) toggle.onchange = () => { prefs.pinyin = toggle.checked; savePrefs(); $('pinyinLine').classList.toggle('hidden', !toggle.checked); };
    const explain = () => (q.word ? answerLine(q.word) : '');
    const done = (correct, html) => { $('selfGrade').classList.add('hidden'); result(correct, html + explain(), q); };
    $('goodBtn').onclick = () => done(true, '');
    $('badBtn').onclick = () => done(false, '');

    // A button that starts on the first tap and stops on the second.
    // "again": still usable after the question has been answered.
    function capture(button, label, begin, finished, again) {
      if (!button) return;
      let session = null, starting = false;
      button.onclick = async () => {
        if (session) { session.stop(); return; }
        if (starting || (answered && !again)) return;
        starting = true;
        Speech.stop();
        if (recorder) { recorder.cancel(); recorder = null; }     // only one recording at a time
        const mine = index;
        try {
          const created = await begin();
          if (!created) return;
          if (mine !== index) { created.cancel(); return; }
          session = recorder = created;
          button.classList.add('recording');
          button.innerHTML = '<i class="ic ic-stop"></i>Stop';
          const limit = setTimeout(() => created.stop(), 15000);
          const value = await created.done.finally(() => clearTimeout(limit));
          if (mine === index && recorder === created) await finished(value);
        } catch (e) {
          if (mine === index) UI.toast(e.name === 'NotAllowedError' ? 'Microphone permission was refused.'
            : navigator.onLine === false && button.id === 'micBtn' ? NEEDS_NET : e.message);
        } finally {
          starting = false; session = null;
          if (button.isConnected) { button.classList.remove('recording'); button.innerHTML = label; }
        }
      };
    }
    capture($('micBtn'), MIC, async () => (plugin() ? listenNative() : listenWeb()), async (matches) => {
      if (!matches.length) { UI.toast(navigator.onLine === false ? NEEDS_NET : "Didn't catch anything — try again a little louder."); return; }
      const r = await compareSpeech(q.text, matches);
      if (r.correct) done(true, `<p>Heard: <span class="drill-prompt sentence">${esc(r.heard)}</span></p>${r.note ? `<p class="section-desc">${r.note}</p>` : ''}`);
      else done(false, `<p>Heard: ${esc(r.heard)}</p>${marked(cjkOnly(q.text), cjkOnly(r.heard))}`);
    });
    const playBack = (blob, autoplay) => {
      $('playback').innerHTML = `<p class="section-desc">Your recording, to compare with “Listen”.</p><audio controls ${autoplay ? 'autoplay' : ''}></audio>`;
      $('playback').querySelector('audio').src = URL.createObjectURL(blob);
    };
    capture($('recBtn'), REC, record, (blob) => playBack(blob, true));
    if (!canCheck) return;

    // The first time, the checker needs to know how high and low your voice goes.
    function setUpVoice() {
      $('toneResult').innerHTML = `<div class="voice-setup"><p><b>First, let it hear your voice.</b> Tap the button, say
        <span class="py">mā, má, mǎ, mà</span> (妈 麻 马 骂) in your normal voice, then tap Stop.</p>
        <div class="btn-row" style="justify-content:center">${sayButton('妈，麻，马，骂', 'Hear it')}
        <button type="button" class="mic-btn" id="setupBtn">${SETUP}</button></div></div>`;
      $('playback').innerHTML = '';
      capture($('setupBtn'), SETUP, ToneCheck.record, (audio) => {
        if (!audio) return;
        const measured = ToneCheck.measureRange(audio.samples, audio.rate);
        if (measured.problem) { UI.toast(measured.problem); return; }
        try { localStorage.setItem('mr_voice_range', JSON.stringify(measured.range)); } catch (e) {}
        ownRange = measured.range;
        $('toneResult').innerHTML = `<p class="correct">Voice saved. Now tap “Check my tones” and say the word.</p>${
          measured.measured < 5 ? '<p class="section-desc">Your high and low sounded close together. If results seem off, set up again and exaggerate the four tones.</p>' : ''}
          <button type="button" class="say-btn" id="redoVoice"><i class="ic ic-mic"></i>Set up my voice again</button>`;
        $('redoVoice').onclick = setUpVoice;
      }, true);
    }
    capture($('toneBtn'), TONES, async () => {
      if (ownRange || voiceRange()) return ToneCheck.record();
      setUpVoice();
      return null;
    }, (audio) => {
      if (!audio) return;
      const aims = spoken(word);
      const checked = ToneCheck.analyse(audio.samples, audio.rate, aims, ownRange || voiceRange());
      playBack(audio.blob, false);
      const redo = '<button type="button" class="say-btn" id="redoVoice"><i class="ic ic-mic"></i>Set up my voice again</button>';
      if (checked.problem) {
        $('toneResult').innerHTML = `<p class="incorrect">${esc(checked.problem)}</p>${redo}`;
        $('redoVoice').onclick = setUpVoice;
        return;
      }
      const passed = checked.syllables.every((s) => s.verdict === 'good' || s.verdict === 'skip');
      $('toneResult').innerHTML = `<div class="tone-cards">${toneCards(word, aims, checked.syllables)}</div>
        <p class="section-desc">Solid line: your voice. Dashed: the shape to aim for. This is an estimate, so trust your ears too.
        ${passed ? '' : 'Tap “Check my tones” to try again.'}</p>${redo}`;
      $('redoVoice').onclick = setUpVoice;
      if (passed) done(true, '<p>All tones matched.</p>');
    }, true);
  }

  // ---------- results ----------
  function summary() {
    cleanup();
    $('progress').textContent = 'Finished';
    $('score').textContent = '';
    const total = questions.length;
    $('card').innerHTML = `<div class="diff-headline">${right} / ${total}</div>
      <p>${right === total ? 'All correct — great work!' : 'Here is what to practise:'}</p>
      <ul class="pick-list">${missed.map((q) => {
        const hanzi = q.word ? q.word.hanzi : q.text;
        return `<li><label><span class="zh">${esc(hanzi)}</span><span class="info">${q.word ? `<b>${esc(q.word.pinyin)}</b>${esc(q.word.definition)}` : ''}</span>${sayButton(hanzi)}</label></li>`;
      }).join('')}</ul>
      <div class="btn-row" style="justify-content:center">
        ${missed.length ? '<button type="button" class="btn btn-primary" id="againBtn">Practise the missed ones</button>' : ''}
        <button type="button" class="btn" id="backBtn">Choose another drill</button>
      </div>`;
    const retry = [...missed];
    if ($('againBtn')) $('againBtn').onclick = () => start(drill, retry);
    $('backBtn').onclick = quit;
  }
  function quit() {
    cleanup();
    index = questions.length;
    $('stage').classList.add('hidden');
    $('setup').classList.remove('hidden');
  }

  document.querySelectorAll('[data-drill]').forEach((b) => b.addEventListener('click', () => start(b.dataset.drill)));
  $('quitBtn').addEventListener('click', quit);
  document.addEventListener('keydown', (e) => {
    if ($('stage').classList.contains('hidden') || e.metaKey || e.ctrlKey || e.altKey) return;
    const typing = e.target.matches && e.target.matches('input[type="text"], textarea, select');
    if (e.key === 'Enter' && !(e.target.closest && e.target.closest('button'))) { if (onEnter) { e.preventDefault(); onEnter(); } }
    else if (!typing && e.key.toLowerCase() === 'r' && $('playBtn')) Speech.say(say);
    else if (!typing && ['1', '2', '3', '4'].includes(e.key) && drill === 'listen') {
      const b = $('card').querySelectorAll('.choice-grid button')[Number(e.key) - 1];
      if (b) b.click();
    }
  });

  init();
})();
