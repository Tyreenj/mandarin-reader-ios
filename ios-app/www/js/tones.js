// Tone checking: follows the pitch of your voice, splits it into syllables and compares the shape of
// each one with the four tones. Everything happens on this device; the audio isn't sent anywhere.
(function (root) {
  const RATE = 16000;
  const HOP = 160;                 // 10 ms between pitch readings
  const WINDOW = 320;              // 20 ms compared at each reading (short, as tones move fast)
  const MIN_LAG = Math.floor(RATE / 500), MAX_LAG = Math.ceil(RATE / 65);
  const POINTS = 12;               // each syllable's contour is described by this many points

  const median = (list) => { const s = [...list].sort((a, b) => a - b); return s[s.length >> 1]; };
  const percentile = (list, p) => {
    const s = [...list].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
  };
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

  // ---------- pitch ----------
  // Removes the hiss and upper ring of the voice (above 550 Hz), which leaves the
  // vibration of the vocal cords much clearer to measure.
  function lowPass(samples, rate, cutoff) {
    const w = (2 * Math.PI * cutoff) / rate, alpha = Math.sin(w) / Math.SQRT2, cos = Math.cos(w);
    const b0 = (1 - cos) / 2 / (1 + alpha), b1 = 2 * b0, a1 = (-2 * cos) / (1 + alpha), a2 = (1 - alpha) / (1 + alpha);
    const out = Float32Array.from(samples);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0; i < out.length; i++) {
        const x = out[i], y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x; y2 = y1; y1 = y;
        out[i] = y;
      }
    }
    return out;
  }

  function resample(samples, rate) {
    if (rate === RATE) return samples;
    const step = rate / RATE, out = new Float32Array(Math.floor(samples.length / step));
    for (let i = 0; i < out.length; i++) {
      const from = Math.floor(i * step), to = Math.max(from + 1, Math.floor((i + 1) * step));
      let sum = 0;
      for (let j = from; j < to; j++) sum += samples[j];
      out[i] = sum / (to - from);
    }
    return out;
  }

  // The likely pitches at one moment (the YIN method): lags at which the sound nearly repeats itself.
  // "doubt" is how far from an exact repeat; a slight extra cost on long lags avoids octave-low picks.
  function candidates(x, start, diff) {
    let running = 0;
    diff[0] = 1;
    for (let lag = 1; lag <= MAX_LAG; lag++) {
      let sum = 0;
      for (let j = start, end = start + WINDOW; j < end; j++) { const d = x[j] - x[j + lag]; sum += d * d; }
      running += sum;
      diff[lag] = running ? (sum * lag) / running : 1;
    }
    const found = [];
    for (let lag = MIN_LAG; lag < MAX_LAG; lag++) {
      const a = diff[lag - 1], b = diff[lag], c = diff[lag + 1];
      if (b >= a || b > c || b > 0.8) continue;
      const curve = a - 2 * b + c, exact = curve > 0 ? lag + (a - c) / (2 * curve) : lag;
      found.push({ st: 12 * Math.log2(RATE / exact / 100), cost: b + 0.05 * Math.log2(lag / MIN_LAG) });
    }
    return found.sort((p, q) => p.cost - q.cost).slice(0, 5);
  }

  // Chooses one pitch (or silence) per moment so that the whole line is believable: a voice slides,
  // it doesn't jump. This keeps hold of fast falls and creaky low notes.
  function follow(frames, options) {
    const SILENT = { st: null, cost: 0.6 };
    let before = [{ ...SILENT, total: 0 }];
    const steps = options.map((list) => {
      before = [SILENT, ...list].map((option) => {
        let total = Infinity, from = null;
        for (const prior of before) {
          const move = option.st === null || prior.st === null
            ? (option.st === prior.st ? 0 : 0.12)
            : Math.min(0.8, 0.02 * Math.abs(option.st - prior.st));
          if (prior.total + move < total) { total = prior.total + move; from = prior; }
        }
        return { ...option, total: total + option.cost, from };
      });
      return before;
    });
    let at = steps.length ? steps[steps.length - 1].reduce((p, q) => (q.total < p.total ? q : p)) : null;
    for (let i = frames.length - 1; i >= 0 && at; i--) { frames[i].st = at.st; at = at.from; }
  }

  // Readings every 10 ms: pitch in semitones (null where there is no voice) and loudness in dB.
  function track(samples, rate) {
    const x = resample(lowPass(samples, rate, 550), rate);
    let offset = 0;
    for (let i = 0; i < x.length; i++) offset += x[i];
    offset /= x.length || 1;
    const padded = new Float32Array(x.length + WINDOW + MAX_LAG);
    for (let i = 0; i < x.length; i++) padded[i] = x[i] - offset;

    const frames = [], diff = new Float32Array(MAX_LAG + 1);
    for (let start = 0; start + WINDOW <= x.length; start += HOP) {
      let power = 0;
      for (let j = start; j < start + WINDOW; j++) power += padded[j] * padded[j];
      frames.push({ start, db: 10 * Math.log10(power / WINDOW + 1e-10), st: null });
    }
    if (!frames.length) return { frames, loudest: -100 };
    const levels = frames.map((f) => f.db);
    const loudest = percentile(levels, 0.98), quietest = percentile(levels, 0.1);
    const threshold = Math.max(-60, loudest - 32, Math.min(quietest + 8, loudest - 20));
    follow(frames, frames.map((f) => (f.db < threshold ? [] : candidates(padded, f.start, diff))));
    dropBlips(frames);
    smooth(frames);
    return { frames, loudest };
  }

  // Stretches of voice, as [first, last] frame numbers.
  function runs(frames) {
    const out = [];
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].st === null) continue;
      const last = out[out.length - 1];
      if (last && i === last[1] + 1) last[1] = i; else out.push([i, i]);
    }
    return out;
  }
  function dropBlips(frames) {
    for (const [a, b] of runs(frames)) if (b - a < 2) for (let i = a; i <= b; i++) frames[i].st = null;
  }
  function smooth(frames) {
    const raw = frames.map((f) => f.st);
    frames.forEach((f, i) => {
      if (f.st === null) return;
      f.st = median(raw.slice(Math.max(0, i - 2), i + 3).filter((v) => v !== null));
    });
  }

  // The part of the recording that is the speech: voiced stretches close together, ignoring stray
  // noises (the tap on the button, a cough long before or after).
  function speech(frames) {
    const groups = [];
    for (const [a, b] of runs(frames)) {
      const last = groups[groups.length - 1];
      if (last && a - last.to <= 60) last.to = b; else groups.push({ from: a, to: b });
    }
    const weight = (g) => {
      let sum = 0;
      for (let i = g.from; i <= g.to; i++) if (frames[i].st !== null) sum += Math.pow(10, frames[i].db / 20);
      return sum;
    };
    return groups.sort((a, b) => weight(b) - weight(a))[0] || null;
  }

  // Cuts the speech into `count` syllables: at silences and dips in loudness, keeping them similar in length.
  function split(frames, from, to, count) {
    const end = to + 1, usual = (end - from) / count;
    const shortest = Math.max(7, Math.floor(usual * 0.4));
    if (end - from < shortest * count) return null;
    let peak = -100;
    for (let i = from; i < end; i++) peak = Math.max(peak, frames[i].db);
    const cutCost = (i) => (frames[i].st === null ? 0.03 : 0.15 + Math.min(1, Math.max(0, (frames[i].db - (peak - 30)) / 30)));
    const lengthCost = (length) => 0.7 * Math.pow((length - usual) / usual, 2);
    // best[n][i]: cheapest way to cut frames from..i into n syllables.
    const best = [new Map([[from, { cost: 0 }]])];
    for (let n = 1; n <= count; n++) {
      const row = new Map();
      for (const [start, before] of best[n - 1]) {
        for (let i = start + shortest; i <= end; i++) {
          if ((n === count) !== (i === end)) continue;
          const cost = before.cost + lengthCost(i - start) + (i === end ? 0 : cutCost(i));
          if (!row.has(i) || cost < row.get(i).cost) row.set(i, { cost, start });
        }
      }
      best.push(row);
    }
    if (!best[count].has(end)) return null;
    const parts = [];
    for (let n = count, i = end; n > 0; n--) { const { start } = best[n].get(i); parts.unshift([start, i - 1]); i = start; }
    return parts;
  }

  // ---------- the shape of a syllable ----------
  // Pitch on a 1 (bottom of your voice) to 5 (top) scale, as POINTS evenly spaced values.
  function contour(frames, [from, to], range) {
    const voiced = [];
    for (let i = from; i <= to; i++) if (frames[i].st !== null) voiced.push([i, 1 + (4 * (frames[i].st - range.low)) / (range.high - range.low)]);
    if (voiced.length < 6) return null;
    const first = voiced[0][0], last = voiced[voiced.length - 1][0], length = last - first;
    // The very start and end are shaped by the neighbouring sounds more than by the tone.
    const a = first + length * 0.12, b = last - length * 0.06;
    // A creaky, very low middle (common in the 3rd tone) leaves a hole in the readings: it is a dip.
    for (let k = voiced.length - 1; k > 0; k--) {
      const [i, v] = voiced[k - 1], [j, w] = voiced[k];
      const where = ((i + j) / 2 - first) / (length || 1);
      if (j - i >= 5 && j - i <= 30 && where > 0.2 && where < 0.8 && v < 2.8 && w < 3.2) {
        voiced.splice(k, 0, [(i + j) / 2, Math.min(v, w) - 0.7]);
      }
    }
    const values = [];
    for (let p = 0, k = 0; p < POINTS; p++) {
      const at = a + ((b - a) * p) / (POINTS - 1);
      while (k < voiced.length - 2 && voiced[k + 1][0] < at) k++;
      const [i, v] = voiced[k], [j, w] = voiced[k + 1];
      values.push(v + (w - v) * Math.min(1, Math.max(0, (at - i) / (j - i || 1))));
    }
    return values;
  }

  const stretch = (shape) => Array.from({ length: POINTS }, (_, p) => {
    const at = (p * (shape.length - 1)) / (POINTS - 1), i = Math.min(shape.length - 2, Math.floor(at));
    return shape.length === 1 ? shape[0] : shape[i] + (shape[i + 1] - shape[i]) * (at - i);
  });
  // The ways each tone is really said. The first of each is the textbook shape, drawn on the chart.
  const SHAPES = {
    1: [[4.6, 4.6], [4, 4], [5.1, 5.1]],
    2: [[2.9, 2.7, 2.7, 2.9, 3.2, 3.6, 4.1, 4.6, 4.9], [2.2, 2.1, 2.2, 2.5, 2.9, 3.4, 3.9], [3, 5]],
    3: [[2.3, 1.7, 1.3, 1.1, 1.2, 1.7, 2.4, 3.1, 3.5],      // said on its own
        [2.4, 2, 1.6, 1.3, 1.1, 1, 1],                      // before another syllable
        [1.5, 1.2, 1.1, 1.1, 1.2]],
    4: [[5, 4.9, 4.4, 3.7, 2.9, 2.1, 1.5], [4.8, 4.4, 3.9, 3.3, 2.7], [5, 4.8, 4.2, 3.2, 2, 1]],
  };
  Object.keys(SHAPES).forEach((t) => { SHAPES[t] = SHAPES[t].map(stretch); });

  // How unlike two contours are: their movement counts fully, their height about half.
  function distance(a, b) {
    const ma = mean(a), mb = mean(b);
    let movement = 0;
    for (let i = 0; i < a.length; i++) movement += Math.pow(a[i] - ma - (b[i] - mb), 2);
    return Math.sqrt(movement / a.length + Math.pow(0.5 * (ma - mb), 2));
  }

  // accepted: the tones that count as right here (first = the one to show). 5 is the neutral tone.
  function judge(values, accepted) {
    if (accepted.includes(5)) return { verdict: 'skip' };
    if (!values) return { verdict: 'unheard' };
    const scores = [1, 2, 3, 4].map((tone) => {
      const fits = SHAPES[tone].map((shape) => ({ shape, d: distance(values, shape) }));
      return { tone, ...fits.sort((x, y) => x.d - y.d)[0] };
    });
    const nearest = [...scores].sort((x, y) => x.d - y.d)[0];
    const wanted = scores.filter((s) => accepted.includes(s.tone)).sort((x, y) => x.d - y.d)[0];
    const behind = wanted.d - nearest.d;
    let verdict = 'unsure';
    if (wanted.d <= 0.95 && behind <= 0.12) verdict = 'good';
    else if (behind > 0.3 && nearest.d <= 1.1) verdict = 'wrong';
    return { verdict, heard: nearest.tone, target: wanted.shape, scores: scores.map((s) => s.d) };
  }

  // ---------- whole recordings ----------
  const fail = (problem) => ({ problem });

  // The bottom and top of your voice, from a recording of "mā má mǎ mà".
  function measureRange(samples, rate) {
    const { frames, loudest } = track(samples, rate);
    if (loudest < -48) return fail('That was too quiet. Move closer to the microphone and try again.');
    const pitches = frames.filter((f) => f.st !== null).map((f) => f.st);
    if (pitches.length < 45) return fail('Not enough voice to measure. Say all four, slowly: mā, má, mǎ, mà.');
    let low = percentile(pitches, 0.05), high = percentile(pitches, 0.95);
    // Level voices still need room between "high" and "low", or every tone would look alike.
    const wanted = Math.min(20, Math.max(8, high - low)), middle = (high + low) / 2;
    return { range: { low: middle - wanted / 2, high: middle + wanted / 2 }, measured: high - low };
  }

  // expected: one list of accepted tones per syllable.
  function analyse(samples, rate, expected, range) {
    const { frames, loudest } = track(samples, rate);
    if (loudest < -48) return fail('That was too quiet. Move closer to the microphone and try again.');
    const said = speech(frames);
    if (!said || said.to - said.from < 8) return fail("I couldn't hear a voice. Try again, a little louder (whispering has no pitch).");
    const parts = split(frames, said.from, said.to, expected.length);
    if (!parts) return fail('That was too short for the whole word. Say every syllable.');
    return {
      syllables: parts.map((part, i) => {
        const values = contour(frames, part, range);
        return { values, ...judge(values, expected[i]) };
      }),
    };
  }

  // ---------- recording ----------
  const canRecord = () => !!(root.navigator && navigator.mediaDevices && navigator.mediaDevices.getUserMedia
    && root.MediaRecorder && (root.AudioContext || root.webkitAudioContext));

  // Resolves to {stop(), cancel(), done: Promise<{samples, rate, blob}>}.
  async function record() {
    // Call "noise suppression" off: it can mistake a long level tone for noise.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
    let media;
    try { media = new MediaRecorder(stream); media.start(); }
    catch (e) { stream.getTracks().forEach((t) => t.stop()); throw e; }
    const chunks = [];
    let cancelled = false;
    media.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((resolve, reject) => {
      media.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (cancelled) { resolve(null); return; }
        try {
          const blob = new Blob(chunks, { type: media.mimeType });
          const Context = root.AudioContext || root.webkitAudioContext, context = new Context();
          try {
            const bytes = await blob.arrayBuffer();
            const audio = await new Promise((ok, no) => context.decodeAudioData(bytes, ok, no));
            resolve({ samples: audio.getChannelData(0), rate: audio.sampleRate, blob });
          } finally { context.close(); }
        } catch (e) { reject(new Error('The recording could not be read. Try again.')); }
      };
    });
    const stop = () => { if (media.state !== 'inactive') media.stop(); };
    return { stop, cancel: () => { cancelled = true; stop(); }, done };
  }

  const api = { analyse, measureRange, track, judge, record, canRecord, shapes: SHAPES, POINTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ToneCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);
