"""Keeps the voice computer's list of stories to narrate the same as this server's.

The voice computer may be off or asleep, or may have been set up afresh, so this compares the two
lists and sends what is missing, now and every half minute.
"""
import asyncio
import os
import uuid

import httpx

from . import voice_client
from .database import DB_PATH, SessionLocal
from .models import NarrationStory

EVERY = 30.0
_ID_PATH = os.path.join(os.path.dirname(DB_PATH), "narration_source_id")
_wake = None


def source_id() -> str:
    """Tells the voice computer which stories are this server's, if it serves more than one."""
    try:
        with open(_ID_PATH) as handle:
            saved = handle.read().strip()
        if saved:
            return saved
    except OSError:
        pass
    made = uuid.uuid4().hex
    with open(_ID_PATH, "w") as handle:
        handle.write(made)
    return made


def poke() -> None:
    """Something changed: don't wait for the next round. Call from the server's event loop."""
    if _wake is not None:
        _wake.set()


def _wanted() -> list:
    db = SessionLocal()
    try:
        rows = db.query(NarrationStory.key).order_by(NarrationStory.created_at, NarrationStory.id).all()
        return list(dict.fromkeys(row[0] for row in rows))
    finally:
        db.close()


def _story(key: str):
    db = SessionLocal()
    try:
        row = db.query(NarrationStory).filter(NarrationStory.key == key).first()
        return {"title": row.title or "", "sentences": row.sentences} if row else None
    finally:
        db.close()


async def reconcile() -> None:
    status = await voice_client.status(max_age=10.0)
    if not status["available"] or "narration" not in status.get("features", []):
        return
    mine = source_id()
    async with voice_client.client(60.0) as http:
        reply = await http.get("/narration")
        reply.raise_for_status()
        there = {s["key"]: s["sources"] for s in reply.json()["stories"]}
        wanted = _wanted()
        for key in wanted:
            if mine in there.get(key, []):
                continue
            story = _story(key)
            if story:
                sent = await http.put(f"/narration/stories/{key}", json={**story, "source": mine})
                if sent.status_code != 200:
                    print(f"[narration] '{story['title']}' was refused: {voice_client.error_detail(sent, sent.text[:200])}")
        keep = set(_wanted())           # looked up again: more may have arrived meanwhile
        for key, sources in there.items():
            if mine in sources and key not in keep:
                (await http.delete(f"/narration/stories/{key}", params={"source": mine})).raise_for_status()


async def run() -> None:
    global _wake
    _wake = asyncio.Event()
    while True:
        _wake.clear()
        try:
            await reconcile()
        except (httpx.HTTPError, ValueError, KeyError) as error:
            print(f"[narration] the voice computer didn't answer: {error!r}")
        except Exception as error:
            print(f"[narration] sync failed: {error!r}")
        try:
            await asyncio.wait_for(_wake.wait(), EVERY)
        except asyncio.TimeoutError:
            pass
