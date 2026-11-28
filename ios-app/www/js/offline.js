// Offline support. Everything the app reads from the server is kept in IndexedDB; reviews, reading
// positions and word changes made without a connection are queued and sent later, in order.
// config.js routes every "/api/..." fetch through Offline.request().
(function () {
  const CACHEABLE = [
    /^\/api\/(stories|books|words|decks|grammar|settings|stats)$/,
    /^\/api\/(stories|books|grammar)\/\d+$/,
    /^\/api\/stories\/\d+\/ai$/,
    /^\/api\/words\/due$/,
    /^\/api\/decks\/\d+\/words$/,
    /^\/api\/(push\/settings|settings\/ai|auth\/me|tts)$/,
    /^\/api\/hanzi\/[^/]+$/,
  ];
  const QUEUEABLE = [
    ['POST', /^\/api\/words\/(review|mark-known|bulk)$/],
    ['POST', /^\/api\/stories\/\d+\/(scroll|progress)$/],
    ['POST', /^\/api\/decks\/\d+\/words$/],
    ['DELETE', /^\/api\/decks\/\d+\/words\/-?\d+$/],
    ['POST', /^\/api\/grammar\/\d+\/score$/],
  ];
  const DAY = 86400000;
  const nowIso = () => new Date().toISOString();
  const scope = () => Config.server + '|' + Config.username;
  const cleanPath = (path) => path.replace(/[?&]download=1$/, '');
  const keyFor = (path) => (path.startsWith('/api/hanzi/') ? 'hanzi|' + path : scope() + '\n' + cleanPath(path));

  // ---------- IndexedDB ----------
  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('mr-offline', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('cache');
          req.result.createObjectStore('queue', { keyPath: 'id', autoIncrement: true });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function tx(store, mode, work) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = work(t.objectStore(store));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = t.onabort = () => reject(t.error);
    });
  }
  // Storage problems (private browsing, full disk) must never break the app.
  const quiet = (promise, fallback) => promise.catch(() => fallback);
  const readKey = (key) => quiet(tx('cache', 'readonly', (s) => s.get(key)), undefined);
  const writeKey = (key, value) => quiet(tx('cache', 'readwrite', (s) => s.put(value, key)), undefined);
  const deleteKey = (key) => quiet(tx('cache', 'readwrite', (s) => s.delete(key)), undefined);
  const allKeys = () => quiet(tx('cache', 'readonly', (s) => s.getAllKeys()), []);
  const queueAll = async () => (await quiet(tx('queue', 'readonly', (s) => s.getAll()), []))
    .filter((item) => item.scope === scope());

  const readJson = async (path) => {
    const entry = await readKey(keyFor(path));
    if (!entry) return undefined;
    try { return JSON.parse(entry.body); } catch (e) { return undefined; }
  };
  const writeJson = (path, data) => writeKey(keyFor(path), { body: JSON.stringify(data), at: Date.now() });
  // Change a cached response in place (no-op if it was never cached).
  async function patch(path, change) {
    const data = await readJson(path);
    if (data === undefined) return;
    const next = change(data);
    await writeJson(path, next === undefined ? data : next);
  }

  // ---------- connectivity ----------
  const OFFLINE_KEY = 'mr_offline_until';
  const session = {
    get: () => { try { return Number(sessionStorage.getItem(OFFLINE_KEY)) || 0; } catch (e) { return 0; } },
    set: (v) => { try { sessionStorage.setItem(OFFLINE_KEY, String(v)); } catch (e) {} },
  };
  const looksOffline = () => navigator.onLine === false || session.get() > Date.now();
  function markOffline() { session.set(Date.now() + 20000); updatePill(); }
  function markOnline() { if (session.get()) { session.set(0); updatePill(); } }

  const jsonResponse = (body, status, offline) => new Response(body, {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json' }, offline ? { 'X-MR-Offline': '1' } : {}),
  });
  const fromCache = (entry) => jsonResponse(entry.body, 200, true);

  async function offlineCopy(path) {
    // Due words are worked out from the vocabulary list, so words becoming due offline still appear.
    if (path === '/api/words/due') {
      const words = await readJson('/api/words');
      if (words) {
        const now = Date.now();
        const due = words.filter((w) => Date.parse(w.due_at) <= now)
          .sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at));
        return jsonResponse(JSON.stringify(due), 200, true);
      }
    }
    const entry = await readKey(keyFor(path));
    return entry ? fromCache(entry) : null;
  }

  async function cachedGet(path, init, send) {
    const isHanzi = path.startsWith('/api/hanzi/');
    if (isHanzi) {                       // stroke data never changes
      const entry = await readKey(keyFor(path));
      if (entry) return fromCache(entry);
    }
    if (looksOffline()) {
      const copy = await offlineCopy(path);
      if (copy) return copy;
    }
    if (!isHanzi && (await queueAll()).length) {
      await flush();
      // Changes still waiting: the local copy includes them, the server's doesn't.
      if ((await queueAll()).length) {
        const copy = await offlineCopy(path);
        if (copy) return copy;
      }
    }
    const cached = await readKey(keyFor(path));
    try {
      const res = await send(path, init, cached ? 6000 : 60000);
      if (res.ok) {
        markOnline();
        await writeKey(keyFor(path), { body: await res.clone().text(), at: Date.now() });
      } else if (res.status === 404) {
        await deleteKey(keyFor(path));
      } else if (res.status >= 500 && cached) {
        return fromCache(cached);
      }
      return res;
    } catch (err) {
      markOffline();
      const copy = await offlineCopy(path);
      if (copy) return copy;
      Config.banner("Can't reach your server, and this hasn't been downloaded for offline use.");
      throw err;
    }
  }

  // ---------- local versions of the queued changes ----------
  // Same rules as the server (backend/app/srs.py).
  function schedule(word, grade, when) {
    let { ease = 2.5, interval_days: interval = 0, repetitions: reps = 0 } = word;
    if (grade < 3) { reps = 0; interval = 1; }
    else {
      if (reps === 0) interval = 1; else if (reps === 1) interval = 6; else interval = Math.round(interval * ease * 10) / 10;
      reps += 1;
    }
    ease = Math.max(1.3, ease + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)));
    Object.assign(word, {
      ease, interval_days: interval, repetitions: reps,
      due_at: new Date(when + interval * DAY).toISOString(),
      status: reps >= 3 && interval >= 21 ? 'known' : 'learning',
    });
  }
  function makeKnown(word, when) {
    Object.assign(word, {
      status: 'known', repetitions: Math.max(word.repetitions || 0, 3),
      interval_days: Math.max(word.interval_days || 0, 30), due_at: new Date(when + 30 * DAY).toISOString(),
    });
  }
  function findOrAdd(words, data) {
    let word = words.find((w) => w.hanzi === data.hanzi);
    if (word) return { word, isNew: false };
    word = {
      id: -(Date.now() * 100 + Math.floor(Math.random() * 100)), hanzi: data.hanzi, pinyin: data.pinyin || '',
      definition: data.definition || '', sentence: data.sentence || '', status: 'learning',
      ease: 2.5, interval_days: 0, repetitions: 0, due_at: nowIso(), last_reviewed_at: null,
    };
    words.push(word);
    return { word, isNew: true };
  }

  async function applyLocally(method, path, body) {
    let m;
    if ((m = path.match(/^\/api\/words\/(review|mark-known|bulk)$/))) {
      const when = Date.parse(body.reviewed_at) || Date.now();
      await patch('/api/words', (words) => {
        if (m[1] === 'bulk') {
          (body.words || []).forEach((item) => {
            const { word } = findOrAdd(words, item);
            if (body.status === 'known') { makeKnown(word, when); word.last_reviewed_at = body.reviewed_at; }
          });
          return;
        }
        const { word } = findOrAdd(words, body);
        if (m[1] === 'review') schedule(word, body.grade, when); else makeKnown(word, when);
        word.last_reviewed_at = body.reviewed_at;
        if (body.sentence && !word.sentence) word.sentence = body.sentence;
      });
      const words = await readJson('/api/words');
      if (words) await writeJson('/api/words/due', words.filter((w) => Date.parse(w.due_at) <= Date.now()));
    } else if ((m = path.match(/^\/api\/stories\/(\d+)\/(scroll|progress)$/))) {
      const id = Number(m[1]);
      const change = (target) => {
        if (m[2] === 'scroll') { target.scroll_position = body.fraction; if (target.status === 'unread') target.status = 'reading'; }
        else target.status = body.status;
      };
      await patch(`/api/stories/${id}`, change);
      await patch('/api/stories', (list) => { const s = list.find((x) => x.id === id); if (s) change(s); });
      const story = await readJson(`/api/stories/${id}`);
      const bookId = story && story.book && story.book.id;
      if (bookId) {
        await patch(`/api/books/${bookId}`, (book) => {
          const c = (book.chapters || []).find((x) => x.id === id);
          if (c) { change(c); c.last_read_at = body.at; }
          book.continue_id = id; book.started = true;
          book.finished_count = (book.chapters || []).filter((x) => x.status === 'finished').length;
        });
        await patch('/api/books', (list) => {
          const b = list.find((x) => x.id === bookId);
          if (b) { b.continue_id = id; b.started = true; }
        });
      }
    } else if ((m = path.match(/^\/api\/grammar\/(\d+)\/score$/))) {
      await patch('/api/grammar', (list) => {
        const point = list.find((g) => g.id === Number(m[1]));
        if (!point) return;
        point.attempts += 1;
        point.best_score = Math.max(point.best_score || 0, body.correct / body.total);
      });
    } else if ((m = path.match(/^\/api\/decks\/(\d+)\/words(?:\/(-?\d+))?$/))) {
      const deckId = Number(m[1]);
      let delta = 0;
      const words = (await readJson('/api/words')) || [];
      await patch(`/api/decks/${deckId}/words`, (list) => {
        if (method === 'DELETE') {
          const next = list.filter((w) => String(w.id) !== m[2]);
          delta = next.length - list.length;
          return next;
        }
        const word = words.find((w) => (body.hanzi ? w.hanzi === body.hanzi : w.id === body.word_id));
        if (word && !list.some((w) => w.hanzi === word.hanzi)) { list.push(word); delta = 1; }
      });
      if (delta) await patch('/api/decks', (decks) => { const d = decks.find((x) => x.id === deckId); if (d) d.word_count += delta; });
    }
  }

  let applyChain = Promise.resolve();
  const apply = (method, path, body) => {
    applyChain = applyChain.then(() => applyLocally(method, path, body)).catch((e) => console.error('[offline]', e));
    return applyChain;
  };

  async function queuedWrite(method, path, init, send) {
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch (e) {}
    if (/^\/api\/words\//.test(path) && !body.reviewed_at) body.reviewed_at = nowIso();
    if (/^\/api\/stories\//.test(path) && !body.at) body.at = nowIso();
    if (method === 'POST' && /^\/api\/decks\//.test(path) && !body.hanzi) {
      // Name the word by its text: a word created offline doesn't have a server id yet.
      const word = ((await readJson('/api/words')) || []).find((w) => w.id === body.word_id);
      if (word) body.hanzi = word.hanzi;
    }
    const request = method === 'DELETE' ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };

    if ((await queueAll()).length) await flush();
    if (!(await queueAll()).length && !looksOffline()) {
      try {
        const res = await send(path, request, 8000);
        if (res.ok) { markOnline(); await apply(method, path, body); return res; }
        if (res.status < 500) return res;
      } catch (e) { markOffline(); }
    }
    try {
      if (path.endsWith('/scroll')) {     // only the latest reading position matters
        for (const old of (await queueAll()).filter((i) => i.path === path)) {
          await tx('queue', 'readwrite', (s) => s.delete(old.id));
        }
      }
      await tx('queue', 'readwrite', (s) => s.add({ scope: scope(), method, path, body: request.body || null, attempts: 0 }));
    } catch (e) {
      return jsonResponse(JSON.stringify({ detail: "Can't reach your server, and this change couldn't be saved on the device." }), 503);
    }
    await apply(method, path, body);
    updatePill();
    return jsonResponse(JSON.stringify({ ok: true, queued: true }), 200, true);
  }

  // ---------- sending the queue ----------
  let flushing = null;
  function flush() {
    if (!flushing) flushing = doFlush().finally(() => { flushing = null; updatePill(); });
    return flushing;
  }
  async function doFlush() {
    if (!Config.token || navigator.onLine === false) return false;
    let sent = 0;
    for (const item of await queueAll()) {
      let res;
      try {
        res = await window.apiSend(item.path, item.body
          ? { method: item.method, headers: { 'Content-Type': 'application/json' }, body: item.body }
          : { method: item.method }, 15000);
      } catch (e) { markOffline(); return false; }
      markOnline();
      const rejected = res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status);
      if (res.ok || rejected) {          // rejected = e.g. the story was deleted: drop it
        await quiet(tx('queue', 'readwrite', (s) => s.delete(item.id)));
        sent += 1;
      } else {
        item.attempts += 1;
        if (item.attempts >= 8) { await quiet(tx('queue', 'readwrite', (s) => s.delete(item.id))); continue; }
        await quiet(tx('queue', 'readwrite', (s) => s.put(item)));
        return false;
      }
    }
    if (sent) window.dispatchEvent(new CustomEvent('offline-synced', { detail: { sent } }));
    return true;
  }

  async function request(path, init, send) {
    const method = (init.method || 'GET').toUpperCase();
    const pathname = path.split('?')[0];
    if (method === 'GET' && CACHEABLE.some((r) => r.test(pathname))) return cachedGet(path, init, send);
    if (QUEUEABLE.some(([m, r]) => m === method && r.test(pathname))) return queuedWrite(method, pathname, init, send);
    try {
      const res = await send(path, init);
      markOnline();
      return res;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      markOffline();
      const detail = "Can't reach your server. This needs a connection (check Settings → Server).";
      return jsonResponse(JSON.stringify({ detail }), 503);
    }
  }

  // ---------- downloading for offline use ----------
  const isCJK = (ch) => /[㐀-䶿一-鿿]/.test(ch);

  async function fetchInto(path) {
    const res = await window.apiSend(path, {}, 90000);
    if (!res.ok) throw new Error(`${res.status} ${path}`);
    const text = await res.text();
    await writeKey(keyFor(path), { body: text, at: Date.now() });
    return JSON.parse(text);
  }

  async function inParallel(items, worker, tick) {
    let next = 0, failed = 0;
    async function run() {
      while (next < items.length) {
        const item = items[next++];
        try { await worker(item); } catch (e) { failed += 1; }
        tick();
      }
    }
    await Promise.all([run(), run(), run()]);
    return failed;
  }

  // what: {all: true} | {bookId} | {storyId}. onProgress(done, total, label)
  async function download(what, onProgress) {
    const report = onProgress || (() => {});
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await flush();
    if ((await queueAll()).length) throw new Error('Some changes are still waiting to sync. Connect to your server and try again.');
    report(0, 1, 'Connecting…');
    const words = await fetchInto('/api/words');
    await fetchInto('/api/words/due');
    const decks = await fetchInto('/api/decks');
    await fetchInto('/api/settings');
    const stories = await fetchInto('/api/stories');
    const books = await fetchInto('/api/books');

    const paths = decks.map((d) => `/api/decks/${d.id}/words`);
    let storyIds = [];
    if (what.all) {
      await fetchInto('/api/stats');
      await fetchInto('/api/push/settings');
      const grammar = await fetchInto('/api/grammar');
      grammar.forEach((g) => paths.push(`/api/grammar/${g.id}`));
      for (const b of books) {
        const book = await fetchInto(`/api/books/${b.id}`);
        storyIds.push(...book.chapters.map((c) => c.id));
      }
      storyIds.push(...stories.filter((s) => !s.book_id).map((s) => s.id));
    } else if (what.bookId) {
      const book = await fetchInto(`/api/books/${what.bookId}`);
      storyIds = book.chapters.map((c) => c.id);
    } else if (what.storyId) storyIds = [what.storyId];
    storyIds.forEach((id) => paths.push(`/api/stories/${id}?download=1`, `/api/stories/${id}/ai`));

    // Stroke data for handwriting reviews and drills.
    const chars = [...new Set(words.flatMap((w) => [...w.hanzi].filter(isCJK)))];
    const missing = [];
    for (const ch of chars) {
      const path = '/api/hanzi/' + encodeURIComponent(ch);
      if (!(await readKey(keyFor(path)))) missing.push(ch);
    }
    for (let i = 0; i < missing.length; i += 300) {
      try {
        await window.apiSend('/api/hanzi/prefetch', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chars: missing.slice(i, i + 300) }),
        });
      } catch (e) {}
    }

    const total = paths.length + missing.length;
    let done = 0;
    const tick = () => report(++done, total, 'Downloading…');
    const failed = await inParallel(paths, fetchInto, tick);
    const noStrokes = await inParallel(missing, (ch) => fetchInto('/api/hanzi/' + encodeURIComponent(ch)), tick);
    report(total, total, 'Done');
    return { stories: storyIds.length, failed, noStrokes };
  }

  async function downloadedStoryIds() {
    const prefix = scope() + '\n/api/stories/';
    return new Set((await allKeys()).filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length)).filter((rest) => /^\d+$/.test(rest)).map(Number));
  }
  async function clearDownloads() {
    const prefix = scope() + '\n';
    for (const key of await allKeys()) {
      if (key.startsWith(prefix) || key.startsWith('hanzi|') || key.startsWith('tts|' + scope() + '|')) await deleteKey(key);
    }
  }

  // ---------- status pill ----------
  async function updatePill() {
    if (!document.body) return;
    const waiting = (await queueAll()).length;
    let el = document.getElementById('mr-offline-pill');
    const offline = looksOffline();
    if (!offline && !waiting) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('button');
      el.id = 'mr-offline-pill';
      el.type = 'button';
      el.addEventListener('click', () => { session.set(0); flush(); });
      document.body.appendChild(el);
    }
    const count = waiting ? `${waiting} change${waiting === 1 ? '' : 's'} to sync` : '';
    el.textContent = offline ? ['Offline', count].filter(Boolean).join(' · ') : count;
  }

  // Natural-voice audio that has been played, so it can be heard again without the server.
  const audioGet = async (key) => {
    const entry = await readKey('tts|' + scope() + '|' + key);
    return entry && entry.blob;
  };
  const audioPut = (key, blob) => writeKey('tts|' + scope() + '|' + key, { blob, at: Date.now() });

  window.Offline = {
    request, flush, download, downloadedStoryIds, clearDownloads, audioGet, audioPut,
    pending: async () => (await queueAll()).length,
    isOffline: looksOffline,
  };

  document.addEventListener('DOMContentLoaded', () => { updatePill(); flush(); });
  window.addEventListener('online', () => { session.set(0); flush(); });
  window.addEventListener('offline', updatePill);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });
  setInterval(async () => { if ((await queueAll()).length && !looksOffline()) flush(); }, 25000);
})();
