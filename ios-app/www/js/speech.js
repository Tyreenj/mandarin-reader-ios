// Mandarin read-aloud, with two voice types:
//  - "natural": a neural voice generated on your own computers (voice-server/ or tts-server/), played as audio
//  - "device":  the iPad's own voices (Capacitor TextToSpeech plugin), or Web Speech in a browser
// If the natural voice can't be used, reading carries on with the device voice.
(function () {
  const native = () => (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TextToSpeech) || null;
  const web = () => window.speechSynthesis || null;
  const store = {
    get: (k) => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
  };
  const notice = (message) => (window.UI ? UI.toast : Config.banner)(message);
  const SAMPLE = '你好！今天我们一起读书吧。';
  let generation = 0;
  let current = null;       // keeps the utterance alive so its events fire
  let release = null;       // settles the pending speak() when stopped

  // ---------- device voices ----------
  const isChinese = (v) => /^(zh|cmn)/i.test(v.lang || '') && !/hk|yue/i.test(v.lang || '');

  async function voices() {
    if (native()) {
      try {
        const { voices: list } = await native().getSupportedVoices();
        return list.map((v, index) => ({ id: v.voiceURI, name: v.name, lang: v.lang, index })).filter(isChinese);
      } catch (e) { return []; }
    }
    if (!web()) return [];
    let list = web().getVoices();
    if (!list.length) {
      await new Promise((resolve) => {
        const done = () => resolve();
        web().addEventListener('voiceschanged', done, { once: true });
        setTimeout(done, 700);
      });
      list = web().getVoices();
    }
    return list.filter(isChinese).map((v) => ({ id: v.voiceURI, name: v.name, lang: v.lang, voice: v }));
  }

  async function pickVoice() {
    const list = await voices();
    const chosen = list.find((v) => v.id === store.get('mr_tts_voice'));
    return chosen || list.find((v) => /CN|Hans/i.test(v.lang)) || list[0] || null;
  }

  async function deviceSpeak(text, rate, mine) {
    if (native()) {
      const voice = store.get('mr_tts_voice') ? await pickVoice() : null;
      try {
        const request = { text, lang: 'zh-CN', rate, category: 'playback' };
        if (voice) request.voice = voice.index;
        await native().speak(request);
      } catch (e) {
        if (mine !== generation) return false;
        throw new Error('This device could not read that aloud. Check that a Chinese voice is installed.');
      }
      return mine === generation;
    }
    if (!web()) throw new Error('This browser has no speech support.');
    const voice = await pickVoice();
    if (mine !== generation) return false;
    if (!voice && web().getVoices().length) {
      throw new Error('No Chinese voice is installed on this device.');
    }
    return new Promise((resolve, reject) => {
      const u = new SpeechSynthesisUtterance(text);
      current = u;
      u.lang = 'zh-CN';
      u.rate = rate;
      if (voice) u.voice = voice.voice;
      // Some browsers occasionally never report the end; don't leave playback stuck.
      const guard = setTimeout(() => settle(true), 5000 + (text.length * 650) / rate);
      function settle(value, error) {
        if (current !== u) return;
        current = null; release = null;
        clearTimeout(guard);
        if (error) reject(error); else resolve(value && mine === generation);
      }
      release = settle;
      u.onend = () => settle(true);
      u.onerror = (e) => (['canceled', 'interrupted'].includes(e.error) ? settle(false)
        : settle(false, new Error(e.error === 'not-allowed' ? 'Tap a speaker button to allow audio.' : 'Could not play the audio.')));
      web().speak(u);
    });
  }

  // ---------- natural voice (server) ----------
  let info = null, infoAt = 0, serverPausedUntil = 0, warned = false;

  async function serverInfo(fresh) {
    if (!fresh && info && Date.now() - infoAt < 60000) return info;
    try {
      const res = await fetch('/api/tts');
      info = res.ok ? await res.json() : { available: false };
    } catch (e) { info = { available: false }; }
    infoAt = Date.now();
    if (info.available) store.set('mr_tts_default', info.default);
    return info;
  }
  const wantsServer = () => store.get('mr_tts_engine') !== 'device';
  // A voice server with a Voice Studio has one voice in use for everything (so the stored narration
  // matches); otherwise the choice is this device's.
  const shared = (details) => (details.features || []).includes('voices');
  const serverVoice = (details) => {
    const chosen = store.get('mr_tts_server_voice');
    return !shared(details) && (details.voices || []).some((v) => v.id === chosen) ? chosen : details.default;
  };
  // What saved audio is filed under: it changes when the voice's sound is edited.
  const voiceKey = (details, id) => {
    const voice = (details.voices || []).find((v) => v.id === id);
    return voice && voice.version ? `${id}@${voice.version}` : id;
  };

  // One audio element, "unlocked" by the first tap so Safari lets it play after a download.
  const player = new Audio();
  const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
  let unlocked = false;
  function unlock() {
    if (unlocked || !player.paused) return;
    player.src = SILENCE;
    const attempt = player.play();
    if (attempt) attempt.then(() => { unlocked = true; }).catch(() => {});
  }
  document.addEventListener('pointerdown', unlock, true);

  const recent = new Map();   // audio being fetched or just used
  function audioFor(text, voice, filedAs) {
    const key = `${filedAs}|${text}`;
    if (!recent.has(key)) {
      const task = (async () => {
        const saved = await Store.audioGet(key);
        if (saved) return saved;
        const res = await window.apiSend('/api/tts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice }),
        }, 180000);
        if (!res.ok) {
          let detail = '';
          try { detail = (await res.json()).detail; } catch (e) {}
          throw new Error(detail || 'The server voice failed.');
        }
        const blob = await res.blob();
        Store.audioPut(key, blob);
        return blob;
      })();
      task.catch(() => recent.delete(key));
      recent.set(key, task);
      if (recent.size > 24) recent.delete(recent.keys().next().value);
    }
    return recent.get(key);
  }

  function playAudio(blob, rate, mine) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      let settled = false;
      const settle = (value, error) => {
        if (settled) return;
        settled = true;
        player.onended = player.onerror = null;
        release = null;
        URL.revokeObjectURL(url);
        if (error) reject(error); else resolve(value && mine === generation);
      };
      release = settle;
      player.src = url;
      player.defaultPlaybackRate = player.playbackRate = rate;     // the pitch stays natural
      player.onended = () => settle(true);
      player.onerror = () => settle(false, new Error('Could not play the audio.'));
      player.play().catch((e) => { if (mine === generation) settle(false, e); else settle(false); });
    });
  }

  // The server accepts a few hundred characters at a time: split long text at punctuation.
  function pieces(text) {
    const out = [];
    let rest = text.trim();
    while (rest.length > 300) {
      const window_ = rest.slice(0, 300);
      const cut = Math.max(...[...'。！？；，,.!?;'].map((m) => window_.lastIndexOf(m))) + 1 || 300;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
    return out;
  }

  // Audio saved from earlier listening, for when the voice server isn't there. null if incomplete.
  async function savedAudio(text) {
    const voice = store.get('mr_tts_saved_voice') || store.get('mr_tts_server_voice') || store.get('mr_tts_default');
    if (!voice) return null;
    const blobs = [];
    for (const part of pieces(text)) {
      const blob = await Store.audioGet(`${voice}|${part}`);
      if (!blob) return null;
      blobs.push(blob);
    }
    return blobs;
  }

  async function naturalSpeak(text, rate, mine, details, next) {
    const voice = serverVoice(details), filedAs = voiceKey(details, voice);
    store.set('mr_tts_saved_voice', filedAs);
    for (const part of pieces(text)) {
      const slow = setTimeout(() => { if (mine === generation) notice('Preparing the voice… the first time can take a minute.'); }, 3500);
      let blob;
      try { blob = await audioFor(part, voice, filedAs); }
      finally { clearTimeout(slow); }
      if (mine !== generation) return false;
      if (next) audioFor(pieces(next)[0], voice, filedAs).catch(() => {});      // have the following sentence ready
      if (!(await playAudio(blob, rate, mine))) return false;
    }
    return true;
  }

  // ---------- shared ----------
  function stop() {
    generation += 1;
    player.pause();
    if (native()) native().stop().catch(() => {});
    else if (web()) web().cancel();
    if (release) release(false);
  }

  // Resolves true when the text was read to the end, false if it was interrupted.
  // Rejects with a readable message if nothing on this device can speak it.
  async function speak(text, options) {
    if (!text) return true;
    stop();
    unlock();
    const mine = generation;
    const rate = (options && options.rate) || api.rate;
    if (wantsServer()) {
      const details = await serverInfo();
      if (mine !== generation) return false;
      if (details.available && Date.now() > serverPausedUntil) {
        try {
          return await naturalSpeak(text, rate, mine, details, options && options.next);
        } catch (e) {
          if (mine !== generation) return false;
          if (e.name === 'NotAllowedError') throw new Error('Tap a speaker button to allow audio.');
          serverPausedUntil = Date.now() + 60000;
          const reason = ['Failed to fetch', 'Load failed'].includes(e.message) || e.name === 'AbortError' ? "Can't reach your server." : e.message;
          notice(`Using the device voice for now. ${reason}`);
        }
      } else if (!details.available) {
        const saved = await savedAudio(text);
        if (mine !== generation) return false;
        if (saved) {
          for (const blob of saved) if (!(await playAudio(blob, rate, mine))) return false;
          return true;
        }
        if (store.get('mr_tts_engine') === 'server' && !warned) {
          warned = true;
          notice('The natural voice isn’t available, so the device voice is used.');
        }
      }
    }
    return deviceSpeak(text, rate, mine);
  }

  // The voice choices, drawn into a settings list (Settings page and the reader's panel).
  async function settings(box) {
    let [details, device] = await Promise.all([serverInfo(true), voices()]);
    function draw() {
      const natural = details.available && wantsServer();
      const options = (list, chosen, label) => list.map((v) =>
        `<option value="${esc(v.id)}"${v.id === chosen ? ' selected' : ''}>${esc(label(v))}</option>`).join('');
      box.innerHTML =
        (details.available ? `<div class="setting-row"><span>Voice type</span><div class="segmented">
          <button type="button" data-engine="server" class="${natural ? 'active' : ''}">Natural</button>
          <button type="button" data-engine="device" class="${natural ? '' : 'active'}">Device</button></div></div>` : '') +
        (natural ? `<div class="setting-row"><span>Voice</span><select aria-label="Voice" data-pick="server">
          ${options(details.voices, serverVoice(details), (v) => (v.description ? `${v.name} — ${v.description}` : v.name))}</select></div>`
          : `<div class="setting-row"><span>Voice</span><select aria-label="Voice" data-pick="device">
          <option value="">Automatic</option>${options(device, api.voiceId, (v) => v.name)}</select></div>`);
      box.querySelectorAll('[data-engine]').forEach((b) => b.addEventListener('click', () => {
        store.set('mr_tts_engine', b.dataset.engine);
        serverPausedUntil = 0;
        draw();
        api.say(SAMPLE);
      }));
      box.querySelector('[data-pick]').addEventListener('change', async (e) => {
        if (e.target.dataset.pick !== 'server') api.voiceId = e.target.value;
        else if (!shared(details)) store.set('mr_tts_server_voice', e.target.value);
        else {
          let res = null;
          try { res = await fetch('/api/tts/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: e.target.value }) }); }
          catch (error) {}
          if (res && res.ok) { details = Object.assign({}, details, await res.json()); info = details; infoAt = Date.now(); }
          else { notice('The voice couldn’t be changed. Is the voice computer on?'); draw(); return; }
        }
        serverPausedUntil = 0;
        api.say(SAMPLE);
      });
    }
    draw();
    return { server: details, deviceVoices: device };
  }

  const api = {
    speak, stop, voices, serverInfo, settings, pieces, sample: SAMPLE,
    available: () => !!(native() || web()),
    get rate() { return Number(store.get('mr_tts_rate')) || 0.9; },
    set rate(v) { store.set('mr_tts_rate', String(v)); },
    get voiceId() { return store.get('mr_tts_voice'); },
    set voiceId(v) { store.set('mr_tts_voice', v); },
    // Speak and show any problem to the user.
    say(text, options) {
      return api.speak(text, options).catch((e) => { notice(e.message); return false; });
    },
  };
  window.Speech = api;
  window.addEventListener('pagehide', stop);
})();
