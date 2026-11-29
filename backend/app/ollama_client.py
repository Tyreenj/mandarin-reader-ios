import os
import json
import random
import httpx

from .database import DB_PATH

_ENV_HOST = os.environ.get("OLLAMA_HOST", "http://host.docker.internal:11434")
_ENV_MODEL = os.environ.get("OLLAMA_MODEL", "qwen2.5:7b")
_CONFIG_PATH = os.path.join(os.path.dirname(DB_PATH), "ai_config.json")


def get_config() -> dict:
    """Runtime AI config: values saved in the UI override environment defaults."""
    cfg = {"host": _ENV_HOST, "model": _ENV_MODEL}
    try:
        with open(_CONFIG_PATH) as f:
            saved = json.load(f)
        for k in ("host", "model"):
            if saved.get(k):
                cfg[k] = saved[k]
    except (OSError, ValueError):
        pass
    cfg["host"] = cfg["host"].rstrip("/")
    return cfg


def save_config(host: str, model: str) -> dict:
    with open(_CONFIG_PATH, "w") as f:
        json.dump({"host": host.strip(), "model": model.strip()}, f)
    return get_config()


def reset_config() -> dict:
    try:
        os.remove(_CONFIG_PATH)
    except OSError:
        pass
    return get_config()


async def list_models(host: str):
    async with httpx.AsyncClient(timeout=8.0) as client:
        r = await client.get(f"{host.rstrip('/')}/api/tags")
        r.raise_for_status()
        return [m["name"] for m in r.json().get("models", [])]


async def _generate_json(prompt: str, timeout: float = 120.0, temperature: float = 0.4, seed: int = None):
    """Call Ollama and parse a JSON object out of the response."""
    cfg = get_config()
    options = {"temperature": temperature}
    if seed is not None:
        options["seed"] = seed
    if len(prompt) > 4000:
        options["num_ctx"] = 8192      # a long story would otherwise be cut off without any error
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post(
            f"{cfg['host']}/api/generate",
            json={
                "model": cfg["model"],
                "prompt": prompt,
                "stream": False,
                "format": "json",
                "options": options,
            },
        )
        resp.raise_for_status()
        data = resp.json()
        raw = data.get("response", "{}")
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            start, end = raw.find("{"), raw.rfind("}")
            if start != -1 and end != -1:
                return json.loads(raw[start:end + 1])
            raise


KEEP_LOADED = "20m"      # during a conversation the model shouldn't leave the graphics card between turns


async def chat_stream(messages: list):
    """Yields a reply in pieces as Ollama writes it. Closing the generator makes Ollama stop."""
    cfg = get_config()
    async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=5.0)) as client:
        async with client.stream(
            "POST", f"{cfg['host']}/api/chat",
            json={"model": cfg["model"], "messages": messages, "stream": True, "keep_alive": KEEP_LOADED,
                  "options": {"temperature": 0.7, "num_predict": 220}},
        ) as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line.strip():
                    continue
                data = json.loads(line)
                if data.get("error"):
                    raise RuntimeError(data["error"])
                yield data.get("message", {}).get("content", "")
                if data.get("done"):
                    break


async def load_model():
    """Puts the model on the graphics card ahead of the first reply."""
    cfg = get_config()
    async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=5.0)) as client:
        resp = await client.post(f"{cfg['host']}/api/generate",
                                 json={"model": cfg["model"], "keep_alive": KEEP_LOADED})
        resp.raise_for_status()


async def analyze_story(title_zh: str, body_zh: str):
    prompt = f"""You are a Mandarin Chinese teacher preparing a graded reader analysis.
Story title: {title_zh}
Story text:
{body_zh}

Return ONLY a JSON object with this exact shape:
{{
  "summary_en": "2-3 sentence English summary",
  "estimated_hsk_level": "HSK1|HSK2|HSK3|HSK4|HSK5|HSK6",
  "key_vocabulary": [{{"word": "...", "pinyin": "...", "meaning_en": "..."}}],
  "key_grammar_points": [{{"pattern": "...", "explanation_en": "..."}}]
}}
Include 6-10 key_vocabulary items and 2-5 key_grammar_points."""
    return await _generate_json(prompt, timeout=180.0)


