"""Natural voice: passes text to the optional voice server and keeps the audio.

The app only ever talks to this server. Each sentence is generated once; afterwards it is served
from disk instantly.
"""
import asyncio
import hashlib
import os
import re
import urllib.parse

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .. import voice_client
from ..auth import get_current_user
from ..database import DB_PATH
from ..models import User

router = APIRouter(prefix="/api/tts", tags=["tts"])

CACHE_DIR = os.path.join(os.path.dirname(DB_PATH), "tts_cache")
CACHE_LIMIT = int(os.environ.get("TTS_CACHE_MB", "1000")) * 1024 * 1024
TYPES = {"audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav"}


class SpeakIn(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = Field(default="", max_length=64)


class VoiceIn(BaseModel):
    id: str = Field(min_length=1, max_length=64)


def _studio_address(status: dict) -> str:
    """Where the Voice Studio page is, if a person's browser could open it."""
    host = urllib.parse.urlsplit(voice_client.TTS_URL).hostname or ""
    named_on_network = "." in host and host != "host.docker.internal" and not re.match(r"127\.", host)
    if "voices" not in status.get("features", []) or not named_on_network:
        return ""
    return voice_client.TTS_URL


@router.get("")
async def status(user: User = Depends(get_current_user)):
    current = await voice_client.status(max_age=5.0)
    return {**current, "studio": _studio_address(current)}


@router.post("/voice")
async def use_voice(payload: VoiceIn, user: User = Depends(get_current_user)):
    """Switch the voice used for read-aloud, conversation and narration (voice-server/ only)."""
    current = await voice_client.status()
    if "voices" not in current.get("features", []):
        raise HTTPException(503, current.get("reason") or "This voice server can't switch voices for everyone.")
    try:
        async with voice_client.client() as http:
            reply = await http.post("/voices/active", json={"id": payload.id})
    except httpx.HTTPError:
        raise HTTPException(503, "The voice server didn't answer.")
    if reply.status_code != 200:
        raise HTTPException(503, voice_client.error_detail(reply, "The voice couldn't be changed."))
    voice_client.forget_status()
    return await voice_client.status()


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
    server = await voice_client.status()
    voice = payload.voice or server.get("default", "")
    voices = {v["id"]: v for v in server.get("voices", [])}
    if voices and voice not in voices:
        voice = server["default"]
    # The model and the voice's version are part of the key, so changing either doesn't replay old audio.
    model = server.get("model", "")
    version = voices.get(voice, {}).get("version")
    spoken_by = f"{voice}@{version}" if version else voice
    key = hashlib.sha256(f"{model}\n{spoken_by}\n{text}".encode("utf-8")).hexdigest()
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = _cached(key)
    if path:
        os.utime(path)
        return _send(path)
    if not server["available"]:
        raise HTTPException(503, server["reason"])
    try:
        # The first request after a pause loads the model (and the very first one downloads it).
        async with voice_client.client(httpx.Timeout(180.0, connect=5.0)) as http:
            reply = await http.post("/speak", json={"text": text, "voice": voice})
    except httpx.HTTPError:
        voice_client.forget_status()
        raise HTTPException(503, "The voice server didn't answer. It may still be loading.")
    if reply.status_code != 200:
        raise HTTPException(503, voice_client.error_detail(reply, "The voice server could not speak that."))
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
