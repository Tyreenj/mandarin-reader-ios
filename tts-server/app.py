"""Natural Mandarin voices for Mandarin Reader, using Qwen3-TTS (Apache-2.0) on an NVIDIA GPU.

    GET  /health            {"ok": true, "model": ..., "loaded": ..., "voices": [...], "default": ...}
    POST /speak {text, voice}  -> MP3 audio

The model is loaded on first use and unloaded after a while, so the GPU is free for Ollama.
"""
import gc
import io
import os
import threading
import time

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

MODEL_ID = os.environ.get("TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice")
DEVICE = os.environ.get("TTS_DEVICE", "cuda:0")
DTYPE = os.environ.get("TTS_DTYPE", "auto")                    # auto | float16 | float32 | bfloat16
IDLE_UNLOAD = int(os.environ.get("TTS_IDLE_UNLOAD", "300"))   # seconds; 0 keeps the model loaded
DEFAULT_VOICE = os.environ.get("TTS_VOICE", "Serena")

# The model's Chinese preset speakers (descriptions from the Qwen3-TTS documentation).
VOICES = [
    {"id": "Serena", "name": "Serena", "description": "Warm, gentle young woman"},
    {"id": "Vivian", "name": "Vivian", "description": "Bright young woman"},
    {"id": "Uncle_Fu", "name": "Uncle Fu", "description": "Mature man, low and mellow"},
    {"id": "Dylan", "name": "Dylan", "description": "Young man, Beijing accent"},
    {"id": "Eric", "name": "Eric", "description": "Lively man, Sichuan (Chengdu) accent"},
]

app = FastAPI(title="Mandarin Reader voice")
lock = threading.Lock()          # one generation at a time on a single GPU
model = None
loaded_dtype = None
fallback_dtype = None            # set after half precision has failed once
last_used = 0.0


def _load():
    global model, loaded_dtype
    if model is not None:
        return
    import torch
    from qwen_tts import Qwen3TTSModel

    name = fallback_dtype or DTYPE
    if name == "auto":
        # RTX 20-series cards have no native bfloat16; half precision uses the least memory.
        name = "float16" if DEVICE.startswith("cuda") else "float32"
    started = time.time()
    print(f"[tts] loading {MODEL_ID} on {DEVICE} ({name})", flush=True)
    # "sdpa" is PyTorch's built-in attention; FlashAttention 2 isn't available on Turing cards.
    model = Qwen3TTSModel.from_pretrained(
        MODEL_ID, device_map=DEVICE, dtype=getattr(torch, name), attn_implementation="sdpa"
    )
    loaded_dtype = name
    print(f"[tts] ready in {time.time() - started:.0f}s", flush=True)


def _unload():
    global model
    if model is None:
        return
    model = None
    gc.collect()
    try:
        import torch
        torch.cuda.empty_cache()
    except Exception:
        pass
    print("[tts] model unloaded", flush=True)


def _generate(text: str, voice: str):
    _load()
    # About 12 audio tokens per second of speech; cap it so a bad sample can't ramble on.
    limit = min(2048, 120 + len(text) * 10)
    wavs, rate = model.generate_custom_voice(
        text=text, language="Chinese", speaker=voice, max_new_tokens=limit
    )
    audio = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
    if audio.size == 0 or not np.isfinite(audio).all():
        raise RuntimeError("the model produced invalid audio (nan)")
    return audio, int(rate)


def _precision_problem(error: Exception) -> bool:
    message = str(error).lower()
    return any(word in message for word in ("nan", "inf", "probability tensor", "half"))


def synthesize(text: str, voice: str):
    global fallback_dtype, last_used
    with lock:
        try:
            try:
                return _generate(text, voice)
            except RuntimeError as error:
                if DTYPE != "auto" or loaded_dtype != "float16" or not _precision_problem(error):
                    raise
                print(f"[tts] half precision failed ({error}); switching to float32", flush=True)
                fallback_dtype = "float32"
                _unload()
                return _generate(text, voice)
        finally:
            last_used = time.time()


def _encode(audio, rate):
    buffer = io.BytesIO()
    try:
        sf.write(buffer, audio, rate, format="MP3")
        return buffer.getvalue(), "audio/mpeg"
    except Exception:                    # older libsndfile without MP3 support
        buffer = io.BytesIO()
        sf.write(buffer, audio, rate, format="WAV", subtype="PCM_16")
        return buffer.getvalue(), "audio/wav"


class SpeakIn(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = Field(default="", max_length=64)


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_ID, "loaded": model is not None, "voices": VOICES, "default": DEFAULT_VOICE}


@app.post("/speak")
def speak(payload: SpeakIn):
    text = payload.text.strip()
    if not text:
        raise HTTPException(400, "Nothing to say")
    voice = payload.voice or DEFAULT_VOICE
    if voice not in {v["id"] for v in VOICES}:
        raise HTTPException(400, f"Unknown voice: {voice}")
    try:
        audio, rate = synthesize(text, voice)
    except Exception as error:
        if "out of memory" in str(error).lower():
            with lock:
                _unload()
            raise HTTPException(503, "The graphics card is out of memory (Ollama may be using it). Try again shortly.")
        print(f"[tts] failed: {error!r}", flush=True)
        raise HTTPException(500, f"Could not generate speech: {error}")
    data, media = _encode(audio, rate)
    return Response(data, media_type=media)


def _unload_when_idle():
    while True:
        time.sleep(15)
        if model is not None and time.time() - last_used > IDLE_UNLOAD:
            with lock:
                if time.time() - last_used > IDLE_UNLOAD:
                    _unload()


if IDLE_UNLOAD > 0:
    threading.Thread(target=_unload_when_idle, daemon=True).start()
