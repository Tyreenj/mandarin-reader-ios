"""The connection to the voice server: voice-server/ (CosyVoice3, usually on another computer) or the
older tts-server/. TTS_URL says where it is; VOICE_KEY is the secret voice-server/ asks for."""
import json
import os
import time

import httpx

from .database import DB_PATH

TTS_URL = os.environ.get("TTS_URL", "").rstrip("/")
VOICE_KEY = os.environ.get("VOICE_KEY", "").strip()
# What the voice server offered last, kept so saved audio still plays while that computer is off.
_REMEMBERED = os.path.join(os.path.dirname(DB_PATH), "voice_status.json")
_status = {"at": 0.0, "value": None}


def client(timeout=15.0) -> httpx.AsyncClient:
    headers = {"Authorization": f"Bearer {VOICE_KEY}"} if VOICE_KEY else {}
    return httpx.AsyncClient(base_url=TTS_URL, headers=headers, timeout=timeout)


def forget_status() -> None:
    _status["value"] = None


def _remembered() -> dict:
    try:
        with open(_REMEMBERED, encoding="utf-8") as handle:
            data = json.load(handle)
        return {k: data[k] for k in ("model", "voices", "default")}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _unavailable(reason: str) -> dict:
    return {**_remembered(), "available": False, "reason": reason, "features": []}


async def status(max_age: float = 20.0) -> dict:
    """What the voice server offers, remembered briefly."""
    if _status["value"] is not None and time.time() - _status["at"] < max_age:
        return _status["value"]
    if not TTS_URL:
        value = _unavailable("No voice server is configured.")
    else:
        try:
            async with client(4.0) as http:
                reply = await http.get("/health")
                reply.raise_for_status()
                data = reply.json()
            if data.get("key_ok") is False:
                value = _unavailable("The voice key doesn't match. Run setup-server.sh with the key from the voice computer.")
            elif data.get("ready") is False:
                value = _unavailable(f"The voice computer is getting ready. {data.get('status', '')}".strip())
            else:
                offered = {"model": data["model"], "voices": data["voices"], "default": data["default"]}
                value = {**offered, "available": True, "features": data.get("features", [])}
                try:
                    with open(_REMEMBERED, "w", encoding="utf-8") as handle:
                        json.dump(offered, handle, ensure_ascii=False)
                except OSError:
                    pass
        except (httpx.HTTPError, ValueError, KeyError):
            value = _unavailable("The voice server isn't running or can't be reached.")
    _status.update(at=time.time(), value=value)
    return value


def error_detail(reply: httpx.Response, fallback: str) -> str:
    """The readable message in a failed reply (its body must have been read)."""
    try:
        detail = reply.json().get("detail")
    except (ValueError, AttributeError):
        detail = None
    return detail if isinstance(detail, str) else fallback
