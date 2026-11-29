"""Spoken conversation: words from Ollama, ears and voice from the voice computer (see conversation.py)."""
import asyncio
import base64
import binascii
import json
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .. import conversation, ollama_client, voice_client
from ..auth import get_current_user
from ..models import User

router = APIRouter(prefix="/api/voice", tags=["voice"])

SESSION = r"^[A-Za-z0-9-]{1,64}$"
_background = set()             # tasks must be referenced or they may be thrown away half done


class SessionIn(BaseModel):
    session: str = Field(pattern=SESSION)


class Said(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=2000)


class TurnIn(BaseModel):
    session: str = Field(pattern=SESSION)
    level: str = Field(default="HSK2", pattern=r"^HSK[1-6]$")
    topic: str = Field(default="", max_length=200)
    history: List[Said] = Field(default=[], max_length=60)
    # A WAV recording of what was said, base64. Left out, the AI opens the conversation.
    audio: Optional[str] = Field(default=None, max_length=4_000_000)


async def _need_conversation_voice() -> None:
    status = await voice_client.status(max_age=10.0)
    if not status["available"]:
        voice_client.forget_status()
        raise HTTPException(503, status["reason"])
    if "conversation" not in status.get("features", []):
        raise HTTPException(503, "Conversation needs the CosyVoice3 voice server (see voice-server/ in the project).")


def _in_background(job) -> None:
    async def quietly():
        try:
            await job
        except Exception as error:
            print(f"[conversation] {error!r}")

    task = asyncio.ensure_future(quietly())
    _background.add(task)
    task.add_done_callback(_background.discard)


@router.post("/session")
async def keep_session(payload: SessionIn, user: User = Depends(get_current_user)):
    """Opens a conversation (loading both models) and keeps it open; the app repeats this while talking."""
    await _need_conversation_voice()
    _in_background(conversation.keep_session(payload.session))
    _in_background(ollama_client.load_model())
    return {"ok": True}


@router.delete("/session/{session}")
async def end_session(session: str = Path(pattern=SESSION), user: User = Depends(get_current_user)):
    if voice_client.TTS_URL:
        try:
            async with voice_client.client(4.0) as http:
                await http.delete(f"/sessions/{session}")
        except Exception:
            pass                # it lapses by itself
    return {"ok": True}


@router.post("/turn")
async def turn(payload: TurnIn, user: User = Depends(get_current_user)):
    """Streams one JSON object per line. Cutting the connection interrupts the reply."""
    await _need_conversation_voice()
    recording = None
    if payload.audio is not None:
        try:
            recording = base64.b64decode(payload.audio, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(400, "The recording is damaged.")
    history = [said.model_dump() for said in payload.history]

    async def lines():
        events = conversation.run_turn(payload.session, payload.level, payload.topic, history, recording)
        try:
            async for event in events:
                yield json.dumps(event, ensure_ascii=False) + "\n"
        finally:
            await events.aclose()

    return StreamingResponse(lines(), media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
