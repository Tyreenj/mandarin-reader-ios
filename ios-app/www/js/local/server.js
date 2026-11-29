// The only things that use your server: the AI, the natural voice, and signing in to it.
// Everything they need is sent with the request; the results are saved on this device.
(function () {
  const { route, Problem } = Local;
  const NEEDS = 'This needs your AI server. Connect to it in Settings → AI & voice server.';
  const UNREACHABLE = "Can't reach your AI server. Check Wi-Fi, and that the server is running.";

  const configured = () => !!(Config.server && Config.token);
  let seen = { at: 0, server: '' };

  // A quick knock first: an address that isn't there would otherwise be waited on for minutes.
  async function reachable() {
    if (navigator.onLine === false) return false;
    if (seen.server === Config.server && Date.now() - seen.at < 15000) return true;
    try {
      const res = await window.apiSend('/api/health', {}, 4000);
      if (!res.ok) return false;
      seen = { at: Date.now(), server: Config.server };
      return true;
    } catch (e) { return false; }
  }

  // Sends a request to the server and returns its reply, or throws with a message for the user.
  async function call(path, init, timeout) {
    if (!configured()) throw new Problem(503, NEEDS);
    if (!(await reachable())) throw new Problem(503, UNREACHABLE);
    if (init && init.signal && init.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    let res;
    try { res = await window.apiSend(path, init || {}, timeout); }
    catch (e) {
      if (e.name === 'AbortError' && init && init.signal && init.signal.aborted) throw e;
      seen.at = 0;
      throw new Problem(503, UNREACHABLE);
    }
    if (res.status === 401) {
      Config.token = '';
      throw new Problem(503, 'Your sign-in to the AI server has expired. Sign in again in Settings.');
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.clone().json()).detail; } catch (e) {}
      if (res.status === 404 && (!detail || detail === 'Not Found')) detail = 'Your server is out of date. Update it to use this.';
      throw new Problem(res.status, typeof detail === 'string' && detail ? detail : 'The server could not do that.');
    }
    return res;
  }
  const post = (body, signal) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const ask = async (path, body, signal) => (await call(path, body === undefined ? { signal } : post(body, signal))).json();

  // ---------- passed straight on ----------
  const relay = async ({ body, init, path }) => ask(path, init.method === 'POST' ? body : undefined, init.signal);
  for (const pattern of [/^\/api\/words\/(define|explain)$/, /^\/api\/stories\/extract$/, /^\/api\/chat\/message$/,
    /^\/api\/settings\/ai\/(reset|test)$/]) route('POST', pattern, relay);
  route('GET', /^\/api\/settings\/ai$/, relay);
  route('POST', /^\/api\/settings\/ai$/, relay);

  // Voice conversation and background narration.
  const pass = async ({ body, init, path }) => {
    const method = (init.method || 'GET').toUpperCase();
    const request = method === 'GET' || method === 'DELETE' ? { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return (await call(path, Object.assign(request, { signal: init.signal }), 30000)).json();
  };
  route('GET', /^\/api\/narration$/, pass);
  route('PUT', /^\/api\/narration\/stories$/, pass);
  route('POST', /^\/api\/narration\/(forget|pause|retry)$/, pass);
  route('POST', /^\/api\/tts\/voice$/, pass);
  route('POST', /^\/api\/voice\/session$/, pass);
  // A reply arrives piece by piece, so the response itself is handed on (no time limit; the screen
  // cancels it to interrupt).
  route('POST', /^\/api\/voice\/turn$/, ({ body, init }) => call('/api/voice/turn', post(body, init.signal)));

  // ---------- the AI, with what's on this device ----------
  route('POST', /^\/api\/stories\/(\d+)\/analyze$/, async ({ m, init }) => {
    const story = await Local.story(m[1]);
    const saved = await Store.read(`ai-${story.id}`, {});
    if (saved.analysis) return saved.analysis;
    const analysis = await ask('/api/ai/analyze', { title: story.title_zh, body: await Local.storyText(story.id) }, init.signal);
    await Local.update(`ai-${story.id}`, {}, (ai) => { ai.analysis = analysis; });
    return analysis;
  });

  route('POST', /^\/api\/quiz\/(\d+)\/generate$/, async ({ m, query, init }) => {
    const story = await Local.story(m[1]);
    const saved = (await Store.read(`ai-${story.id}`, {})).quiz;
    if (saved && query.get('new') !== 'true') return saved;
    const quiz = await ask('/api/ai/quiz', { title: story.title_zh, body: await Local.storyText(story.id), saved: saved || null }, init.signal);
    await Local.update(`ai-${story.id}`, {}, (ai) => { ai.quiz = quiz; });
    return quiz;
  });

  // Multiple choice is marked here. Written answers need the AI; without it they are left unmarked.
  route('POST', /^\/api\/quiz\/(\d+)\/submit$/, async ({ m, body }) => {
    const story = await Local.story(m[1]);
    const questions = (body.quiz && body.quiz.questions) || [];
    const results = [];
    let total = 0, marked = 0, unavailable = '';
    for (const answer of body.answers || []) {
      const q = questions[answer.question_index];
      if (!q) continue;
      let correct, feedback;
      if (q.type === 'multiple_choice') {
        correct = String(answer.answer) === String(q.correct_index);
        feedback = correct ? 'Correct!' : `The correct answer was: ${(q.options || [])[q.correct_index] || ''}`;
      } else {
        let graded = null;
        if (!unavailable) {
          try { graded = await ask('/api/ai/grade', { question: q.question || '', model_answer: q.model_answer || '', answer: answer.answer }); }
          // 503: your server can't be used. 502: it can, but Ollama failed or its answer couldn't be read.
          catch (e) { if (e.status !== 502 && e.status !== 503) throw e; unavailable = e.message; }
        }
        if (!graded) {
          results.push({ question_index: answer.question_index, correct: false, score: 0, ungraded: true,
            feedback: `Not marked (the AI isn't available). Compare with: ${q.model_answer || 'the story'}` });
          continue;
        }
        correct = !!graded.correct;
        feedback = graded.feedback_en || '';
      }
      marked += 1; total += correct ? 1 : 0;
      results.push({ question_index: answer.question_index, correct, score: correct ? 1 : 0, feedback });
    }
    const overall = marked ? total / marked : 0;
    await Local.changeProgress(story.id, (p) => {
      p.status = 'finished';
      if (marked && (p.best_score === null || overall > p.best_score)) p.best_score = overall;
    });
    return { overall_score: overall, results, marked };
  });

  route('POST', /^\/api\/grammar\/(\d+)\/generate$/, async ({ m, init }) => {
    const g = await Local.grammarPoint(m[1]);
    return ask('/api/ai/grammar', { title: g.title_zh, explanation: g.explanation, examples: g.example_sentences }, init.signal);
  });
  route('POST', /^\/api\/grammar\/(\d+)\/submit$/, async ({ m, body }) => {
    const g = await Local.grammarPoint(m[1]);
    const results = [];
    for (const answer of body.answers || []) {
      const exercise = (body.exercises || [])[answer.exercise_index];
      if (!exercise) continue;
      const graded = await ask('/api/ai/grammar/grade', { exercise, answer: answer.answer });
      const correct = !!graded.correct;
      results.push({ exercise_index: answer.exercise_index, correct, score: correct ? 1 : 0,
        feedback: graded.feedback_en || '', corrected_answer: graded.corrected_answer || '' });
    }
    const overall = results.length ? results.filter((r) => r.correct).length / results.length : 0;
    await Local.recordGrammar(g, overall);
    return { overall_score: overall, results };
  });

  route('POST', /^\/api\/chat\/start$/, async ({ body, init }) => {
    const [seenStories, lib] = await Promise.all([Local.progress(), Local.library()]);
    const titles = Object.entries(seenStories).sort((a, b) => String(b[1].last_read_at).localeCompare(String(a[1].last_read_at))).slice(0, 3)
      .map(([id]) => (lib.stories.find((s) => s.id === Number(id)) || {}).title_zh).filter(Boolean);
    return ask('/api/ai/chat/start', { level: body.level || 'HSK2', titles }, init.signal);
  });

  // ---------- natural voice ----------
  route('GET', /^\/api\/tts$/, async () => {
    if (!configured()) return { available: false, reason: 'connect your AI server below.' };
    try { return await (await call('/api/tts', {}, 4000)).json(); }
    catch (e) { return { available: false, reason: e.message }; }
  });
  // (speech.js sends the text to be spoken straight to the server.)

  // ---------- signing in ----------
  route('POST', /^\/api\/auth\/(login|register)$/, async ({ body, path }) => {
    if (!Config.server) throw new Problem(400, 'Enter the server address first.');
    let res;
    try { res = await window.apiSend(path, post(body), 10000); }
    catch (e) { throw new Problem(503, UNREACHABLE); }
    return res;
  });
  route('POST', /^\/api\/auth\/logout$/, async () => { Config.token = ''; Config.username = ''; return { ok: true }; });

  window.Server = { configured, reachable, call, forget: () => { seen.at = 0; } };
})();
