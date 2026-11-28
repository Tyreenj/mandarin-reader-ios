// "How hard is this chapter?" — compares a chapter's words with your vocabulary. Worked out on
// the device, so it also works offline.
(function () {
  const isWord = (t) => !t.punct;

  function analyze(segmented, words) {
    const status = new Map(words.map((w) => [w.hanzi, w.status]));
    const unique = new Map();
    let total = 0, known = 0, learning = 0;
    segmented.filter(isWord).forEach((t) => {
      total += 1;
      const s = status.get(t.word);
      if (s === 'known') known += 1; else if (s) learning += 1;
      let entry = unique.get(t.word);
      if (!entry) {
        entry = {
          hanzi: t.word, pinyin: t.pinyin || '', definition: (t.definitions || []).slice(0, 4).join('; '),
          sentence: t.sentence || '', count: 0, status: s || 'new',
        };
        unique.set(t.word, entry);
      }
      entry.count += 1;
    });
    const list = [...unique.values()];
    const fresh = list.filter((w) => w.status === 'new')
      // words with a dictionary meaning first (the rest are mostly names), then by frequency
      .sort((a, b) => (!!b.definition - !!a.definition) || (b.count - a.count));
    const percent = (n) => (total ? Math.round((n / total) * 100) : 0);
    return {
      total, known, learning, knownPct: percent(known), learningPct: percent(learning),
      uniqueTotal: list.length, uniqueKnown: list.filter((w) => w.status === 'known').length,
      uniqueLearning: list.filter((w) => w.status !== 'known' && w.status !== 'new').length,
      newWords: fresh,
    };
  }

  const rating = (pct) => (pct >= 95 ? 'Comfortable — good for relaxed reading'
    : pct >= 90 ? 'Just right — a few new words to learn'
      : pct >= 80 ? 'Challenging — study the common new words first'
        : 'Hard — expect to look up many words');

  const json = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(await UI.detail(res, 'Could not load your words.'));
    return res.json();
  };

  // title: chapter name; segmented: tokens; onChange(words) after words are added/marked.
  async function open(title, segmented, onChange) {
    const sheet = UI.sheet('How hard is this?');
    sheet.body.innerHTML = '<p class="section-desc">Counting words…</p>';
    let words, decks;
    try { [words, decks] = await Promise.all([json('/api/words'), json('/api/decks').catch(() => [])]); }
    catch (e) { sheet.body.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }

    function render() {
      const r = analyze(segmented, words);
      const top = r.newWords.slice(0, 40);
      const newPct = Math.max(0, 100 - r.knownPct - r.learningPct);
      const deckName = `${title} words`.slice(0, 100);
      sheet.body.innerHTML = `
        <div class="diff-headline">${r.knownPct}% known</div>
        <div>${rating(r.knownPct)}</div>
        <div class="diff-meter"><span class="k" style="width:${r.knownPct}%"></span><span class="l" style="width:${r.learningPct}%"></span><span class="n" style="width:${newPct}%"></span></div>
        <div class="diff-legend"><span><i style="background:var(--jade)"></i>known ${r.knownPct}%</span><span><i style="background:var(--amber)"></i>learning ${r.learningPct}%</span><span><i style="background:var(--seal)"></i>new ${newPct}%</span></div>
        <p class="section-desc" style="margin:10px 0 0">${r.total} words, ${r.uniqueTotal} different: ${r.uniqueKnown} known, ${r.uniqueLearning} learning, ${r.newWords.length} new.</p>
        ${r.known === 0 ? '<p class="section-desc">Tip: import words you already know (Vocabulary → Import &amp; export) to make this accurate.</p>' : ''}
        ${!top.length ? '<p class="empty">No new words — you are tracking everything here.</p>' : `
        <h3 style="font-size:15px;margin:18px 0 4px">Most common new words</h3>
        <label class="check-row"><input type="checkbox" class="pick-all"> Select all ${top.length}</label>
        <ul class="pick-list">${top.map((w, i) => `
          <li><label><input type="checkbox" class="pick" data-i="${i}" ${i < 10 && w.definition ? 'checked' : ''}>
            <span class="zh">${esc(w.hanzi)}</span>
            <span class="info"><b>${esc(w.pinyin)}</b>${esc(w.definition || 'not in the dictionary (possibly a name)')}</span>
            <span class="count">×${w.count}</span></label></li>`).join('')}</ul>
        <div class="field-row"><label class="field">Put them in a deck
          <select class="deck-pick"><option value="">No deck</option><option value="new">New deck: ${esc(deckName)}</option>
          ${decks.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label></div>
        <div class="btn-row" style="margin-top:14px">
          <button type="button" class="btn btn-primary" data-status="learning">Study these</button>
          <button type="button" class="btn" data-status="known">I already know these</button>
        </div>`}`;
      const all = sheet.body.querySelector('.pick-all');
      if (all) all.addEventListener('change', () => sheet.body.querySelectorAll('.pick').forEach((c) => { c.checked = all.checked; }));
      sheet.body.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => add(top, b.dataset.status)));
    }

    async function add(top, status) {
      const chosen = [...sheet.body.querySelectorAll('.pick:checked')].map((c) => top[c.dataset.i]);
      if (!chosen.length) { UI.toast('Select at least one word.'); return; }
      const deck = sheet.body.querySelector('.deck-pick').value;
      const body = {
        status,
        words: chosen.map(({ hanzi, pinyin, definition, sentence }) => ({ hanzi, pinyin, definition, sentence })),
      };
      if (deck === 'new') body.deck_name = `${title} words`.slice(0, 100);
      else if (deck) body.deck_id = Number(deck);
      sheet.body.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      const res = await fetch('/api/words/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) { UI.toast(await UI.detail(res, 'Could not save those words.')); render(); return; }
      const queued = res.headers.get('X-MR-Offline');
      try { [words, decks] = await Promise.all([json('/api/words'), json('/api/decks').catch(() => decks)]); } catch (e) {}
      render();
      UI.toast(`${chosen.length} word${chosen.length === 1 ? '' : 's'} saved${queued ? ' on this device; will sync later' : ''}.`);
      if (onChange) onChange(words);
    }
    render();
  }

  window.Difficulty = { analyze, open, rating };
})();