QUIZ_ANGLES = (
    "the order in which things happen", "why people do things and how they feel", "who was there, where and when",
    "small details such as objects, numbers and weather", "what can be worked out that the text does not say directly",
    "what particular sentences of the text mean",
)


async def generate_comprehension_quiz(title_zh: str, body_zh: str, n_questions: int = 5, avoid: list = ()):
    # For another quiz on the same text, models repeat themselves unless the used questions come first,
    # a different angle is asked for and some spare questions allow repeats to be thrown away.
    extra = ""
    if avoid:
        used = "\n".join(f"- {question}" for question in avoid)
        extra = (f"These questions have been used already. Never ask them again, not even reworded:\n{used}\n\n"
                 f"This time, concentrate on {random.choice(QUIZ_ANGLES)}.\n")
        n_questions += 3
    prompt = f"""You are a Mandarin Chinese teacher writing a reading-comprehension quiz.
Story title: {title_zh}
Story text:
{body_zh}

{extra}Write {n_questions} comprehension questions about this story, in English, testing
understanding of plot and detail (not just vocabulary). Mix multiple-choice and
short-answer. Return ONLY a JSON object:
{{
  "questions": [
    {{"type": "multiple_choice", "question": "...", "options": ["...","...","...","..."], "correct_index": 0}},
    {{"type": "short_answer", "question": "...", "model_answer": "..."}}
  ]
}}"""
    if avoid:
        return await _generate_json(prompt, timeout=180.0, temperature=0.9, seed=random.randrange(1, 2**31))
    return await _generate_json(prompt, timeout=180.0)


async def grade_short_answer(question: str, model_answer: str, user_answer: str):
    prompt = f"""You are grading a Mandarin Chinese learner's reading comprehension answer.
Question: {question}
Reference/model answer: {model_answer}
Learner's answer: {user_answer}

Judge whether the learner's answer demonstrates correct understanding, even if
wording differs from the model answer. Return ONLY JSON:
{{"correct": true/false, "score": 0.0-1.0, "feedback_en": "one short sentence of feedback"}}"""
    return await _generate_json(prompt)


async def generate_grammar_exercises(title_zh: str, explanation: str, examples: list, n_exercises: int = 5):
    examples_str = "\n".join(examples)
    prompt = f"""You are a Mandarin Chinese teacher creating grammar practice exercises.
Grammar point: {title_zh}
Explanation: {explanation}
Example sentences:
{examples_str}

Create {n_exercises} practice exercises testing this specific grammar point
(mix of fill-in-the-blank and sentence-building/translation). Return ONLY JSON:
{{
  "exercises": [
    {{"type": "fill_blank", "prompt_zh": "sentence with ___ blank", "correct_answer": "...", "hint_en": "..."}},
    {{"type": "translate", "prompt_en": "English sentence to translate to Chinese", "correct_answer": "..."}}
  ]
}}"""
    return await _generate_json(prompt)


async def grade_grammar_answer(exercise: dict, user_answer: str):
    prompt = f"""You are grading a Mandarin Chinese grammar exercise.
Exercise: {json.dumps(exercise, ensure_ascii=False)}
Learner's answer: {user_answer}

Judge correctness, allowing for reasonable equivalent phrasing/synonyms. Return ONLY JSON:
{{"correct": true/false, "score": 0.0-1.0, "feedback_en": "one short sentence of feedback", "corrected_answer": "..."}}"""
    return await _generate_json(prompt)


async def define_word(word: str, context_sentence: str = ""):
    context_part = f"\nIt appears in this sentence: {context_sentence}" if context_sentence else ""
    prompt = f"""You are a Mandarin Chinese dictionary assistant.
Word: {word}{context_part}

Give the pinyin (with tone marks) and a concise English definition for this word,
using the surrounding sentence to pick the correct sense if it's ambiguous.
Return ONLY JSON:
{{"pinyin": "...", "definitions": ["short definition 1", "short definition 2"]}}"""
    return await _generate_json(prompt)


