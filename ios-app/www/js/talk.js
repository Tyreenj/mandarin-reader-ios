// Spoken conversation with 小明. The microphone stays open: start talking at any time and the app
// stops speaking, listens, and answers what you said. Your server writes the reply and your voice
// computer hears and speaks it (/api/voice/turn).
(() => {
  const $ = (id) => document.getElementById(id);
  const MAX_SECONDS = 29;           // speech recognition reads half a minute at most

  const prefs = (() => {
    const defaults = { level: 'HSK2', topic: '', pinyin: true, interrupt: true, pause: 1000, opens: true };
    try { return Object.assign(defaults, JSON.parse(localStorage.getItem('mr_talk') || '{}')); }
    catch (e) { return defaults; }
  })();
  const savePrefs = () => { try { localStorage.setItem('mr_talk', JSON.stringify(prefs)); } catch (e) {} };

  let call = null;          // everything belonging to the conversation that is open
  let history = [];         // {role:'user', text} and {role:'assistant', turn}

  const status = (text, bad) => { $('talkStatus').textContent = text; $('talkStatus').classList.toggle('error', !!bad); };
  const scroll = () => { $('talkWindow').scrollTop = $('talkWindow').scrollHeight; };

  // ---------- transcript ----------
  let dictionary = null;
  const loadPinyin = () => dictionary || (dictionary = Dict.loadMeanings().catch(() => { dictionary = null; }));
  function pinyinInto(element, text) {
    Promise.resolve(loadPinyin()).then(() => {
      try { element.textContent = Dict.wordPinyin(text); scroll(); } catch (e) {}
    });
  }
  function bubble(role) {
    const el = document.createElement('div');
    el.className = `chat-bubble chat-${role}`;
    $('talkWindow').appendChild(el);
    return el;
  }
  function line(parent, text) {
    const wrap = document.createElement('span');
    wrap.className = 'talk-line';
    const zh = document.createElement('span'), py = document.createElement('span');
    zh.className = 'chat-zh'; zh.textContent = text;
    py.className = 'chat-pinyin';
    wrap.append(zh, py);
    parent.appendChild(wrap);
    pinyinInto(py, text);
    scroll();
    return wrap;
  }
  function addTranslate(turn) {
    if (!turn.bubble || turn.translate || !turn.sentences.length) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'say-btn';
    button.textContent = 'Translate';
    turn.translate = button;
    button.addEventListener('click', async () => {
      button.disabled = true; button.textContent = 'Translating…';
      const res = await fetch('/api/words/explain', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sentence: turn.sentences.map((s) => s.text).join('').slice(0, 600) }),
      });
      if (!res.ok) { button.disabled = false; button.textContent = await UI.detail(res, 'Could not translate.'); return; }
      const english = document.createElement('span');
      english.className = 'chat-en';
      english.textContent = (await res.json()).translation_en || '';
      button.replaceWith(english);
      scroll();
    });
    turn.bubble.appendChild(button);
  }

  // ---------- playing the reply ----------
  function createPlayer(context, drained) {
    const playing = new Set();
    let next = 0;
    return {
      add(sentence, samples, rate) {
        const buffer = context.createBuffer(1, samples.length, rate), data = buffer.getChannelData(0);
        for (let i = 0; i < samples.length; i++) data[i] = samples[i] / 32768;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const at = Math.max(context.currentTime + 0.06, next);
        source.start(at);
        next = at + buffer.duration;
        if (sentence.startAt === null) sentence.startAt = at;
        playing.add(source);
        source.onended = () => { playing.delete(source); if (!playing.size) drained(); };
      },
      busy: () => playing.size > 0,
      audible: () => playing.size > 0 && context.state === 'running',
      time: () => context.currentTime,
      // Asked even if it looks paused already: a resume may still be on its way.
      pause() { if (context.state !== 'closed') context.suspend().catch(() => {}); },
      resume() { if (context.state !== 'closed') context.resume().catch(() => {}); },
      stop() {
        playing.forEach((s) => { s.onended = null; try { s.stop(); } catch (e) {} });
        playing.clear();
        next = 0;
        this.resume();
      },
    };
  }

  // ---------- turns ----------
  const newTurn = (samples) => ({ controller: new AbortController(), samples, sentences: [], done: false, bubble: null, said: null });

  // What of a reply you have actually heard.
  function heardText(turn) {
    if (turn.said !== null) return turn.said;
    const heard = turn.sentences.filter((s) => s.silent || (s.startAt !== null && s.startAt <= call.player.time()));
    const text = heard.map((s) => s.text).join('');
    const complete = turn.done && heard.length === turn.sentences.length && !call.player.busy();
    return text && !complete ? text + '……' : text;
  }
  const historyNow = () => history.map((m) => (m.turn ? { role: m.role, text: heardText(m.turn) } : m))
    .filter((m) => m.text).slice(-16).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }));

  // Ends the reply where it is: what wasn't heard is greyed out and forgotten.
  function cutReply() {
    const turn = call && call.reply;
    if (!turn) return;
    turn.said = heardText(turn);
    turn.sentences.forEach((s) => {
      if (!s.silent && (s.startAt === null || s.startAt > call.player.time())) s.element.classList.add('unheard');
    });
    call.reply = null;
    turn.controller.abort();
    call.player.stop();
    addTranslate(turn);
  }

  function update() {
    if (!call) return;
    let state = 'listening';
    if (call.userTalking) state = 'hearing';
    else if (call.pending) state = 'thinking';
    // Once it has started, a short wait for the next sentence still counts as speaking.
    else if (call.reply) state = call.player.busy() || call.reply.sentences.some((s) => s.startAt !== null) ? 'speaking' : 'thinking';
    $('talk').dataset.state = state;
    $('stopBtn').disabled = !call.reply && !call.pending;
    if (call.problem) { status(call.problem, true); return; }
    status({
      listening: call.muted ? 'Microphone off.' : 'Listening… just talk.',
      hearing: 'I hear you…',
      thinking: '小明 is thinking…',
      speaking: prefs.interrupt && !call.muted ? '小明 is speaking. Talk to interrupt.' : '小明 is speaking. Tap Stop to interrupt.',
    }[state]);
  }
  // A paused reply carries on only if what interrupted it turned out to be nothing.
  function maybeResume() { if (call && !call.pending && !call.userTalking) call.player.resume(); }

  function drained() {
    const turn = call && call.reply;
    if (turn && turn.done) {
      turn.said = turn.sentences.map((s) => s.text).join('');
      call.reply = null;
      addTranslate(turn);
    }
    update();
  }

  // Sends what you said (or nothing, for 小明 to open) and plays what comes back.
  function send(samples) {
    const mine = call;
    // Still waiting to hear back about the last thing said: you hadn't finished, so send both together.
    if (mine.pending) {
      mine.pending.controller.abort();
      if (samples && mine.pending.samples) {
        const joined = new Float32Array(mine.pending.samples.length + samples.length);
        joined.set(mine.pending.samples); joined.set(samples, mine.pending.samples.length);
        samples = joined.slice(-MAX_SECONDS * 16000);
      }
      mine.pending = null;
    }
    const turn = newTurn(samples);
    const before = historyNow();
    if (samples) mine.pending = turn;
    else { mine.reply = turn; history.push({ role: 'assistant', turn }); }
    mine.problem = '';
    update();
    run(mine, turn, before);
  }

  async function run(mine, turn, before) {
    try {
      const res = await fetch('/api/voice/turn', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: turn.controller.signal,
        body: JSON.stringify({ session: mine.session, level: prefs.level, topic: prefs.topic, history: before,
          audio: turn.samples ? Vad.wavBase64(turn.samples, 16000) : null }),
      });
      if (!res.ok) throw new Error(await UI.detail(res, 'Your server could not answer.'));
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let waiting = '', ended = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        waiting += decoder.decode(value, { stream: true });
        const lines = waiting.split('\n');
        waiting = lines.pop();
        for (const text of lines) {
          if (!text.trim() || call !== mine) continue;
          const event = JSON.parse(text);
          if (['done', 'nothing', 'error'].includes(event.type)) ended = true;
          handle(turn, event);
        }
      }
      if (!ended && !turn.controller.signal.aborted) throw new Error('The connection was lost.');
    } catch (e) {
      if (turn.controller.signal.aborted || call !== mine) return;
      fail(turn, ['Failed to fetch', 'Load failed'].includes(e.message) ? "Can't reach your server." : e.message);
    }
  }

  function fail(turn, message) {
    if (turn !== call.pending && turn !== call.reply) return;
    call.problem = message;
    if (turn === call.pending) { call.pending = null; turn.controller.abort(); maybeResume(); }
    else { turn.done = true; if (!call.player.busy()) drained(); }
    update();
  }

  function handle(turn, event) {
    if (turn !== call.pending && turn !== call.reply) return;
    if (event.type === 'heard') {
      cutReply();
      call.pending = null;
      call.reply = turn;
      turn.samples = null;
      line(bubble('user'), event.text);
      history.push({ role: 'user', text: event.text }, { role: 'assistant', turn });
      // If you've carried on talking, the reply waits for you.
      if (call.userTalking) call.player.pause(); else call.player.resume();
    } else if (event.type === 'nothing') {
      call.pending = null;
      maybeResume();
    } else if (event.type === 'sentence') {
      if (!turn.bubble) turn.bubble = bubble('assistant');
      turn.sentences[event.index] = { text: event.text, startAt: null, silent: false, element: line(turn.bubble, event.text) };
    } else if (event.type === 'audio') {
      const bytes = Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0));
      const sentence = turn.sentences[event.index];
      if (sentence && bytes.length > 1) call.player.add(sentence, new Int16Array(bytes.buffer, 0, bytes.length >> 1), event.rate);
    } else if (event.type === 'voice_error') {
      const sentence = turn.sentences[event.index];
      if (sentence) sentence.silent = true;
      call.problem = event.message;
    } else if (event.type === 'done') {
      turn.done = true;
      if (!call.player.busy()) { drained(); return; }
    } else if (event.type === 'error') {
      fail(turn, event.message);
      return;
    }
    update();
  }

  // ---------- microphone ----------
  function onAudio(mine, samples) {
    if (call !== mine || !mine.ready) return;
    let peak = 0;
    for (let i = 0; i < samples.length; i += 8) peak = Math.max(peak, Math.abs(samples[i]));
    $('level').style.width = mine.muted ? '0' : Math.min(100, Math.round(Math.sqrt(peak) * 100)) + '%';
    const replying = !!(mine.reply || mine.pending);
    if (mine.muted || (replying && !prefs.interrupt && !mine.userTalking)) { mine.vad.reset(); return; }
    for (const event of mine.vad.push(samples, mine.player.audible())) {
      if (event.type === 'start') {
        mine.userTalking = true;
        mine.problem = '';
        mine.player.pause();            // stop talking at once; decide afterwards whether it was you
      } else {
        mine.userTalking = false;
        if (event.type === 'end') send(Vad.resample(event.samples, mine.capture.sampleRate, 16000));
        else maybeResume();
      }
      update();
    }
  }

  // ---------- opening and closing ----------
  async function keepOpen(mine) {
    const res = await fetch('/api/voice/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: mine.session }),
    });
    if (!res.ok) throw new Error(await UI.detail(res, 'Conversation isn’t available.'));
  }

  async function begin() {
    if (call) return;
    if (!Server.configured()) { status('Connect your server first, in Settings → AI & voice server.', true); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status('The microphone only works in the installed app, or in a browser on this computer via localhost.', true);
      return;
    }
    Speech.stop();
    const Context = window.AudioContext || window.webkitAudioContext;
    // Made during the tap, which is what allows sound to play.
    const mine = call = { capture: new Context(), output: new Context(), session: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      pending: null, reply: null, userTalking: false, muted: false, ready: false, problem: '' };
    history = [];
    $('talkWindow').innerHTML = '';
    $('startBtn').classList.add('hidden');
    $('callButtons').classList.remove('hidden');
    $('stopBtn').disabled = true;
    $('muteBtn').textContent = 'Mute';
    status('Starting…');
    try {
      mine.output.resume().catch(() => {});
      mine.capture.resume().catch(() => {});
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      } catch (e) { throw new Error('The microphone could not be opened. Allow it in iPad Settings → 读中文.'); }
      if (call !== mine) { stream.getTracks().forEach((t) => t.stop()); return; }
      mine.stream = stream;
      await keepOpen(mine);
      if (call !== mine) return;
      mine.player = createPlayer(mine.output, drained);
      mine.vad = Vad.createVad({ sampleRate: mine.capture.sampleRate, pauseMs: Number(prefs.pause) });
      mine.source = mine.capture.createMediaStreamSource(stream);
      mine.processor = mine.capture.createScriptProcessor(2048, 1, 1);
      mine.processor.onaudioprocess = (e) => onAudio(mine, new Float32Array(e.inputBuffer.getChannelData(0)));
      const silent = mine.capture.createGain();
      silent.gain.value = 0;            // the microphone must be connected onwards to run, but not heard
      mine.source.connect(mine.processor);
      mine.processor.connect(silent);
      silent.connect(mine.capture.destination);
      mine.heartbeat = setInterval(() => keepOpen(mine).catch((e) => { if (call === mine) { mine.problem = e.message; update(); } }), 15000);
      mine.ready = true;
      if (prefs.opens) send(null); else update();
    } catch (e) {
      if (call !== mine) return;
      end();
      status(e.message, true);
    }
  }

  function end() {
    const mine = call;
    if (!mine) return;
    if (mine.player) { cutReply(); mine.player.stop(); }
    if (mine.pending) mine.pending.controller.abort();
    call = null;
    clearInterval(mine.heartbeat);
    if (mine.processor) { mine.processor.onaudioprocess = null; mine.processor.disconnect(); mine.source.disconnect(); }
    if (mine.stream) mine.stream.getTracks().forEach((t) => t.stop());
    mine.capture.close().catch(() => {});
    mine.output.close().catch(() => {});
    // Lets narration carry on straight away. (If this doesn't arrive, it resumes within a minute.)
    window.apiSend(`/api/voice/session/${mine.session}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    $('talk').dataset.state = 'idle';
    $('level').style.width = '0';
    $('startBtn').classList.remove('hidden');
    $('callButtons').classList.add('hidden');
    status('Conversation ended.');
  }

  $('startBtn').addEventListener('click', begin);
  $('endBtn').addEventListener('click', end);
  $('stopBtn').addEventListener('click', () => {
    if (!call) return;
    if (call.pending) { call.pending.controller.abort(); call.pending = null; }
    cutReply();
    update();
  });
  $('muteBtn').addEventListener('click', () => {
    if (!call) return;
    call.muted = !call.muted;
    call.userTalking = false;
    if (call.vad) call.vad.reset();
    if (call.stream) call.stream.getAudioTracks().forEach((t) => { t.enabled = !call.muted; });
    $('muteBtn').textContent = call.muted ? 'Unmute' : 'Mute';
    maybeResume();
    update();
  });
  window.addEventListener('pagehide', end);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') end(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && call) $('stopBtn').click(); });

  // ---------- options ----------
  const bind = (id, name, property, after) => {
    const el = $(id);
    el[property] = prefs[name];
    el.addEventListener('change', () => { prefs[name] = el[property]; savePrefs(); if (after) after(); });
  };
  bind('talkLevel', 'level', 'value');
  bind('talkTopic', 'topic', 'value');
  bind('talkPause', 'pause', 'value', () => { if (call && call.vad) call.vad.pauseMs = Number(prefs.pause); });
  bind('talkPinyin', 'pinyin', 'checked', () => $('talkWindow').classList.toggle('hide-pinyin', !prefs.pinyin));
  bind('talkInterrupt', 'interrupt', 'checked', update);
  bind('talkOpens', 'opens', 'checked');
  $('talkWindow').classList.toggle('hide-pinyin', !prefs.pinyin);
})();
