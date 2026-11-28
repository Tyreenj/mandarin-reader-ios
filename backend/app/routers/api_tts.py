"""Natural voice: passes text to the optional voice server (tts-server/) and keeps the audio.

The app only ever talks to this server, so the voice server needs no login or open port.
Each sentence is generated once; afterwards it is served from disk instantly.
"""
import asyncio
import hashlib
import os
import time

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from ..auth import get_current_user
from ..database import DB_PATH
from ..models import User

router = APIRouter(prefix="/api/tts", tags=["tts"])

TTS_URL = os.environ.get("TTS_URL", "").rstrip("/")
CACHE_DIR = os.path.join(os.path.dirname(DB_PATH), "tts_cache")
CACHE_LIMIT = int(os.environ.get("TTS_CACHE_MB", "1000")) * 1024 * 1024
TYPES = {"audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav"}
_status = {"at": 0.0, "value": None}


class SpeakIn(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = Field(default="", max_length=64)


async def _voice_server(max_age: float = 20.0) -> dict:
    """What the voice server offers, remembered briefly."""
    if _status["value"] is not None and time.time() - _status["at"] < max_age:
        return _status["value"]
    if not TTS_URL:
        value = {"available": False, "reason": "No voice server is configured."}
    else:
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                reply = await client.get(f"{TTS_URL}/health")
                reply.raise_for_status()
                data = reply.json()
            value = {"available": True, "model": data["model"], "voices": data["voices"],
                     "default": data["default"]}
        except (httpx.HTTPError, ValueError, KeyError):
            value = {"available": False, "reason": "The voice server isn't running or can't be reached."}
    _status.update(at=time.time(), value=value)
    return value


@router.get("")
async def status(user: User = Depends(get_current_user)):
    return await _voice_server(max_age=5.0)


def _cached(key: str):
    for extension in (".mp3", ".wav"):
        path = os.path.join(CACHE_DIR, key + extension)
        if os.path.exists(path):
            return path
    return None


def _prune():
    """Delete the least recently used audio once the cache grows past its limit."""
    files = [e for e in os.scandir(CACHE_DIR) if e.is_file()]
    total = sum(e.stat().st_size for e in files)
    for entry in sorted(files, key=lambda e: e.stat().st_mtime):
        if total <= CACHE_LIMIT:
            break
        total -= entry.stat().st_size
        try:
            os.remove(entry.path)
        except OSError:
            pass


def _send(path: str):
    media = "audio/mpeg" if path.endswith(".mp3") else "audio/wav"
    return FileResponse(path, media_type=media)


@router.post("")
async def speak(payload: SpeakIn, user: User = Depends(get_current_user)):
    text = payload.text.strip()
    if not text:
        raise HTTPException(400, "Nothing to say")
    server = await _voice_server()
    voice = payload.voice or server.get("default", "")
    # The model is part of the key, so switching models doesn't replay old audio.
    model = server.get("model", "")
    if server["available"] and voice not in {v["id"] for v in server["voices"]}:
        voice = server["default"]
    key = hashlib.sha256(f"{model}\n{voice}\n{text}".encode("utf-8")).hexdigest()
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = _cached(key)
    if path:
        os.utime(path)
        return _send(path)
    if not server["available"]:
        raise HTTPException(503, server["reason"])
    try:
        # The first request after a pause loads the model (and the very first one downloads it).
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=5.0)) as client:
            reply = await client.post(f"{TTS_URL}/speak", json={"text": text, "voice": voice})
    except httpx.HTTPError:
        _status["value"] = None
        raise HTTPException(503, "The voice server didn't answer. It may still be loading.")
    if reply.status_code != 200:
        try:
            detail = reply.json().get("detail")
        except ValueError:
            detail = None
        raise HTTPException(503, detail if isinstance(detail, str) else "The voice server could not speak that.")
    extension = TYPES.get(reply.headers.get("content-type", "").split(";")[0])
    if not extension or not reply.content:
        raise HTTPException(503, "The voice server sent something that isn't audio.")
    path = os.path.join(CACHE_DIR, key + extension)
    temporary = f"{path}.{id(reply)}.tmp"
    with open(temporary, "wb") as handle:
        handle.write(reply.content)
    os.replace(temporary, path)
    await asyncio.to_thread(_prune)
    return _send(path)