async def explain_sentence(sentence: str):
    prompt = f"""You are a patient Mandarin Chinese teacher. Explain this sentence to an English-speaking learner.
Sentence: {sentence}

Return ONLY JSON:
{{"translation_en": "natural English translation",
  "breakdown": [{{"chunk": "phrase copied from the sentence", "pinyin": "pinyin with tone marks", "meaning_en": "what it means here"}}],
  "grammar": [{{"pattern": "...", "explanation_en": "one or two sentences"}}]}}
Cover the whole sentence in the breakdown, in order. List only grammar patterns that really appear."""
    return await _generate_json(prompt)


async def chat_reply(history: list, user_message: str, level: str = "HSK2"):
    history_str = "\n".join(
        f"{'Learner' if m.get('role') == 'user' else 'You'}: {m.get('content_zh', m.get('content', ''))}"
        for m in history[-10:]
    )
    prompt = f"""You are 小明, a warm, patient male Mandarin Chinese conversation partner chatting with a
learner at approximately {level} level. Keep your Chinese simple and appropriate for that level.
Stay in character as a friendly conversation partner, not a teacher lecturing — but if the
learner's message has a real grammar or word-choice mistake, gently note the correction.

Conversation so far:
{history_str}

Learner: {user_message}

Return ONLY JSON:
{{"reply_zh": "your natural reply in Chinese", "reply_pinyin": "pinyin with tone marks for your reply",
  "reply_en": "English translation of your reply",
  "correction": "brief, encouraging English note on any mistake in the learner's message, or null if none"}}"""
    return await _generate_json(prompt)


async def start_conversation(level: str, recent_story_titles: list):
    titles_str = "\n".join(f"- {t}" for t in recent_story_titles) if recent_story_titles else "(none available)"
    prompt = f"""You are designing the opening of a Mandarin Chinese roleplay conversation for a learner
at approximately {level} level. You will play 小明, a warm, patient male conversation partner.

The learner has recently read these graded-reader stories:
{titles_str}

Invent a roleplay scenario that is thematically inspired by one of these stories but is a
clearly DIFFERENT situation (different setting, goal, or characters) — not a retelling. If no
stories are available, invent any everyday scenario suitable for {level} (e.g. ordering food,
asking for directions, meeting a new neighbor). Then write 小明's opening line in character,
starting the roleplay naturally (e.g. as a shopkeeper greeting a customer, a stranger asking
for help, etc.) — simple Chinese appropriate for {level}.

Return ONLY JSON:
{{"scenario_en": "one sentence describing the roleplay situation in English",
  "reply_zh": "小明's opening line in Chinese, in character",
  "reply_pinyin": "pinyin with tone marks for that line",
  "reply_en": "English translation of that line"}}"""
    return await _generate_json(prompt)


async def extract_stories_from_text(raw_text: str):
    """
    Segment an uploaded text file into one or more distinct stories, inferring
    titles. The Chinese body text must be preserved EXACTLY as given — this is
    a segmentation/labeling task on the user's own uploaded file, not rewriting.
    """
    prompt = f"""You are helping organize a personal collection of Chinese graded-reader
stories that a user has uploaded from their own text file. The file may contain ONE story
or MULTIPLE separate stories (e.g. separated by blank lines, numbers, or headers).

For each distinct story you find:
- Extract the Chinese body text EXACTLY as it appears in the source — do not rewrite,
  summarize, translate, or alter the Chinese text in any way. Copy it verbatim.
- If the story already has a Chinese title in the text, extract it. If not, write a short
  Chinese title that fits the story.
- Provide a short English translation of that title.

If you cannot confidently identify separate stories, treat the whole file as one story.

Source text:
---
{raw_text[:12000]}
---

Return ONLY JSON:
{{"stories": [{{"title_zh": "...", "title_en": "...", "body_zh": "exact original Chinese text"}}]}}"""
    return await _generate_json(prompt, timeout=180.0)
