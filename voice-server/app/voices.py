"""Voices are folders you can also edit by hand:

    data/voices/<id>/voice.json       name, description, transcript, style, speed
    data/voices/<id>/reference.wav    3-30 seconds of the voice to copy

"style" is an instruction such as 请用尽可能慢地语速说一句话。 When it is empty the voice is cloned
as closely as possible, which needs "transcript" to be exactly what the reference says.
"""
import hashlib
import json
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

from . import audio

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
MIN_SECONDS, MAX_SECONDS = 2.0, 30.0
SYNTH_VERSION = "1"         # change to make all narration be generated again
DEFAULT_TRANSCRIPT = "希望你以后能够做的比我还好呦。"


class VoiceError(ValueError):
    """A problem to show to the person editing voices."""


@dataclass(frozen=True)
class Voice:
    id: str
    name: str
    description: str
    transcript: str
    style: str
    speed: float
    reference: Path
    version: str

    def public(self) -> dict:
        return {"id": self.id, "name": self.name, "description": self.description, "version": self.version}

    def full(self) -> dict:
        return {**self.public(), "transcript": self.transcript, "style": self.style, "speed": self.speed}


def check_settings(transcript: str, style: str, speed) -> tuple:
    transcript, style = (transcript or "").strip(), (style or "").strip()
    try:
        speed = float(speed)
    except (TypeError, ValueError):
        raise VoiceError("Speed must be a number.")
    if not 0.5 <= speed <= 1.5:
        raise VoiceError("Speed must be between 0.5 and 1.5.")
    if "<|" in style or "<|" in transcript:
        raise VoiceError("Leave out <| |> markers.")
    if len(style) > 300 or len(transcript) > 600:
        raise VoiceError("The style or transcript is too long.")
    if not style and not transcript:
        raise VoiceError("Type what the reference clip says (or choose a style).")
    return transcript, style, speed


def version_of(model: str, reference: bytes, transcript: str, style: str, speed: float) -> str:
    """Changes whenever the voice would sound different."""
    # With a style the transcript isn't used, so editing it must not regenerate anything.
    said = "" if style else transcript
    parts = "\x00".join([SYNTH_VERSION, model, said, style, f"{speed:.2f}"]).encode("utf-8")
    return hashlib.sha256(parts + b"\x00" + hashlib.sha256(reference).digest()).hexdigest()[:16]


def prepare_reference(data: bytes) -> bytes:
    """Any uploaded or recorded clip -> mono 24 kHz WAV of acceptable length."""
    if shutil.which("ffmpeg"):
        with tempfile.TemporaryDirectory() as folder:
            source, target = os.path.join(folder, "in"), os.path.join(folder, "out.wav")
            with open(source, "wb") as handle:
                handle.write(data)
            result = subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", source, "-vn", "-ac", "1", "-ar", "24000",
                 "-t", str(MAX_SECONDS + 1), "-c:a", "pcm_s16le", target], capture_output=True, timeout=60)
            if result.returncode != 0:
                raise VoiceError("That file couldn't be read as audio.")
            with open(target, "rb") as handle:
                data = handle.read()
    try:
        pcm, rate = audio.read_wav(data)
    except ValueError as error:
        raise VoiceError(str(error))
    seconds = len(pcm) / 2 / rate
    if seconds < MIN_SECONDS:
        raise VoiceError(f"The clip is only {seconds:.1f} s long. Use {MIN_SECONDS:.0f} to {MAX_SECONDS:.0f} seconds.")
    if seconds > MAX_SECONDS:
        raise VoiceError(f"The clip is longer than {MAX_SECONDS:.0f} seconds. 5 to 15 works best.")
    if rate < 16000:
        raise VoiceError("The clip's sample rate is too low (16 kHz or more is needed).")
    return audio.wav_bytes(pcm, rate)


def _tone(seconds: float = 3.0, rate: int = 24000) -> bytes:
    """A stand-in reference for the test engine."""
    pcm = b"".join(struct.pack("<h", int(6000 * math.sin(2 * math.pi * 220 * i / rate))) for i in range(int(seconds * rate)))
    return audio.wav_bytes(pcm, rate)


