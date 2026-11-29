// Notices when you start and stop speaking, so the conversation can be interrupted just by talking.
// Pure signal handling (no browser parts), working on 20 ms frames of the microphone.
(function (root) {
  const FRAME_MS = 20;
  const STEADY_FRAMES = 100;        // 2 s of unchanging sound is a fan or a hum, not a voice

  function createVad(options) {
    const o = Object.assign({ sampleRate: 48000, pauseMs: 1000, maxMs: 28000, minVoiceMs: 240, preMs: 400 }, options);
    const size = Math.round((o.sampleRate * FRAME_MS) / 1000);
    let rest = new Float32Array(0);
    let floor = -60;                // the background level in dB, learnt as it goes
    let speaking, score, before, frames, silent, voiced, recent;

    function reset() {
      speaking = false; score = 0; before = []; frames = []; silent = 0; voiced = 0; recent = [];
    }
    reset();

    function loudness(frame) {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      return 10 * Math.log10(sum / frame.length + 1e-12);
    }

    function join(list) {
      const out = new Float32Array(list.reduce((n, f) => n + f.length, 0));
      list.reduce((at, f) => { out.set(f, at); return at + f.length; }, 0);
      return out;
    }

    function finish(events) {
      // Keep a quarter of a second of the closing silence.
      const spare = Math.max(0, silent - Math.round(250 / FRAME_MS));
      const kept = frames.slice(0, frames.length - spare);
      const enough = voiced * FRAME_MS >= o.minVoiceMs;
      reset();
      events.push(enough ? { type: 'end', samples: join(kept) } : { type: 'cancel' });
    }

    // loudPlayback: the app is speaking, so more is needed to count as you (its echo is quieter).
    function step(frame, loudPlayback, events) {
      const db = loudness(frame);
      if (!speaking) {
        floor += db < floor ? (db - floor) * 0.3 : Math.min(db - floor, 0.06);
        floor = Math.max(-75, Math.min(-28, floor));
      }
      const threshold = Math.max(floor + (loudPlayback ? 18 : 12), loudPlayback ? -36 : -46);
      if (!speaking) {
        const needed = Math.round((loudPlayback ? 280 : 160) / FRAME_MS);
        before.push(frame);
        if (before.length > Math.round(o.preMs / FRAME_MS) + needed) before.shift();
        score = db > threshold ? score + 1 : Math.max(0, score - 2);
        if (score >= needed) {
          speaking = true; frames = before; before = []; voiced = score; silent = 0; recent = [];
          events.push({ type: 'start' });
        }
        return;
      }
      frames.push(frame);
      if (db > threshold - 6) { silent = 0; voiced += 1; } else silent += 1;
      recent.push(db);
      if (recent.length > STEADY_FRAMES) recent.shift();
      if (recent.length === STEADY_FRAMES && !silent) {
        const top = Math.max(...recent);
        if (top - Math.min(...recent) < 4) {
          floor = Math.min(-28, top);
          reset();
          events.push({ type: 'cancel' });
          return;
        }
      }
      if (silent * FRAME_MS >= o.pauseMs || frames.length * FRAME_MS >= o.maxMs) finish(events);
    }

    return {
      // Returns the events caused by these samples: {type:'start'}, {type:'end', samples}, {type:'cancel'}.
      push(samples, loudPlayback) {
        const all = new Float32Array(rest.length + samples.length);
        all.set(rest); all.set(samples, rest.length);
        const events = [];
        let at = 0;
        for (; at + size <= all.length; at += size) step(all.slice(at, at + size), loudPlayback, events);
        rest = all.slice(at);
        return events;
      },
      reset,
      set pauseMs(value) { o.pauseMs = value; },
      get speaking() { return speaking; },
      get floor() { return floor; },
    };
  }

  // Lower the sample rate by averaging.
  function resample(samples, from, to) {
    if (from === to) return samples;
    const out = new Float32Array(Math.floor((samples.length * to) / from));
    const step = from / to;
    for (let i = 0; i < out.length; i++) {
      const start = Math.floor(i * step), end = Math.max(start + 1, Math.min(samples.length, Math.floor((i + 1) * step)));
      let sum = 0;
      for (let k = start; k < end; k++) sum += samples[k];
      out[i] = sum / (end - start);
    }
    return out;
  }

  // 16-bit mono WAV file, as base64 text.
  function wavBase64(samples, rate) {
    const bytes = new Uint8Array(44 + samples.length * 2), view = new DataView(bytes.buffer);
    const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
    text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
    text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  const api = { createVad, resample, wavBase64 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Vad = api;
})(typeof window !== 'undefined' ? window : globalThis);
