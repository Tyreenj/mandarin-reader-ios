// The app's own "server": every "/api/..." request the screens make is answered here, from data
// kept on this device. Only the AI, the natural voice and signing in go to your server (server.js).
// The rules are those of the old server (backend/app/routers/), so both behave alike.
(function () {
  class Problem extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler });
  const json = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

  async function request(path, init) {
    init = init || {};
    const method = (init.method || 'GET').toUpperCase();
    const url = new URL(path, 'http://local');
    for (const r of routes) {
      const m = r.method === method && url.pathname.match(r.pattern);
      if (!m) continue;
      try {
        await ready();
        const body = typeof init.body === 'string' ? JSON.parse(init.body || '{}') : init.body || {};
        const result = await r.handler({ m, body, query: url.searchParams, init, path });
        return result instanceof Response ? result : json(result);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (e instanceof Problem) return json({ detail: e.message }, e.status);
        console.error('[local]', method, path, e);
        return json({ detail: e.message || 'Something went wrong on this device.' }, 500);
      }
    }
    return json({ detail: 'Not found' }, 404);
  }

  // ---------- documents ----------
  // Changes to one document happen one at a time, each starting from the latest version.
  const queues = new Map();
  function locked(name, work) {
    const key = name === 'words' || name === 'decks' ? 'vocabulary' : name;    // these change together
    const run = (queues.get(key) || Promise.resolve()).then(work);
    queues.set(key, run.catch(() => {}));
    return run;
  }
  const update = (name, fallback, change) => locked(name, async () => {
    const value = await Store.read(name, fallback);
    const result = change(value);
    await Store.write(name, value);
    return result;
  });
  const emptyLibrary = () => ({ stories: [], books: [] });
  const library = () => Store.read('library', emptyLibrary());
  const words = () => Store.read('words', []);
  const decks = () => Store.read('decks', []);
  const progress = () => Store.read('progress', {});
  const newMeta = () => ({ v: 1, next: { story: 1, book: 1, deck: 1, word: 1 }, seeded: [] });
  // Reserves `count` new ids and returns the first. Ids are never used again.
  const newIds = (kind, count) => update('meta', newMeta(), (meta) => {
    const first = meta.next[kind];
    meta.next[kind] += count || 1;
    return first;
  });

  let contentFile = null;
  function content() {
    if (!contentFile) {
      contentFile = fetch('data/content.json').then((r) => { if (!r.ok) throw new Error('The app is missing its built-in content.'); return r.json(); })
        .catch((e) => { contentFile = null; throw e; });
    }
    return contentFile;
  }

  const length = (text) => [...text].length;
  const storyEntry = (id, s, extra) => Object.assign({
    id, title_zh: s.title_zh, title_en: s.title_en || '', level: s.level || 'HSK2', tags: s.tags || '',
    length: length(s.body_zh), source: 'user-import', private: true, book_id: null, chapter_index: null,
  }, extra);

  // First run (and after an app update with new stories): add the built-in stories once each,
  // so ones you delete stay deleted.
  let preparing = null;
  function ready() {
    if (!preparing) {
      preparing = (async () => {
        const meta = await Store.read('meta');
        const { stories } = await content();
        const fresh = stories.filter((s) => !(meta && meta.seeded.includes(s.title_zh)));
        if (!fresh.length) return;
        const present = new Set((await library()).stories.filter((s) => s.source === 'original').map((s) => s.title_zh));
        const adding = fresh.filter((s) => !present.has(s.title_zh));
        let id = Math.max(meta ? meta.next.story : 1, 1 + Math.max(0, ...(await library()).stories.map((s) => s.id)));
        const entries = [];
        for (const s of adding) {
          await Store.write(`text-${id}`, { body: s.body_zh });
          entries.push(storyEntry(id, s, { source: 'original', private: false }));
          id += 1;
        }
        await update('library', emptyLibrary(), (lib) => { lib.stories.push(...entries); });
        await update('meta', newMeta(), (m) => { m.next.story = Math.max(m.next.story, id); m.seeded.push(...fresh.map((s) => s.title_zh)); });
      })().catch((e) => { preparing = null; throw e; });
    }
    return preparing;
  }

  // ---------- helpers shared with the other files ----------
  const now = () => new Date().toISOString();
  // A time sent with a change; missing, unreadable or future times mean "now".
  function when(value) {
    const t = Date.parse(value || '');
    return new Date(Number.isNaN(t) ? Date.now() : Math.min(t, Date.now())).toISOString();
  }
  // Imported text is shown in web pages: neutralise anything that looks like markup.
  const clean = (value) => String(value || '').replace(/</g, '＜').replace(/>/g, '＞');
  const level = (value) => (/^HSK[1-6]$/.test(value) ? value : 'HSK4');
  const text = (value, name, max) => {
    const v = String(value == null ? '' : value);
    if (!v.trim()) throw new Problem(422, `${name} is empty.`);
    if (max && v.length > max) throw new Problem(422, `${name} is too long.`);
    return v;
  };

  async function story(id) {
    const found = (await library()).stories.find((s) => s.id === Number(id));
    if (!found) throw new Problem(404, 'Story not found');
    return found;
  }
  const storyText = async (id) => (await Store.read(`text-${id}`, { body: '' })).body;
  // Heard by narration.js, which tells the voice computer.
  const libraryChanged = () => window.dispatchEvent(new Event('library-changed'));
  const newProgress = () => ({ status: 'unread', best_score: null, last_read_at: now(), scroll_position: 0 });
  const changeProgress = (id, change) => update('progress', {}, (all) => {
    const existed = !!all[id];
    const entry = all[id] || (all[id] = newProgress());
    return change(entry, existed);
  });

  // ---------- stories ----------
  route('GET', /^\/api\/stories$/, async () => {
    const [lib, seen] = await Promise.all([library(), progress()]);
    return [...lib.stories].sort((a, b) => a.level.localeCompare(b.level) || a.id - b.id).map((s) => {
      const p = seen[s.id];
      return {
        id: s.id, title_zh: s.title_zh, title_en: s.title_en, level: s.level, tags: s.tags, length: s.length,
        status: p ? p.status : 'unread', best_score: p ? p.best_score : null, private: s.private,
        book_id: s.book_id, chapter_index: s.chapter_index,
      };
    });
  });

  async function addStories(list, shared) {
    if (!list.length) return [];
    let id = await newIds('story', list.length);
    const entries = [];
    for (const s of list) {
      const item = { title_zh: text(s.title_zh, 'The title', 256), title_en: s.title_en || '', level: shared.level || s.level || 'HSK2',
        tags: shared.tags != null ? shared.tags : s.tags, body_zh: text(s.body_zh, 'The story text') };
      await Store.write(`text-${id}`, { body: item.body_zh });
      entries.push(storyEntry(id, item));
      id += 1;
    }
    await update('library', emptyLibrary(), (lib) => { lib.stories.push(...entries); });
    libraryChanged();
    return entries.map((e) => e.id);
  }
  route('POST', /^\/api\/stories$/, async ({ body }) => ({ id: (await addStories([body], {}))[0] }));
  route('POST', /^\/api\/stories\/bulk$/, async ({ body }) => ({
    ok: true, created: await addStories(body.stories || [], { level: body.level || 'HSK2', tags: body.tags || '' }),
  }));

  async function forget(ids) {
    await update('progress', {}, (all) => { ids.forEach((id) => delete all[id]); });
    for (const id of ids) { await Store.remove(`text-${id}`); await Store.remove(`ai-${id}`); }
    libraryChanged();
  }
  route('DELETE', /^\/api\/stories\/(\d+)$/, async ({ m }) => {
    const found = await story(m[1]);
    if (found.book_id) throw new Problem(400, 'This is a chapter of a book. Delete the whole book instead.');
    await update('library', emptyLibrary(), (lib) => { lib.stories = lib.stories.filter((s) => s.id !== found.id); });
    await forget([found.id]);
    return { ok: true };
  });

  async function bookContext(found) {
    if (!found.book_id) return null;
    const lib = await library();
    const book = lib.books.find((b) => b.id === found.book_id);
    if (!book) return null;
    const ids = chaptersOf(lib, book.id).map((s) => s.id);
    const at = ids.indexOf(found.id);
    return { id: book.id, title: book.title, chapter_number: at + 1, chapter_count: ids.length,
      prev_id: at > 0 ? ids[at - 1] : null, next_id: at + 1 < ids.length ? ids[at + 1] : null };
  }

  route('GET', /^\/api\/stories\/(\d+)$/, async ({ m, query }) => {
    const found = await story(m[1]);
    const [body] = await Promise.all([storyText(found.id), Dict.load()]);
    const segmented = Dict.segmentStory(body);
    let entry = (await progress())[found.id];
    // download=1 only looks at the story, without marking it as being read.
    if (!query.get('download') && (!entry || entry.status === 'unread')) {
      entry = await changeProgress(found.id, (p) => { p.status = 'reading'; return Object.assign({}, p); });
    }
    return {
      id: found.id, title_zh: found.title_zh, title_en: found.title_en, level: found.level, segmented,
      status: entry ? entry.status : 'unread', scroll_position: (entry && entry.scroll_position) || 0,
      private: found.private, book: await bookContext(found),
    };
  });

  route('POST', /^\/api\/stories\/(\d+)\/scroll$/, async ({ m, body }) => {
    const found = await story(m[1]);
    const at = when(body.at);
    return changeProgress(found.id, (p, existed) => {
      if (existed && body.at && p.last_read_at && at < p.last_read_at) return { ok: true, stale: true };
      if (!existed) p.status = 'reading';
      p.scroll_position = Math.max(0, Math.min(1, Number(body.fraction) || 0));
      p.last_read_at = at;
      return { ok: true };
    });
  });

  route('POST', /^\/api\/stories\/(\d+)\/progress$/, async ({ m, body }) => {
    const found = await story(m[1]);
    if (!['unread', 'reading', 'finished'].includes(body.status)) throw new Problem(400, 'Unknown status');
    const at = when(body.at);
    await changeProgress(found.id, (p, existed) => {
      p.status = body.status;
      p.last_read_at = existed && p.last_read_at > at ? p.last_read_at : at;
    });
    return { ok: true };
  });

  route('GET', /^\/api\/stories\/(\d+)\/ai$/, async ({ m }) => {
    const found = await story(m[1]);
    const saved = await Store.read(`ai-${found.id}`, {});
    return { analysis: saved.analysis || null, quiz: saved.quiz || null };
  });

  // ---------- books ----------
  const chaptersOf = (lib, bookId) => lib.stories.filter((s) => s.book_id === bookId).sort((a, b) => a.chapter_index - b.chapter_index);
  function chapterList(lib, bookId, seen) {
    return chaptersOf(lib, bookId).map((s) => {
      const p = seen[s.id];
      return { id: s.id, title: s.title_zh, length: s.length, status: p ? p.status : 'unread',
        scroll_position: (p && p.scroll_position) || 0, best_score: p ? p.best_score : null,
        last_read_at: (p && p.last_read_at) || null };
    });
  }
  function summary(book, chapters) {
    const total = chapters.reduce((n, c) => n + c.length, 0) || 1;
    const read = chapters.reduce((n, c) => n + c.length * (c.status === 'finished' ? 1 : c.scroll_position), 0);
    const started = chapters.filter((c) => c.last_read_at);
    let current = started.reduce((best, c) => (!best || c.last_read_at > best.last_read_at ? c : best), null);
    if (current && current.status === 'finished') current = chapters[chapters.indexOf(current) + 1] || current;
    return {
      id: book.id, title: book.title, author: book.author || '', level: book.level, tags: book.tags || '', length: total,
      chapter_count: chapters.length, finished_count: chapters.filter((c) => c.status === 'finished').length,
      progress: Math.min(1, read / total), continue_id: (current || chapters[0] || {}).id, started: !!started.length,
    };
  }
  async function ownBook(id) {
    const lib = await library();
    const book = lib.books.find((b) => b.id === Number(id));
    if (!book) throw new Problem(404, 'Book not found');
    return { lib, book };
  }
  route('GET', /^\/api\/books$/, async () => {
    const [lib, seen] = await Promise.all([library(), progress()]);
    return [...lib.books].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)
      .map((b) => summary(b, chapterList(lib, b.id, seen)));
  });
  route('GET', /^\/api\/books\/(\d+)$/, async ({ m }) => {
    const { lib, book } = await ownBook(m[1]);
    const chapters = chapterList(lib, book.id, await progress());
    return Object.assign(summary(book, chapters), { chapters });
  });
  // parsed: {title, author, chapters: [{title, text}]}
  async function addBook(parsed, bookLevel, tags) {
    const bookId = await newIds('book');
    let id = await newIds('story', parsed.chapters.length);
    const entries = [];
    for (let index = 0; index < parsed.chapters.length; index++) {
      const chapter = parsed.chapters[index];
      await Store.write(`text-${id}`, { body: chapter.text });
      entries.push(storyEntry(id, { title_zh: chapter.title, title_en: parsed.title, level: bookLevel, tags, body_zh: chapter.text },
        { source: 'epub', book_id: bookId, chapter_index: index }));
      id += 1;
    }
    // Listed only once every chapter is saved, so an interrupted import leaves no half book.
    await update('library', emptyLibrary(), (lib) => {
      lib.books.push({ id: bookId, title: parsed.title, author: parsed.author, level: bookLevel, tags, created_at: now() });
      lib.stories.push(...entries);
    });
    libraryChanged();
    return { id: bookId, title: parsed.title, chapter_count: parsed.chapters.length };
  }
  route('DELETE', /^\/api\/books\/(\d+)$/, async ({ m }) => {
    const { lib, book } = await ownBook(m[1]);
    const ids = chaptersOf(lib, book.id).map((s) => s.id);
    await update('library', emptyLibrary(), (l) => {
      l.stories = l.stories.filter((s) => s.book_id !== book.id);
      l.books = l.books.filter((b) => b.id !== book.id);
    });
    await forget(ids);
    return { ok: true };
  });

  // ---------- vocabulary ----------
  const WORD_FIELDS = ['id', 'hanzi', 'pinyin', 'definition', 'sentence', 'status', 'due_at', 'repetitions', 'ease', 'interval_days', 'last_reviewed_at'];
  const shown = (w) => Object.fromEntries(WORD_FIELDS.map((f) => [f, w[f] === undefined ? null : w[f]]));
  const DAY = 86400000;
  const later = (from, days) => new Date(Date.parse(from) + days * DAY).toISOString();
  const newWord = (id, hanzi, pinyin, definition, sentence) => ({
    id, hanzi, pinyin: pinyin || '', definition: definition || '', sentence: sentence || '', status: 'learning',
    ease: 2.5, interval_days: 0, repetitions: 0, due_at: now(), last_reviewed_at: null, created_at: now(),
  });
  function known(word, at, days = 30) {
    word.status = 'known';
    word.repetitions = Math.max(word.repetitions || 0, 3);
    word.interval_days = Math.max(word.interval_days || 0, days);
    word.due_at = later(at, days);
  }
  // A simplified SM-2 schedule (backend/app/srs.py). grade: 0 = forgot .. 5 = perfect.
  function schedule(word, grade, at) {
    let { ease = 2.5, interval_days: interval = 0, repetitions: reps = 0 } = word;
    if (grade < 3) { reps = 0; interval = 1; }
    else {
      if (reps === 0) interval = 1; else if (reps === 1) interval = 6; else interval = Math.round(interval * ease * 10) / 10;
      reps += 1;
    }
    ease = Math.max(1.3, ease + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)));
    Object.assign(word, { ease, interval_days: interval, repetitions: reps, due_at: later(at, interval),
      status: reps >= 3 && interval >= 21 ? 'known' : 'learning' });
  }
  // An older change must not overwrite a newer review.
  const outdated = (word, sent, at) => !!(sent && word.last_reviewed_at && at <= word.last_reviewed_at);

  // Finds a deck by id, or by name (making it if new). Changes `list`; returns the deck or null.
  function deckFor(list, deckId, name, next) {
    if (deckId) {
      const deck = list.find((d) => d.id === Number(deckId));
      if (!deck) throw new Problem(404, 'Deck not found');
      return deck;
    }
    const wanted = String(name || '').trim().slice(0, 128);
    if (!wanted) return null;
    let deck = list.find((d) => d.name === wanted);
    if (!deck) { deck = { id: next.deck++, name: wanted, created_at: now(), words: [] }; list.push(deck); }
    return deck;
  }
  const link = (deck, word) => { if (!deck.words.includes(word.id)) deck.words.push(word.id); };
  // Words and decks changed together. `next` hands out their ids; if the change throws, nothing
  // is saved.
  const changeVocabulary = (change) => locked('words', () => locked('meta', async () => {
    const [meta, list, deckList] = await Promise.all([Store.read('meta', newMeta()), words(), decks()]);
    const before = JSON.stringify(deckList);
    const result = change(list, deckList, meta.next);
    await Store.write('meta', meta);        // first, so an id can never be handed out twice
    await Store.write('words', list);
    if (JSON.stringify(deckList) !== before) await Store.write('decks', deckList);
    return result;
  }));

  route('GET', /^\/api\/words$/, async () => (await words()).sort((a, b) => a.due_at.localeCompare(b.due_at)).map(shown));
  route('GET', /^\/api\/words\/due$/, async () => {
    const at = now();
    return (await words()).filter((w) => w.due_at <= at).sort((a, b) => a.due_at.localeCompare(b.due_at)).map(shown);
  });

  async function oneWord(body, change) {
    const hanzi = text(body.hanzi, 'The word', 32);
    const at = when(body.reviewed_at);
    return changeVocabulary((list, deckList, next) => {
      let word = list.find((w) => w.hanzi === hanzi);
      const isNew = !word;
      if (isNew) { word = newWord(next.word++, hanzi, body.pinyin, body.definition, body.sentence); list.push(word); }
      return change(word, at, isNew);
    });
  }
  route('POST', /^\/api\/words\/review$/, ({ body }) => oneWord(body, (word, at, isNew) => {
    if (!isNew && outdated(word, body.reviewed_at, at)) return { ok: true, status: word.status, interval_days: word.interval_days, stale: true };
    schedule(word, Math.max(0, Math.min(5, Number(body.grade) || 0)), at);
    word.last_reviewed_at = at;
    if (body.pinyin) word.pinyin = body.pinyin;
    if (body.definition) word.definition = body.definition;
    if (body.sentence && !word.sentence) word.sentence = body.sentence;
    return { ok: true, status: word.status, interval_days: word.interval_days };
  }));
  route('POST', /^\/api\/words\/mark-known$/, ({ body }) => oneWord(body, (word, at, isNew) => {
    if (!isNew && outdated(word, body.reviewed_at, at)) return { ok: true, stale: true };
    known(word, at);
    word.last_reviewed_at = at;
    if (body.sentence && !word.sentence) word.sentence = body.sentence;
    return { ok: true };
  }));

  route('POST', /^\/api\/words\/bulk$/, async ({ body }) => {
    const status = body.status || 'learning';
    if (!['learning', 'known'].includes(status)) throw new Problem(400, "Status must be 'learning' or 'known'");
    const items = body.words || [];
    if (items.length > 500) throw new Problem(422, 'Too many words at once.');
    items.forEach((w) => text(w.hanzi, 'A word', 32));
    const at = when(body.reviewed_at);
    return changeVocabulary((list, deckList, next) => {
      const deck = deckFor(deckList, body.deck_id, body.deck_name, next);
      const mine = new Map(list.map((w) => [w.hanzi, w]));
      let added = 0, updated = 0;
      for (const item of items) {
        let word = mine.get(item.hanzi);
        if (!word) {
          word = newWord(next.word++, item.hanzi, item.pinyin, item.definition, item.sentence);
          list.push(word); mine.set(word.hanzi, word); added += 1;
          if (status === 'known') known(word, at);
        } else if (status === 'known' && !outdated(word, body.reviewed_at, at)) {
          known(word, at); word.last_reviewed_at = at; updated += 1;
        }
        if (deck) link(deck, word);
      }
      return { ok: true, added, updated, deck_id: deck ? deck.id : null };
    });
  });

  route('POST', /^\/api\/words\/import$/, async ({ body }) => {
    const source = String(body.text || '');
    const status = body.status || 'known';
    if (source.length > 3000000) throw new Problem(413, 'That file is too large (limit about 3 million characters).');
    if (!['learning', 'known'].includes(status)) throw new Problem(400, "Status must be 'learning' or 'known'");
    const { rows, invalid } = WordFiles.parse(source);
    if (!rows.length) throw new Problem(400, 'No Chinese words were found in that text.');
    await Dict.load();
    return changeVocabulary((list, deckList, next) => {
      const target = deckFor(deckList, body.deck_id, body.deck_name, next);
      const mine = new Map(list.map((w) => [w.hanzi, w]));
      let added = 0, updated = 0, skipped = 0;
      for (const row of rows) {
        let word = mine.get(row.hanzi);
        const isNew = !word;
        if (isNew) {
          const found = !row.pinyin || !row.definition ? Dict.lookup(row.hanzi) : null;
          word = newWord(next.word++, row.hanzi, (row.pinyin || found.pinyin).slice(0, 128),
            (row.definition || found.definitions.join('; ')).slice(0, 512), row.sentence || '');
          list.push(word); mine.set(word.hanzi, word); added += 1;
        } else if (body.overwrite) {
          for (const field of ['pinyin', 'definition', 'sentence']) if (row[field]) word[field] = row[field];
          updated += 1;
        } else skipped += 1;

        if (isNew || body.overwrite) {
          if (row.schedule) Object.assign(word, row.schedule);       // a backup keeps its review dates
          else if ((row.status || status) === 'known') {
            // Spread future reviews so a large list doesn't all come due on one day.
            const days = 21 + Math.floor(Math.random() * 70);
            Object.assign(word, { status: 'known', repetitions: 3, interval_days: days, due_at: later(now(), days) });
          } else Object.assign(word, { status: 'learning', repetitions: 0, interval_days: 0, due_at: now() });
        }
        if (target) link(target, word);
        for (const name of row.decks || []) { const deck = deckFor(deckList, null, name, next); if (deck) link(deck, word); }
      }
      return { ok: true, added, updated, skipped, invalid };
    });
  });

  route('GET', /^\/api\/words\/export$/, async ({ query }) => {
    const format = query.get('format') || 'csv';
    if (!['csv', 'anki'].includes(format)) throw new Problem(400, "Format must be 'csv' or 'anki'");
    let list = (await words()).sort((a, b) => a.id - b.id);
    const deckList = await decks();
    if (query.get('deck_id')) {
      const deck = deckFor(deckList, query.get('deck_id'), null);
      list = list.filter((w) => deck.words.includes(w.id));
    }
    const file = WordFiles.build(format, list, deckList);
    return new Response(file.text, { status: 200, headers: { 'Content-Type': file.type, 'Content-Disposition': `attachment; filename="${file.name}"` } });
  });

  route('POST', /^\/api\/words\/pinyin$/, async ({ body }) => {
    await Dict.load();
    return { pinyin: (body.texts || []).slice(0, 50).map((t) => Dict.wordPinyin(String(t).slice(0, 200))) };
  });

  // ---------- decks ----------
  const findDeck = async (id) => deckFor(await decks(), id, null);
  route('GET', /^\/api\/decks$/, async () => {
    const mine = new Set((await words()).map((w) => w.id));
    return (await decks()).map((d) => ({ id: d.id, name: d.name, word_count: d.words.filter((id) => mine.has(id)).length }));
  });
  route('POST', /^\/api\/decks$/, async ({ body }) => {
    const name = String(body.name || '').trim();
    if (!name) throw new Problem(400, "Deck name can't be empty");
    const id = await newIds('deck');
    await update('decks', [], (list) => { list.push({ id, name: name.slice(0, 128), created_at: now(), words: [] }); });
    return { id, name: name.slice(0, 128), word_count: 0 };
  });
  route('DELETE', /^\/api\/decks\/(\d+)$/, async ({ m }) => {
    const deck = await findDeck(m[1]);
    await update('decks', [], (list) => { list.splice(list.findIndex((d) => d.id === deck.id), 1); });
    return { ok: true };
  });
  route('GET', /^\/api\/decks\/(\d+)\/words$/, async ({ m }) => {
    const deck = await findDeck(m[1]);
    return (await words()).filter((w) => deck.words.includes(w.id)).map((w) => {
      const { ease, interval_days: interval, last_reviewed_at: reviewed, ...rest } = shown(w);
      return rest;
    });
  });
  route('POST', /^\/api\/decks\/(\d+)\/words$/, async ({ m, body }) => {
    await findDeck(m[1]);
    const word = (await words()).find((w) => (body.hanzi ? w.hanzi === body.hanzi : w.id === Number(body.word_id)));
    if (!word) throw new Problem(404, 'Word not found');
    await update('decks', [], (list) => link(deckFor(list, m[1]), word));
    return { ok: true };
  });
  route('DELETE', /^\/api\/decks\/(\d+)\/words\/(-?\d+)$/, async ({ m }) => {
    await findDeck(m[1]);
    await update('decks', [], (list) => { const d = deckFor(list, m[1]); d.words = d.words.filter((id) => id !== Number(m[2])); });
    return { ok: true };
  });

  // ---------- progress figures ----------
  // The day on this device's calendar.
  const day = (value) => { const d = new Date(value); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  route('GET', /^\/api\/stats$/, async () => {
    const [list, seen, lib] = await Promise.all([words(), progress(), library()]);
    const rows = Object.entries(seen);
    const byLevel = {};
    let finished = 0;
    for (const [id, p] of rows) {
      if (p.status !== 'finished') continue;
      finished += 1;
      const s = lib.stories.find((x) => x.id === Number(id));
      if (s) byLevel[s.level] = (byLevel[s.level] || 0) + 1;
    }
    const since = Date.now() - 30 * DAY, daily = {};
    for (const w of list) if (w.created_at && Date.parse(w.created_at) >= since) daily[day(w.created_at)] = (daily[day(w.created_at)] || 0) + 1;
    const active = new Set();
    for (const w of list) { const t = w.last_reviewed_at || w.created_at; if (t) active.add(day(t)); }
    for (const [, p] of rows) if (p.last_read_at) active.add(day(p.last_read_at));
    let streak = 0;
    for (const d = new Date(); active.has(day(d)); d.setDate(d.getDate() - 1)) streak += 1;
    const knownCount = list.filter((w) => w.status === 'known').length;
    return {
      words_known: knownCount, words_learning: list.length - knownCount, words_total: list.length,
      stories_finished: finished, stories_total: rows.length, stories_by_level: byLevel,
      daily_new_words: Object.keys(daily).sort().map((date) => ({ date, count: daily[date] })), reading_streak_days: streak,
    };
  });

  // ---------- settings ----------
  const THEME = { paper: '#F2F0E6', paper_raised: '#FBFAF5', ink: '#22252B', seal: '#B23A2E', jade: '#4F7566', amber: '#B8863B' };
  const NOTIFY = { daily_reminder_enabled: false, daily_reminder_time: '09:00', due_words_alert_enabled: false };
  const settings = () => Store.read('settings', {});
  route('GET', /^\/api\/settings$/, async () => ({ theme: Object.assign({}, THEME, (await settings()).theme), defaults: THEME }));
  route('POST', /^\/api\/settings$/, async ({ body }) => {
    const theme = await update('settings', {}, (s) => {
      s.theme = Object.assign({}, s.theme);
      for (const key of Object.keys(THEME)) if (/^#[0-9a-f]{6}$/i.test(body[key] || '')) s.theme[key] = body[key];
      return s.theme;
    });
    return { ok: true, theme: Object.assign({}, THEME, theme) };
  });
  route('POST', /^\/api\/settings\/reset$/, async () => { await update('settings', {}, (s) => { s.theme = {}; }); return { ok: true, theme: THEME }; });
  route('GET', /^\/api\/push\/settings$/, async () => Object.assign({}, NOTIFY, (await settings()).notify));
  route('POST', /^\/api\/push\/settings$/, async ({ body }) => {
    await update('settings', {}, (s) => {
      s.notify = Object.assign({}, s.notify);
      for (const key of Object.keys(NOTIFY)) if (typeof body[key] === typeof NOTIFY[key]) s.notify[key] = body[key];
    });
    return { ok: true };
  });

  // ---------- grammar (the built-in exercises are marked by the screen itself) ----------
  async function grammarPoint(id) {
    const point = (await content()).grammar.find((g) => g.id === Number(id));
    if (!point) throw new Problem(404, 'Grammar point not found');
    return point;
  }
  route('GET', /^\/api\/grammar$/, async () => {
    const done = await Store.read('grammar', {});
    return [...(await content()).grammar].sort((a, b) => a.level.localeCompare(b.level) || a.id - b.id).map((g) => {
      const p = done[g.title_zh];
      return { id: g.id, title_zh: g.title_zh, title_en: g.title_en, level: g.level, attempts: p ? p.attempts : 0,
        best_score: p ? p.best_score : null, exercise_count: g.exercises.length };
    });
  });
  route('GET', /^\/api\/grammar\/(\d+)$/, async ({ m }) => grammarPoint(m[1]));
  // Progress is kept by title, so it stays attached when an app update changes the list.
  const recordGrammar = (point, score) => update('grammar', {}, (all) => {
    const p = all[point.title_zh] || (all[point.title_zh] = { attempts: 0, best_score: null });
    p.attempts += 1;
    p.last_practiced_at = now();
    if (p.best_score === null || score > p.best_score) p.best_score = score;
    return { attempts: p.attempts, best_score: p.best_score };
  });
  route('POST', /^\/api\/grammar\/(\d+)\/score$/, async ({ m, body }) => {
    const point = await grammarPoint(m[1]);
    const { correct, total } = body;
    if (!Number.isInteger(correct) || !Number.isInteger(total) || total < 1 || total > 500 || correct < 0 || correct > total) {
      throw new Problem(422, 'That score is not possible.');
    }
    return recordGrammar(point, correct / total);
  });

  // ---------- handwriting strokes ----------
  // The build packs them into 256 files (scripts/pack-strokes.mjs). A browser preview may not have
  // them; then your server is asked, if connected.
  const strokeFiles = new Map();
  async function strokes(ch) {
    const name = (ch.codePointAt(0) % 256).toString(16).padStart(2, '0');
    if (!strokeFiles.has(name)) strokeFiles.set(name, fetch(`data/hanzi/${name}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    const file = await strokeFiles.get(name);
    return file ? file[ch] || null : undefined;      // undefined: this copy of the app has no stroke files
  }
  const isHanzi = (ch) => /^[\u3400-\u4dbf\u4e00-\u9fff]$/.test(ch);
  route('GET', /^\/api\/hanzi\/([^/]+)$/, async ({ m, path }) => {
    const ch = decodeURIComponent(m[1]);
    if (!isHanzi(ch)) throw new Problem(400, 'Provide a single Chinese character');
    const found = await strokes(ch);
    if (found) return found;
    if (found === undefined && window.Server && Server.configured()) return (await Server.call(path, {}, 20000)).json();
    throw new Problem(404, 'No stroke data for this character');
  });
  route('POST', /^\/api\/hanzi\/prefetch$/, async ({ body }) => {
    const chars = [...new Set((body.chars || []).flatMap((s) => [...String(s)]).filter(isHanzi))].sort().slice(0, 300);
    const ok = [], missing = [];
    for (const ch of chars) {
      const found = await strokes(ch);
      (found || (found === undefined && window.Server && Server.configured()) ? ok : missing).push(ch);
    }
    return { ok, missing };
  });

  window.Local = {
    request, route, Problem, update, ready, content, library, words, decks, progress, story, storyText, changeProgress,
    addBook, grammarPoint, recordGrammar, clean, level, text, now, when,
    forget: () => { preparing = null; },
  };
})();
