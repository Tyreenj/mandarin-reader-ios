"""The AI analysis and quiz of a story: stopping them when the reader leaves, checking what the
model wrote, and saving it for each user."""
import asyncio
import re

import httpx
from fastapi import HTTPException, Request
from sqlalchemy.orm import Session

from . import ollama_client
from .models import UserStoryProgress


async def while_connected(request: Request, job):
    """Await the AI job, but cancel it (which makes Ollama stop writing) if the page goes away."""
    task = asyncio.ensure_future(job)
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=0.5)
            if done:
                break
            if await request.is_disconnected():
                raise HTTPException(499, "Cancelled")      # nobody is left to read this
    finally:
        if not task.done():
            task.cancel()
            await asyncio.wait({task})
    try:
        return task.result()
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(502, explain_failure(error))


def explain_failure(error: Exception) -> str:
    cfg = ollama_client.get_config()
    if isinstance(error, httpx.TimeoutException):
        return "The AI took too long to answer. Try again, or choose a smaller model in Settings."
    if isinstance(error, httpx.HTTPStatusError) and error.response.status_code == 404:
        return f"Ollama doesn't have the model “{cfg['model']}”. Check Settings → AI."
    if isinstance(error, httpx.HTTPError):
        return f"Could not reach Ollama at {cfg['host']}."
    return "The AI's answer couldn't be read. Try again."


def _text(value) -> str:
    return str(value).strip() if isinstance(value, (str, int, float)) else ""


def _rows(value, needed: str) -> list:
    return [row for row in value if isinstance(row, dict) and _text(row.get(needed))] if isinstance(value, list) else []


def clean_analysis(data) -> dict:
    if not isinstance(data, dict) or not _text(data.get("summary_en")):
        raise HTTPException(502, "The AI returned an incomplete analysis. Try again.")
    return {
        "summary_en": _text(data["summary_en"]),
        "estimated_hsk_level": _text(data.get("estimated_hsk_level")),
        "key_vocabulary": _rows(data.get("key_vocabulary"), "word"),
        "key_grammar_points": _rows(data.get("key_grammar_points"), "pattern"),
    }


def clean_quiz(data) -> dict:
    """Keeps only questions that can be shown and marked."""
    questions = []
    for q in _rows(data.get("questions") if isinstance(data, dict) else None, "question"):
        question = _text(q["question"])
        if q.get("type") == "multiple_choice" or q.get("options"):
            options = q.get("options")
            options = [_text(o) for o in options] if isinstance(options, list) else []
            correct = q.get("correct_index")
            if isinstance(correct, str) and correct.strip().isdigit():
                correct = int(correct)
            if len(options) < 2 or not all(options) or type(correct) is not int or not 0 <= correct < len(options):
                continue
            questions.append({"type": "multiple_choice", "question": question,
                              "options": options, "correct_index": correct})
        else:
            questions.append({"type": "short_answer", "question": question,
                              "model_answer": _text(q.get("model_answer"))})
    if not questions:
        raise HTTPException(502, "The AI returned an incomplete quiz. Try again.")
    return {"questions": questions}


_FILLER = set("a an and are at did do does from he in is it of on she story text that the they this to was were what".split())


def _words(question: str) -> set:
    return set(re.findall(r"[a-z]+|[\u4e00-\u9fff]+", question.lower())) - _FILLER


def repeats(question: str, used: list) -> bool:
    """Is this the same as an earlier question, give or take a few words?"""
    new = _words(question)
    return any(len(new & old) / max(1, len(new | old)) >= 0.6 for old in map(_words, used))


async def new_quiz(title: str, body: str, saved: dict) -> dict:
    """Another quiz for a text that already has one, without the questions asked before."""
    used = [q["question"] for q in saved["questions"]] + saved.get("earlier", [])
    fresh = []
    for _ in range(2):
        reply = clean_quiz(await ollama_client.generate_comprehension_quiz(title, body, avoid=used))
        for q in reply["questions"]:
            if not repeats(q["question"], used + [f["question"] for f in fresh]):
                fresh.append(q)
        if len(fresh) >= 3:
            break
    if len(fresh) < 2:
        raise HTTPException(502, "The AI only repeated earlier questions. Try again.")
    return {"questions": fresh[:5], "earlier": used[:20]}


def progress_of(db: Session, user_id: int, story_id: int):
    return db.query(UserStoryProgress).filter(
        UserStoryProgress.user_id == user_id, UserStoryProgress.story_id == story_id
    ).first()


def save(db: Session, user_id: int, story_id: int, **values) -> None:
    # Looked up afresh: reading positions are saved while the AI is still writing.
    db.expire_all()
    progress = progress_of(db, user_id, story_id)
    if not progress:
        progress = UserStoryProgress(user_id=user_id, story_id=story_id)
        db.add(progress)
    for name, value in values.items():
        setattr(progress, name, value)
    db.commit()
