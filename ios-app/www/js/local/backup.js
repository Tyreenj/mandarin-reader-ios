// All your data as one file (to keep somewhere safe), restoring it, and copying over what an
// older version of the app kept on your server.
(function () {
  const KIND = 'mandarin-reader-backup';
  const PER_STORY = /^(text|ai)-\d+$/;
  const SINGLE = ['meta', 'library', 'progress', 'words', 'decks', 'grammar', 'settings'];
  const fail = (message) => { throw new Error(message); };
  // Things kept by the screens themselves that are worth carrying over.
  const PREFS = ['mr_reader', 'mr_drills', 'mr_grammar', 'mr_voice_range', 'mr_appearance'];
  const read = (key) => { try { return localStorage.getItem(key); } catch (e) { return null; } };

  async function create() {
    await Local.ready();
    const documents = {};
    for (const name of await Store.names()) {
      if (!SINGLE.includes(name) && !PER_STORY.test(name)) continue;
      const value = await Store.read(name);
      if (value !== undefined) documents[name] = value;
    }
    const preferences = {};
    for (const key of PREFS) if (read(key) !== null) preferences[key] = read(key);
    return { kind: KIND, version: 1, made: new Date().toISOString(), documents, preferences };
  }

  const isList = Array.isArray;
  const isObject = (v) => !!v && typeof v === 'object' && !isList(v);
  // Looks the whole file over before anything is replaced.
  function check(backup) {
    if (!isObject(backup) || backup.kind !== KIND || !isObject(backup.documents)) fail("That isn't a Mandarin Reader backup.");
    if (backup.version !== 1) fail('That backup was made by a newer version of the app. Update the app first.');
    const d = backup.documents;
    const shapes = isObject(d.meta) && isObject(d.meta.next) && isList(d.meta.seeded) && isObject(d.library)
      && isList(d.library.stories) && isList(d.library.books)
      && isList(d.words || []) && isList(d.decks || []) && isObject(d.progress || {}) && isObject(d.grammar || {});
    if (!shapes) fail('That backup is incomplete or damaged.');
    for (const s of d.library.stories) {
      if (!Number.isInteger(s.id) || typeof s.title_zh !== 'string') fail('That backup is incomplete or damaged.');
      if (!d[`text-${s.id}`] || typeof d[`text-${s.id}`].body !== 'string') fail('That backup is missing the text of some stories.');
    }
    return { stories: d.library.stories.filter((s) => !s.book_id).length, books: d.library.books.length, words: (d.words || []).length };
  }

  // Replaces everything on this device with the backup.
  async function restore(backup) {
    check(backup);
    const d = backup.documents;
    const wanted = Object.keys(d).filter((n) => SINGLE.includes(n) || PER_STORY.test(n));
    // New files first and the library last: if this is interrupted, restoring again finishes it.
    const order = (n) => (n === 'library' ? 2 : n === 'meta' ? 1 : 0);
    wanted.sort((a, b) => order(a) - order(b));
    for (const name of wanted) await Store.write(name, d[name]);
    for (const name of await Store.names()) {
      if ((SINGLE.includes(name) || PER_STORY.test(name)) && !wanted.includes(name)) await Store.remove(name);
    }
    for (const key of PREFS) {
      const value = (backup.preferences || {})[key];
      try { if (typeof value === 'string') localStorage.setItem(key, value); } catch (e) {}
    }
    Local.forget();
    await Local.ready();
    const theme = (await Store.read('settings', {})).theme;
    Theme.setCustom(theme && Object.keys(theme).length ? theme : null);
    window.dispatchEvent(new Event('library-changed'));
  }

  // The server's export, in the shape of a backup.
  async function fromServer() {
    const res = await Server.call('/api/export', {}, 180000);
    const data = await res.json();
    if (!data || data.version !== 1 || !isList(data.stories)) fail('Your server sent something unexpected. Update it and try again.');
    await Local.ready();
    const mine = await Store.read('meta');
    const documents = {};
    const stories = data.stories.map((s) => {
      documents[`text-${s.id}`] = { body: s.body_zh };
      return { id: s.id, title_zh: s.title_zh, title_en: s.title_en, level: s.level, tags: s.tags, length: [...s.body_zh].length,
        source: s.source, private: s.private, book_id: s.book_id, chapter_index: s.chapter_index };
    });
    const progress = {};
    for (const p of data.progress) {
      progress[p.story_id] = { status: p.status, best_score: p.best_score, last_read_at: p.last_read_at, scroll_position: p.scroll_position };
      if (p.analysis || p.quiz) documents[`ai-${p.story_id}`] = { analysis: p.analysis || undefined, quiz: p.quiz || undefined };
    }
    const next = (list) => 1 + Math.max(0, ...list.map((x) => x.id));
    Object.assign(documents, {
      meta: { v: 1, next: { story: next(stories), book: next(data.books), deck: next(data.decks), word: next(data.words) }, seeded: mine.seeded },
      library: { stories, books: data.books },
      progress, words: data.words, decks: data.decks,
      grammar: Object.fromEntries(data.grammar.map(({ title_zh: title, ...p }) => [title, p])),
      settings: { theme: data.theme || {}, notify: data.notify || {} },
    });
    return { kind: KIND, version: 1, made: new Date().toISOString(), documents };
  }

  // Remembered for the "back up soon" reminder.
  const noteBackup = () => Local.update('device', {}, (d) => { d.backedUp = new Date().toISOString(); });
  const lastBackup = async () => (await Store.read('device', {})).backedUp || null;
  // Whether there is anything of the person's own that would be lost.
  async function hasOwnData() {
    const [lib, words] = await Promise.all([Local.library(), Local.words()]);
    return words.length > 0 || lib.books.length > 0 || lib.stories.some((s) => s.source !== 'original');
  }

  window.Backup = { create, check, restore, fromServer, noteBackup, lastBackup, hasOwnData };
})();
