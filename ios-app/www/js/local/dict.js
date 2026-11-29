// The dictionary, pinyin and word splitting, all from files inside the app (data/). Word splitting
// follows jieba and the choices of the dictionary follow the server (backend/app/dictionary.py).
(function () {
  const CJK_WORD = /^[㐀-䶿一-鿿]+$/;
  const CJK_RUN = /([㐀-䶿一-鿿]+)/;
  // A sentence ends at 。！？ (or ! ?) plus any closing quotes or brackets, or at the end of a line.
  const SENTENCE = /[^。！？!?\n]*[。！？!?]+[”’」』）》】"')\]]*|[^。！？!?\n]+/g;

  async function file(name) {
    const res = await fetch('data/' + name);
    if (!res.ok) throw new Error(`The app is missing its ${name}.`);
    return res.text();
  }
  // Loads once; if it fails, the next use tries again.
  function once(load) {
    let promise = null;
    return () => promise || (promise = load().catch((e) => { promise = null; throw e; }));
  }
  // "word<tab>rest" lines -> Map
  function table(text) {
    const map = new Map();
    for (let start = 0; start < text.length;) {
      let end = text.indexOf('\n', start);
      if (end < 0) end = text.length;
      const tab = text.indexOf('\t', start);
      if (tab > start && tab < end) map.set(text.slice(start, tab), text.slice(tab + 1, end));
      start = end + 1;
    }
    return map;
  }

  let meanings = null, chars = null, phrases = null, prefixes = null, words = null, total = 0, longest = 1, hmm = null;
  const loadMeanings = once(async () => {
    const [d, c, p] = await Promise.all([file('dict.txt'), file('chars.txt'), file('phrases.txt')]);
    meanings = table(d); chars = table(c); phrases = table(p);
    prefixes = new Set();
    for (const word of phrases.keys()) for (let n = 1; n <= word.length; n++) prefixes.add(word.slice(0, n));
  });
  const loadSplitter = once(async () => {
    const [list, model] = await Promise.all([file('words.txt'), file('hmm.json')]);
    const map = new Map();
    let sum = 0, max = 1;
    for (let start = 0; start < list.length;) {
      let end = list.indexOf('\n', start);
      if (end < 0) end = list.length;
      const space = list.indexOf(' ', start);
      const word = list.slice(start, space), count = Number(list.slice(space + 1, end));
      map.set(word, count);
      sum += count;
      if (word.length > max) max = word.length;
      start = end + 1;
    }
    words = map; total = sum; longest = max; hmm = JSON.parse(model);
  });
  const load = () => Promise.all([loadMeanings(), loadSplitter()]);

  // ---------- splitting text into words (jieba) ----------
  const HAN_BLOCK = /([一-鿕a-zA-Z0-9+#&._%-]+)/;
  const SPACE = /(\r\n|\s)/;

  function cutBlock(text, out) {
    const n = text.length, logTotal = Math.log(total);
    // The most probable path through all the words that could start at each position.
    const score = new Float64Array(n + 1), to = new Int32Array(n);
    for (let at = n - 1; at >= 0; at--) {
      let best = -Infinity, end = at, found = false;
      for (let x = at; x < Math.min(n, at + longest); x++) {
        const count = words.get(text.slice(at, x + 1));
        if (!count) continue;
        found = true;
        const value = Math.log(count) - logTotal + score[x + 1];
        if (value >= best) { best = value; end = x; }
      }
      if (!found) { best = Math.log(words.get(text[at]) || 1) - logTotal + score[at + 1]; end = at; }
      score[at] = best; to[at] = end;
    }
    let loose = '';
    const flush = () => {
      if (!loose) return;
      if (loose.length === 1) out.push(loose);
      else if (!words.get(loose)) guess(loose, out);       // letters not in the table: maybe a name
      else out.push(...loose);
      loose = '';
    };
    for (let x = 0; x < n;) {
      const y = to[x] + 1;
      if (y - x === 1) loose += text[x];
      else { flush(); out.push(text.slice(x, y)); }
      x = y;
    }
    flush();
  }

  // Unknown words: a hidden Markov model says which characters Begin, are in the Middle of, End,
  // or are a Single word on their own.
  const BEFORE = { B: ['E', 'S'], M: ['M', 'B'], S: ['S', 'E'], E: ['B', 'M'] };
  const NEVER = -3.14e100;
  function guess(text, out) {
    for (const block of text.split(/([一-鿕]+)/)) {
      if (!block) continue;
      if (/^[一-鿕]/.test(block)) viterbi(block, out);
      else for (const piece of block.split(/([a-zA-Z0-9]+(?:\.\d+)?%?)/)) if (piece) out.push(piece);
    }
  }
  function viterbi(text, out) {
    const emit = (state, ch) => { const p = hmm.emit[state][ch]; return p === undefined ? NEVER : p; };
    let prob = {}, path = {};
    for (const y of 'BMES') { prob[y] = hmm.start[y] + emit(y, text[0]); path[y] = [y]; }
    for (let t = 1; t < text.length; t++) {
      const next = {}, paths = {};
      for (const y of 'BMES') {
        const e = emit(y, text[t]);
        let best = -Infinity, from = '';
        for (const y0 of BEFORE[y]) {
          const step = hmm.trans[y0][y];
          const value = prob[y0] + (step === undefined ? NEVER : step) + e;
          if (value > best || (value === best && y0 > from)) { best = value; from = y0; }
        }
        next[y] = best; paths[y] = path[from].concat(y);
      }
      prob = next; path = paths;
    }
    const states = path[prob.S >= prob.E ? 'S' : 'E'];
    let begin = 0, done = 0;
    for (let i = 0; i < text.length; i++) {
      if (states[i] === 'B') begin = i;
      else if (states[i] === 'E') { out.push(text.slice(begin, i + 1)); done = i + 1; }
      else if (states[i] === 'S') { out.push(text[i]); done = i + 1; }
    }
    if (done < text.length) out.push(text.slice(done));
  }

  function cut(sentence) {
    const out = [];
    for (const block of sentence.split(HAN_BLOCK)) {
      if (!block) continue;
      if (/^[一-鿕a-zA-Z0-9+#&._%-]/.test(block)) cutBlock(block, out);
      else {
        for (const piece of block.split(SPACE)) {
          if (!piece) continue;
          if (SPACE.test(piece)) out.push(piece); else out.push(...piece);
        }
      }
    }
    return out;
  }

  // ---------- pinyin and meanings ----------
  const sound = (ch) => chars.get(ch) || ch;
  // Pinyin depends on which characters form a word (行 in 银行 and in 行走), found as pypinyin
  // does: the longest known word from each position, otherwise the single character.
  function soundWords(run) {
    const found = [];
    for (let rest = run; rest;) {
      let n = 0;
      while (n < rest.length && prefixes.has(rest.slice(0, n + 1))) n++;
      if (n === rest.length) {
        if (phrases.has(rest)) found.push(rest); else found.push(...rest);
        break;
      }
      const take = n && phrases.has(rest.slice(0, n)) ? n : 1;
      found.push(rest.slice(0, take));
      rest = rest.slice(take);
    }
    return found;
  }
  function wordPinyin(text) {
    const parts = [];
    for (const run of String(text).split(CJK_RUN)) {
      if (!run) continue;
      if (!CJK_WORD.test(run)) { parts.push(run); continue; }
      for (const word of soundWords(run)) parts.push(phrases.get(word) || [...word].map(sound).join(' '));
    }
    return parts.join(' ');
  }
  function lookup(word) {
    let entry = meanings.get(word);
    if (entry && entry.startsWith('=\t')) entry = meanings.get(entry.slice(2));
    if (!entry) return { word, pinyin: wordPinyin(word), definitions: [] };
    const tab = entry.indexOf('\t');
    return { word, pinyin: entry.slice(0, tab), definitions: entry.slice(tab + 1).split('/').filter(Boolean) };
  }

  const sentences = (text) => (String(text).match(SENTENCE) || []).map((s) => s.trim()).filter(Boolean);

  // A story as the reader wants it: words with pinyin, meanings, their sentence and its number.
  function segmentStory(text) {
    const result = [];
    let number = 0;
    for (const paragraph of String(text).split('\n')) {
      const list = sentences(paragraph);
      if (!list.length) continue;
      if (result.length) result.push({ word: '\n', pinyin: '', definitions: [], sentence: '', punct: true, br: true });
      for (const sentence of list) {
        for (const word of cut(sentence)) {
          const entry = CJK_WORD.test(word) ? lookup(word) : { word, pinyin: '', definitions: [], punct: true };
          entry.sentence = sentence;
          entry.s = number;
          result.push(entry);
        }
        number += 1;
      }
    }
    return result;
  }

  window.Dict = { load, loadMeanings, cut, lookup, wordPinyin, sentences, segmentStory, isWord: (w) => CJK_WORD.test(w) };
})();
