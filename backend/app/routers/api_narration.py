"""Background narration: the app sends each story's sentences once, the voice computer does the rest."""
import hashlib
from typing import List

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import narration_sync, voice_client
from ..auth import get_current_user
from ..database import get_db
from ..models import NarrationStory, User

router = APIRouter(prefix="/api/narration", tags=["narration"])


class StoryIn(BaseModel):
    title: str = Field(default="", max_length=300)
    sentences: List[str] = Field(min_length=1, max_length=20000)


class ForgetIn(BaseModel):
    keys: List[str] = Field(max_length=5000)


class PauseIn(BaseModel):
    paused: bool


@router.put("/stories")
async def add_story(payload: StoryIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    sentences = [s.strip() for s in payload.sentences if s.strip()]
    if not sentences or any(len(s) > 600 for s in sentences):
        raise HTTPException(422, "A sentence is empty or too long.")
    key = hashlib.sha256("\n".join(sentences).encode("utf-8")).hexdigest()[:40]
    row = db.query(NarrationStory).filter(NarrationStory.user_id == user.id, NarrationStory.key == key).first()
    if row:
        row.title = payload.title
    else:
        db.add(NarrationStory(user_id=user.id, key=key, title=payload.title, sentences=sentences))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()               # the same story arrived twice at once
    narration_sync.poke()
    return {"key": key}


@router.post("/forget")
async def forget(payload: ForgetIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Stories deleted in the app."""
    db.query(NarrationStory).filter(
        NarrationStory.user_id == user.id, NarrationStory.key.in_(payload.keys)
    ).delete(synchronize_session=False)
    db.commit()
    narration_sync.poke()
    return {"ok": True}


@router.get("")
async def progress(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    rows = db.query(NarrationStory.key, NarrationStory.title).filter(NarrationStory.user_id == user.id).all()
    status = await voice_client.status(max_age=10.0)
    able = status["available"] and "narration" in status.get("features", [])
    there = {}
    reason = "" if able else status.get("reason") or "This voice server can't narrate in the background."
    if able:
        try:
            async with voice_client.client(20.0) as http:
                reply = await http.get("/narration")
                reply.raise_for_status()
                there = reply.json()
        except (httpx.HTTPError, ValueError):
            able, reason = False, "The voice computer didn't answer."
    made = {s["key"]: s for s in there.get("stories", [])}
    stories = {}
    for key, title in rows:
        s = made.get(key)
        stories[key] = {"title": title, "delivered": bool(s), "done": s["done"] if s else 0,
                        "total": s["total"] if s else 0, "failed": s["failed"] if s else 0}
    current = there.get("current")
    return {"available": able, "reason": reason, "paused": there.get("paused", False),
            "talking": there.get("talking", False), "voice": there.get("voice"),
            "current": current if current and current.get("key") in stories else None,
            "error": there.get("error", ""), "stories": stories}


async def _tell_voice(path: str, **body) -> dict:
    try:
        async with voice_client.client(10.0) as http:
            reply = await http.post(path, **body)
    except httpx.HTTPError:
        raise HTTPException(503, "The voice computer didn't answer.")
    if reply.status_code != 200:
        raise HTTPException(503, voice_client.error_detail(reply, "The voice computer couldn't do that."))
    return reply.json()


@router.post("/pause")
async def pause(payload: PauseIn, user: User = Depends(get_current_user)):
    return await _tell_voice("/narration/pause", json={"paused": payload.paused})


@router.post("/retry")
async def retry(user: User = Depends(get_current_user)):
    return await _tell_voice("/narration/retry")
