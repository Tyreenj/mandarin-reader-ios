"""The voice computer's server for Mandarin Reader: CosyVoice3 speech, speech recognition,
background narration and the Voice Studio page.

Everything except /health and the studio page needs "Authorization: Bearer <VOICE_KEY>".
"""
import asyncio
import hmac
import os
import queue
import tempfile
import threading
from pathlib import Path
from typing import List, Optional

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from . import asr as asr_module
from . import audio, downloads, engines
from .gate import CONVERSATION, READING, Cancelled, Gate
from .narrator import Narrator
from .store import KEY_RE, AudioStore, StoryStore, text_key
from .voices import Voice, VoiceError, VoiceLibrary, check_settings, prepare_reference, version_of

MAX_UPLOAD = 25 * 1024 * 1024
MAX_UTTERANCE = 3 * 1024 * 1024         # about 90 s of 16 kHz speech
OUT_OF_MEMORY = "The graphics card is out of memory. Close other programs using it, then try again."


class SpeakIn(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = Field(default="", max_length=40)


class StoryIn(BaseModel):
    title: str = Field(default="", max_length=300)
    sentences: List[str] = Field(max_length=20000)
    source: str = Field(min_length=1, max_length=64)


class PauseIn(BaseModel):
    paused: bool


class ActiveIn(BaseModel):
    id: str


class Server:
    """The parts of the voice server, set up from environment variables."""

    def __init__(self):
        self.data = Path(os.environ.get("VOICE_DATA", "/data"))
        self.models = Path(os.environ.get("VOICE_MODELS", "/models"))
        self.key = os.environ.get("VOICE_KEY", "")
        self.fake = os.environ.get("VOICE_ENGINE", "cosyvoice") == "fake"
        self.data.mkdir(parents=True, exist_ok=True)
        if self.fake:
            self.engine = engines.FakeEngine(float(os.environ.get("VOICE_FAKE_DELAY", "0.05")))
            self.asr = asr_module.FakeASR()
            default_reference = None
        else:
            self.cosy_dir = self.models / "cosyvoice3"
            self.whisper_dir = self.models / "whisper"
            self.engine = engines.CosyVoiceEngine(str(self.cosy_dir), os.environ.get("VOICE_FP16", "0") == "1")
            self.asr = asr_module.WhisperASR(str(self.whisper_dir))
            default_reference = Path(engines.SOURCE) / "asset" / "zero_shot_prompt.wav"
        self.voices = VoiceLibrary(self.data, self.engine.id, default_reference)
        self.audio = AudioStore(self.data)
        self.stories = StoryStore(self.data)
        self.gate = Gate(float(os.environ.get("VOICE_SESSION_TTL", "45")))
        self.state = "starting"
        self.narrator = Narrator(self.data, self.gate, self.engine, self.voices, self.audio, self.stories,
                                 ready=lambda: self.state == "ready",
                                 idle_unload=float(os.environ.get("VOICE_IDLE_UNLOAD", "600")),
                                 unload=self.unload)
        self._warming = threading.Lock()

    def unload(self) -> None:
        if self.engine.loaded or (not self.fake and self.asr.loaded):
            self.engine.unload()
            self.asr.unload()

    def prepare(self) -> None:
        """Runs in the background at start-up; downloading the models takes a while the first time."""
        if not self.fake:
            while True:
                try:
                    self.state = "Downloading the voice model (first start only, about 5 GB)…"
                    downloads.fetch(downloads.COSYVOICE_REPO, self.cosy_dir, downloads.COSYVOICE_FILES)
                    self.state = "Downloading speech recognition (first start only, about 1.6 GB)…"
                    downloads.fetch(os.environ.get("ASR_MODEL", "openai/whisper-large-v3-turbo"),
                                    self.whisper_dir, downloads.WHISPER_FILES)
                    break
                except Exception as error:
                    self.state = f"The model download failed, trying again in a minute: {error}"
                    print(f"[models] {error!r}", flush=True)
                    threading.Event().wait(60)
        self.state = "ready"
        self.narrator.start()

    def warm_up(self) -> None:
        """Load the models as soon as a conversation opens, so the first reply isn't slow."""
        if self.state != "ready" or (self.engine.loaded and self.asr.loaded):
            return
        if not self._warming.acquire(blocking=False):
            return

        def work():
            try:
                with self.gate.live(CONVERSATION):
                    self.engine.prepare(self.voices.active())
                    self.asr.load()
            except Exception as error:
                print(f"[voice] warm-up failed: {error!r}", flush=True)
            finally:
                self._warming.release()

        threading.Thread(target=work, daemon=True).start()


def explain(error: Exception) -> str:
    if "out of memory" in str(error).lower():
        return OUT_OF_MEMORY
    return f"Could not generate speech: {error}"


def create_app() -> FastAPI:
    server = Server()
    app = FastAPI(title="Mandarin Reader voice")
    app.state.server = server
    engine, voices, store, stories, gate, narrator = (
        server.engine, server.voices, server.audio, server.stories, server.gate, server.narrator)

    @app.on_event("startup")
    def start():
        threading.Thread(target=server.prepare, daemon=True).start()

    @app.on_event("shutdown")
    def stop():
        narrator.stop()

    def key_matches(request: Request) -> bool:
        given = request.headers.get("authorization", "").encode("utf-8")
        return not server.key or hmac.compare_digest(given, f"Bearer {server.key}".encode("utf-8"))

    def allowed(request: Request):
        if not key_matches(request):
            raise HTTPException(401, "Wrong or missing voice key.")

    def ready():
        if server.state != "ready":
            raise HTTPException(503, server.state)

    protected = [Depends(allowed)]

    @app.exception_handler(VoiceError)
    async def voice_problem(request, error):
        from fastapi.responses import JSONResponse
        return JSONResponse({"detail": str(error)}, status_code=400)

    @app.get("/")
    def studio():
        return FileResponse(Path(__file__).with_name("studio.html"), headers={"Cache-Control": "no-cache"})

    @app.get("/health")
    def health(request: Request):
        return {"ok": True, "app": "mandarin-reader-voice", "ready": server.state == "ready", "status": server.state,
                "model": engine.id, "loaded": engine.loaded, "voices": [v.public() for v in voices.list()],
                "default": voices.active().id, "features": ["conversation", "narration", "voices"],
                "key_ok": key_matches(request)}

    def pick(voice_id: str) -> Voice:
        return voices.get(voice_id) or voices.active()

    # ---------- speech ----------
    @app.post("/speak", dependencies=protected)
    def speak(payload: SpeakIn):
        """One sentence as an audio file: from the narration store if it's there, otherwise made now."""
        text = payload.text.strip()
        if not text:
            raise HTTPException(400, "Nothing to say")
        voice, key = pick(payload.voice), text_key(text)
        stories.want(key)
        path = store.find(voice.version, key)
        if not path:
            ready()
            try:
                with gate.live(READING):
                    path = store.find(voice.version, key)
                    if not path:
                        pcm = b"".join(engine.synthesize(text, voice, False, threading.Event()))
                        if not pcm:
                            raise RuntimeError("no audio was produced")
                        data, extension, _ = audio.encode(pcm, engine.sample_rate)
                        path = store.put(voice.version, key, data, extension)
            except Exception as error:
                print(f"[voice] speak failed: {error!r}", flush=True)
                raise HTTPException(503, explain(error))
        return FileResponse(path, media_type="audio/mpeg" if path.suffix == ".mp3" else "audio/wav")

    @app.post("/stream", dependencies=protected)
    async def stream(payload: SpeakIn, request: Request):
        """Conversation speech: raw 16-bit PCM, sent while it is being made. Hanging up stops it."""
        ready()
        text = payload.text.strip()
        if not text:
            raise HTTPException(400, "Nothing to say")
        voice = pick(payload.voice)
        cancel, chunks = threading.Event(), queue.Queue()

        def work():
            try:
                with gate.live(CONVERSATION, cancel):
                    for chunk in engine.synthesize(text, voice, True, cancel):
                        chunks.put(chunk)
            except Cancelled:
                pass
            except Exception as error:
                print(f"[voice] stream failed: {error!r}", flush=True)
                chunks.put(error)
            finally:
                chunks.put(None)

        threading.Thread(target=work, daemon=True).start()

        async def next_chunk(watch=None):
            while True:
                try:
                    return chunks.get_nowait()
                except queue.Empty:
                    if watch is not None and await watch.is_disconnected():
                        cancel.set()
                    await asyncio.sleep(0.02)

        # Wait for the first sound before answering, so failures get a proper status.
        try:
            first = await next_chunk(request)
        except asyncio.CancelledError:
            cancel.set()
            raise
        if isinstance(first, Exception):
            raise HTTPException(503, explain(first))

        async def body():
            item = first
            try:
                while item is not None:
                    if isinstance(item, Exception):
                        raise item
                    yield item
                    item = await next_chunk()
            finally:
                cancel.set()

        return StreamingResponse(body(), media_type="application/octet-stream",
                                 headers={"X-Sample-Rate": str(engine.sample_rate)})

    @app.post("/transcribe", dependencies=protected)
    async def transcribe(request: Request):
        """Body: a WAV file of one thing you said."""
        ready()
        data = bytearray()
        async for part in request.stream():
            data += part
            if len(data) > MAX_UTTERANCE:
                raise HTTPException(413, "That recording is too long.")
        try:
            pcm, rate = audio.read_wav(bytes(data))
        except ValueError as error:
            raise HTTPException(400, str(error))
        gate.touch()
        try:
            return await asyncio.to_thread(server.asr.transcribe, pcm, rate)
        except Exception as error:
            print(f"[asr] failed: {error!r}", flush=True)
            raise HTTPException(503, OUT_OF_MEMORY if "out of memory" in str(error).lower()
                                else f"Speech recognition failed: {error}")

    # ---------- conversations ----------
    @app.post("/sessions/{session}", dependencies=protected)
    def keep_session(session: str):
        """Called when a conversation opens and every few seconds after: narration waits meanwhile."""
        gate.touch_session(session[:64])
        server.warm_up()
        return {"ok": True, "ready": server.state == "ready", "status": server.state}

    @app.delete("/sessions/{session}", dependencies=protected)
    def end_session(session: str):
        gate.end_session(session[:64])
        narrator.wake()
        return {"ok": True}

    # ---------- narration ----------
    @app.get("/narration", dependencies=protected)
    def narration():
        voice = voices.active()
        done = store.keys(voice.version)
        listed = [{"key": s["key"], "title": s["title"], "sources": s["sources"], "total": len(s["hashes"]),
                   "done": sum(1 for h in s["hashes"] if h in done),
                   "failed": narrator.failed_count(voice.version, s["hashes"])} for s in stories.ordered()]
        return {"voice": {"id": voice.id, "name": voice.name}, "paused": narrator.paused, "talking": gate.talking(),
                "ready": server.state == "ready", "status": server.state, "current": narrator.current,
                "error": narrator.error, "disk_bytes": store.size(), "stories": listed}

    def check_key(key: str):
        if not KEY_RE.match(key):
            raise HTTPException(400, "Bad story key")

    @app.put("/narration/stories/{key}", dependencies=protected)
    def put_story(key: str, payload: StoryIn):
        check_key(key)
        if any(len(s) > 600 for s in payload.sentences):
            raise HTTPException(400, "A sentence is too long.")
        stories.put(key, payload.title, payload.sentences, payload.source)
        narrator.wake()
        return {"ok": True}

    @app.delete("/narration/stories/{key}", dependencies=protected)
    def delete_story(key: str, source: str):
        check_key(key)
        store.remove_sentences(stories.remove(key, source))
        return {"ok": True}

    @app.post("/narration/pause", dependencies=protected)
    def pause(payload: PauseIn):
        narrator.set_paused(payload.paused)
        return {"ok": True, "paused": narrator.paused}

    @app.post("/narration/retry", dependencies=protected)
    def retry():
        narrator.retry_failed()
        return {"ok": True}

    @app.post("/narration/cleanup", dependencies=protected)
    def cleanup():
        """Delete audio made with versions of voices that no longer exist."""
        current = {v.version for v in voices.list()}
        before = store.size()
        for folder in [f for f in store.folder.iterdir() if f.is_dir()]:
            if folder.name not in current:
                store.drop_version(folder.name)
        return {"ok": True, "freed_bytes": before - store.size()}

    # ---------- voices ----------
    @app.get("/voices", dependencies=protected)
    def list_voices():
        return {"active": voices.active().id, "voices": [v.full() for v in voices.list()]}

    def read_upload(upload: Optional[UploadFile]):
        if upload is None:
            return None
        data = upload.file.read(MAX_UPLOAD + 1)
        if len(data) > MAX_UPLOAD:
            raise HTTPException(413, "That file is larger than 25 MB.")
        return data or None

    def reference_for(upload, copy_from: str):
        data = read_upload(upload)
        if data:
            return prepare_reference(data)
        if copy_from:
            source = voices.get(copy_from)
            if not source:
                raise VoiceError("The voice to copy the clip from doesn't exist.")
            return source.reference.read_bytes()
        return None

    @app.post("/voices", dependencies=protected)
    def create_voice(name: str = Form(""), description: str = Form(""), transcript: str = Form(""),
                     style: str = Form(""), speed: str = Form("1"), copy_from: str = Form(""),
                     file: Optional[UploadFile] = File(None)):
        voice = voices.save(None, name, description, transcript, style, speed, reference_for(file, copy_from))
        return voice.full()

    @app.post("/voices/active", dependencies=protected)
    def set_active(payload: ActiveIn):
        voice = voices.set_active(payload.id)
        narrator.wake()
        return {"ok": True, "active": voice.id}

    @app.post("/voices/transcribe", dependencies=protected)
    def transcribe_clip(file: UploadFile = File(...)):
        ready()
        pcm, rate = audio.read_wav(prepare_reference(read_upload(file) or b""))
        try:
            return server.asr.transcribe(pcm, rate)
        except Exception as error:
            raise HTTPException(503, f"Speech recognition failed: {error}")

    @app.put("/voices/{voice_id}", dependencies=protected)
    def change_voice(voice_id: str, name: str = Form(""), description: str = Form(""), transcript: str = Form(""),
                     style: str = Form(""), speed: str = Form("1"), file: Optional[UploadFile] = File(None)):
        voice = voices.save(voice_id, name, description, transcript, style, speed, reference_for(file, ""))
        narrator.wake()
        return voice.full()

    @app.delete("/voices/{voice_id}", dependencies=protected)
    def delete_voice(voice_id: str):
        voices.delete(voice_id)
        return {"ok": True}

    @app.get("/voices/{voice_id}/reference", dependencies=protected)
    def reference(voice_id: str):
        voice = voices.get(voice_id)
        if not voice:
            raise HTTPException(404, "No such voice")
        return FileResponse(voice.reference, media_type="audio/wav")

    @app.post("/preview", dependencies=protected)
    def preview(text: str = Form(...), transcript: str = Form(""), style: str = Form(""), speed: str = Form("1"),
                copy_from: str = Form(""), file: Optional[UploadFile] = File(None)):
        """Hear settings before saving them. Nothing is stored."""
        ready()
        text = text.strip()[:300]
        if not text:
            raise HTTPException(400, "Type something to say.")
        transcript, style, speed = check_settings(transcript, style, speed)
        clip = reference_for(file, copy_from)
        if clip is None:
            raise HTTPException(400, "Add a reference clip.")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "reference.wav"
            path.write_bytes(clip)
            voice = Voice("preview", "preview", "", transcript, style, speed, path,
                          version_of(engine.id, clip, transcript, style, speed))
            try:
                with gate.live(READING):
                    pcm = b"".join(engine.synthesize(text, voice, False, threading.Event()))
            except Exception as error:
                print(f"[voice] preview failed: {error!r}", flush=True)
                raise HTTPException(503, explain(error))
        data, _, media = audio.encode(pcm, engine.sample_rate)
        return Response(data, media_type=media)

    return app


app = create_app()
