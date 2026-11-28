// Where the app keeps everything: named documents on this device. In the installed app they are
// files in the app's Library folder (which iPadOS doesn't clear, and includes in device backups);
// in a browser they are kept in IndexedDB.
(function () {
  const plugins = () => (window.Capacitor && window.Capacitor.Plugins) || {};
  const files = () => {
    const c = window.Capacitor;
    return c && c.isNativePlatform && c.isNativePlatform() && plugins().Filesystem ? plugins().Filesystem : null;
  };
  const FOLDER = 'store';
  const cache = new Map();      // name -> value (or undefined) as last read or written

  // ---------- files ----------
  // Each document has two slots written in turn, so a write interrupted half way (battery, app
  // closed) can never destroy the only copy: the older slot is still there and complete.
  const sequence = new Map();
  const slot = (name, n) => `${FOLDER}/${name}.${n % 2 ? 'a' : 'b'}.json`;
  // The file plugin's "no such file". Any other failure must not look like "nothing saved yet".
  const missing = (error) => !!error && (error.code === 'OS-PLUG-FILE-0008' || /does not exist/i.test(error.message || ''));

  async function readSlot(fs, path) {
    let text;
    try { text = (await fs.readFile({ path, directory: 'LIBRARY', encoding: 'utf8' })).data; }
    catch (e) { if (missing(e)) return null; throw e; }
    try { const parsed = JSON.parse(text); return Number.isInteger(parsed.seq) ? parsed : { damaged: true }; }
    catch (e) { return { damaged: true }; }
  }
  const fileBackend = (fs) => ({
    async read(name) {
      const found = await Promise.all([readSlot(fs, slot(name, 1)), readSlot(fs, slot(name, 2))]);
      const good = found.filter((f) => f && !f.damaged).sort((a, b) => b.seq - a.seq)[0];
      // Never treat a document that can't be read as an empty one: that would overwrite it.
      if (!good && found.some(Boolean)) throw new Error(`Saved data (${name}) is damaged. Restore your latest backup in Settings.`);
      sequence.set(name, good ? good.seq : 0);
      return good ? good.data : undefined;
    },
    async write(name, data) {
      if (!sequence.has(name)) await this.read(name).catch(() => sequence.set(name, 0));
      const seq = sequence.get(name) + 1;
      sequence.set(name, seq);
      await fs.writeFile({ path: slot(name, seq), directory: 'LIBRARY', encoding: 'utf8', recursive: true, data: JSON.stringify({ seq, data }) });
    },
    async remove(name) {
      sequence.delete(name);
      for (const n of [1, 2]) {
        try { await fs.deleteFile({ path: slot(name, n), directory: 'LIBRARY' }); } catch (e) { if (!missing(e)) throw e; }
      }
    },
    async names() {
      let listed;
      try { listed = (await fs.readdir({ path: FOLDER, directory: 'LIBRARY' })).files; }
      catch (e) { if (missing(e)) return []; throw e; }
      return [...new Set(listed.map((f) => (typeof f === 'string' ? f : f.name)).map((f) => f.replace(/\.[ab]\.json$/, '')))];
    },
  });

  // ---------- IndexedDB ----------
  let opening = null;
  function database() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open('mr-data', 1);
        request.onupgradeneeded = () => { request.result.createObjectStore('docs'); request.result.createObjectStore('audio'); };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return opening;
  }
  async function tx(table, mode, work) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const t = db.transaction(table, mode);
      const request = work(t.objectStore(table));
      t.oncomplete = () => resolve(request ? request.result : undefined);
      t.onerror = t.onabort = () => reject(t.error);
    });
  }
  const browserBackend = {
    read: (name) => tx('docs', 'readonly', (s) => s.get(name)),
    write: (name, data) => tx('docs', 'readwrite', (s) => s.put(data, name)),
    remove: (name) => tx('docs', 'readwrite', (s) => s.delete(name)),
    names: () => tx('docs', 'readonly', (s) => s.getAllKeys()),
  };

  let backend = null;
  const using = () => backend || (backend = files() ? fileBackend(files()) : browserBackend);
  const copy = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

  window.Store = {
    // A private copy of the document, or `fallback` if there is none yet.
    async read(name, fallback) {
      if (!cache.has(name)) cache.set(name, await using().read(name));
      const value = cache.get(name);
      return value === undefined ? fallback : copy(value);
    },
    async write(name, value) {
      const kept = copy(value);
      cache.set(name, kept);
      try { await using().write(name, kept); }
      catch (e) {
        cache.delete(name);
        throw new Error(/quota|space/i.test(e.message || '') ? 'This device is out of storage space.' : `Couldn't save on this device. ${e.message || ''}`);
      }
    },
    async remove(name) { cache.delete(name); await using().remove(name); },
    names: () => using().names(),
    forget: () => cache.clear(),   // after another page may have changed things

    // Natural-voice audio that has been played, to hear again without the server. Safe to lose.
    audioGet: (key) => tx('audio', 'readonly', (s) => s.get(key)).then((e) => e && e.blob).catch(() => undefined),
    audioPut: (key, blob) => tx('audio', 'readwrite', (s) => s.put({ blob, at: Date.now() }, key)).catch(() => {}),
    audioClear: () => tx('audio', 'readwrite', (s) => s.clear()).catch(() => {}),
  };
  // A page brought back with the Back button must show what changed meanwhile.
  window.addEventListener('pageshow', (e) => { if (e.persisted) cache.clear(); });
})();
