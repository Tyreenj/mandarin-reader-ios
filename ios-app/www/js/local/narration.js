// Sends each story to your server once, so the voice computer can narrate it in the background -
// when it's added, and then it carries on whether or not the app is open. Deleted stories are
// withdrawn. Only the sentences and the title are sent.
(function () {
  const CJK = /[㐀-䶿一-鿿]/;
  const enabled = () => { try { return localStorage.getItem('mr_narration') !== 'off'; } catch (e) { return true; } };

  // Exactly the pieces of text the reader asks the voice for, so its requests find the stored audio.
  const sentencesOf = (body) => Dict.sentences(body).filter((s) => CJK.test(s))
    .flatMap((s) => Speech.pieces(s)).map((s) => s.trim()).filter(Boolean).slice(0, 20000);

  const send = (method, url, body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // What this device has sent: {story id: {sig, key}}.
  const record = (change) => Local.update('narration', {}, (saved) => { saved.sent = saved.sent || {}; change(saved.sent); });

  async function once() {
    await Local.ready();
    const res = await fetch('/api/narration');
    if (!res.ok) return;
    const there = new Set(Object.keys((await res.json()).stories || {}));
    const stories = [...(await Local.library()).stories].sort((a, b) => a.id - b.id);
    const sent = (await Store.read('narration', {})).sent || {};

    const present = new Set(stories.map((s) => String(s.id)));
    const gone = Object.keys(sent).filter((id) => !present.has(id));
    if (gone.length) {
      const kept = new Set(Object.entries(sent).filter(([id]) => present.has(id)).map(([, v]) => v.key));
      const keys = gone.map((id) => sent[id].key).filter((key) => key && !kept.has(key));
      if (keys.length && !(await send('POST', '/api/narration/forget', { keys })).ok) return;
      await record((all) => gone.forEach((id) => delete all[id]));
    }

    for (const s of stories) {
      if (!enabled()) return;
      const sig = `${s.length}|${s.title_zh}`;
      const known = sent[s.id];
      if (known && known.sig === sig && (!known.key || there.has(known.key))) continue;
      const sentences = sentencesOf(await Local.storyText(s.id));
      let key = null;
      if (sentences.length) {
        const title = s.book_id && s.title_en ? `${s.title_en} · ${s.title_zh}` : s.title_zh;
        const added = await send('PUT', '/api/narration/stories', { title: title.slice(0, 300), sentences });
        if (!added.ok && added.status !== 422) return;          // try again on a later screen
        if (added.ok) { key = (await added.json()).key; there.add(key); }
      }
      await record((all) => { all[s.id] = { sig, key }; });
    }
  }

  let running = false, again = false;
  async function sync() {
    if (!enabled() || !window.Server || !Server.configured() || !window.Speech) return;
    if (running) { again = true; return; }
    running = true;
    try { do { again = false; await once(); } while (again); }
    catch (e) { console.warn('[narration]', e.message); }
    running = false;
  }

  let soon = null;
  const later = (delay) => { clearTimeout(soon); soon = setTimeout(sync, delay); };
  window.addEventListener('library-changed', () => later(500));
  window.addEventListener('online', () => later(2000));
  document.addEventListener('DOMContentLoaded', () => later(1500));

  window.Narration = { sync, enabled, sentencesOf, set enabledSetting(on) {
    try { localStorage.setItem('mr_narration', on ? 'on' : 'off'); } catch (e) {}
    if (on) sync();
  } };
})();