class VoiceLibrary:
    def __init__(self, root: Path, model: str, default_reference: Path = None):
        self.folder = Path(root) / "voices"
        self.settings = Path(root) / "voice-settings.json"
        self.model = model
        self.default_reference = default_reference
        self._lock = threading.RLock()
        self._versions = {}         # voice id -> (what it was computed from, version)
        self.folder.mkdir(parents=True, exist_ok=True)
        self._seed()

    def _seed(self) -> None:
        if self.list():
            return
        source = self.default_reference
        data = source.read_bytes() if source and source.is_file() else _tone()
        self._write("default", {"name": "Default", "description": "CosyVoice's sample voice",
                                "transcript": DEFAULT_TRANSCRIPT, "style": "", "speed": 1.0}, data)

    def _load(self, folder: Path):
        reference, config = folder / "reference.wav", folder / "voice.json"
        try:
            with open(config, encoding="utf-8-sig") as handle:
                data = json.load(handle)
            transcript, style, speed = check_settings(data.get("transcript"), data.get("style"), data.get("speed", 1.0))
            stat = reference.stat()
        except (OSError, ValueError, AttributeError) as error:
            print(f"[voices] skipping '{folder.name}': {error}", flush=True)
            return None
        stamp = (stat.st_mtime_ns, stat.st_size, transcript, style, speed)
        known = self._versions.get(folder.name)
        if not known or known[0] != stamp:
            known = (stamp, version_of(self.model, reference.read_bytes(), transcript, style, speed))
            self._versions[folder.name] = known
        return Voice(folder.name, str(data.get("name") or folder.name), str(data.get("description") or ""),
                     transcript, style, speed, reference, known[1])

    def list(self) -> list:
        with self._lock:
            found = [self._load(f) for f in sorted(self.folder.iterdir()) if f.is_dir() and ID_RE.match(f.name)]
            return [v for v in found if v]

    def get(self, voice_id: str):
        if not ID_RE.match(voice_id or ""):
            return None
        with self._lock:
            folder = self.folder / voice_id
            return self._load(folder) if folder.is_dir() else None

    def active(self) -> Voice:
        with self._lock:
            try:
                with open(self.settings, encoding="utf-8") as handle:
                    voice = self.get(json.load(handle).get("active"))
            except (OSError, ValueError, AttributeError, TypeError):
                voice = None
            if voice:
                return voice
            voices = self.list()
            if not voices:
                self._seed()
                voices = self.list()
            return next((v for v in voices if v.id == "default"), voices[0])

    def set_active(self, voice_id: str) -> Voice:
        voice = self.get(voice_id)
        if not voice:
            raise VoiceError("There's no voice with that name.")
        with self._lock:
            _write_atomic(self.settings, json.dumps({"active": voice.id}).encode("utf-8"))
        return voice

    def _write(self, voice_id: str, fields: dict, reference: bytes = None) -> None:
        folder = self.folder / voice_id
        folder.mkdir(parents=True, exist_ok=True)
        if reference is not None:
            _write_atomic(folder / "reference.wav", reference)
        _write_atomic(folder / "voice.json", json.dumps(fields, ensure_ascii=False, indent=2).encode("utf-8"))

    def new_id(self, name: str) -> str:
        base = re.sub(r"[^A-Za-z0-9_-]+", "-", name).strip("-").lower()[:30] or "voice"
        candidate, number = base, 2
        while (self.folder / candidate).exists():
            candidate, number = f"{base}-{number}", number + 1
        return candidate

    def save(self, voice_id, name, description, transcript, style, speed, reference: bytes = None) -> Voice:
        """Create (voice_id None) or change a voice. `reference` must come from prepare_reference()."""
        name = (name or "").strip()[:60]
        if not name:
            raise VoiceError("Give the voice a name.")
        transcript, style, speed = check_settings(transcript, style, speed)
        with self._lock:
            if voice_id is None:
                if reference is None:
                    raise VoiceError("Add a reference clip.")
                voice_id = self.new_id(name)
            elif not self.get(voice_id):
                raise VoiceError("There's no voice with that name.")
            self._write(voice_id, {"name": name, "description": (description or "").strip()[:120],
                                   "transcript": transcript, "style": style, "speed": speed}, reference)
            return self.get(voice_id)

    def delete(self, voice_id: str) -> None:
        with self._lock:
            if not self.get(voice_id):
                raise VoiceError("There's no voice with that name.")
            if len(self.list()) <= 1:
                raise VoiceError("Keep at least one voice.")
            if self.active().id == voice_id:
                raise VoiceError("Switch to another voice before deleting this one.")
            shutil.rmtree(self.folder / voice_id)
            self._versions.pop(voice_id, None)


def _write_atomic(path: Path, data: bytes) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)
