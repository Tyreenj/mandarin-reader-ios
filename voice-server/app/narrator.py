"""Narrates stories in the background, one sentence at a time, whether or not the app is open."""
import json
import threading
import time
from pathlib import Path

from . import audio

MAX_TRIES = 3


class Narrator:
    def __init__(self, root: Path, gate, engine, voices, audio_store, stories, ready=lambda: True,
                 idle_unload: float = 0, unload=lambda: None):
        self.gate, self.engine, self.voices = gate, engine, voices
        self.audio, self.stories = audio_store, stories
        self.ready, self.idle_unload, self.unload = ready, idle_unload, unload
        self.current = None                 # what is being narrated, for the status page
        self.error = ""
        self._failures = {}                 # (voice version, sentence hash) -> tries
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = None
        self._settings = Path(root) / "narration.json"
        try:
            self.paused = bool(json.loads(self._settings.read_text(encoding="utf-8")).get("paused"))
        except (OSError, ValueError, AttributeError):
            self.paused = False

    def set_paused(self, paused: bool) -> None:
        self.paused = bool(paused)
        self._settings.write_text(json.dumps({"paused": self.paused}), encoding="utf-8")
        if self.paused:
            self.gate.interrupt_background()    # frees the graphics card now, not after this sentence
        self.wake()

    def wake(self) -> None:
        self._wake.set()

    def retry_failed(self) -> None:
        self._failures.clear()
        self.error = ""
        self.wake()

    def _next(self, voice):
        done = self.audio.keys(voice.version)
        for story in self.stories.ordered():
            for number, (sentence, key) in enumerate(zip(story["sentences"], story["hashes"])):
                if key not in done and self._failures.get((voice.version, key), 0) < MAX_TRIES:
                    return story, number, sentence, key
        return None

    def step(self) -> str:
        """Narrate one sentence if there is one and the card is free.
        Returns "done", "interrupted", "failed", "busy" or "idle"."""
        if self.paused or not self.ready():
            return "idle"
        voice = self.voices.active()
        job = self._next(voice)
        if not job:
            return "idle"
        story, number, sentence, key = job
        with self.gate.background() as cancel:
            if cancel is None:
                return "busy"
            self.current = {"key": story["key"], "title": story["title"], "sentence": number + 1,
                            "total": len(story["sentences"])}
            try:
                pcm = b"".join(self.engine.synthesize(sentence, voice, False, cancel))
                if cancel.is_set():
                    return "interrupted"          # half a sentence is thrown away and done again later
                if not pcm:
                    raise RuntimeError("no audio was produced")
                data, extension, _ = audio.encode(pcm, self.engine.sample_rate)
                self.audio.put(voice.version, key, data, extension)
                self.error = ""
                return "done"
            except Exception as error:
                if cancel.is_set():
                    return "interrupted"
                # Trouble with the card itself (a game using its memory, a model that won't load) isn't
                # the sentence's fault: try it again later instead of giving up on it.
                if self.engine.loaded and "out of memory" not in str(error).lower():
                    self._failures[(voice.version, key)] = self._failures.get((voice.version, key), 0) + 1
                else:
                    self.unload()
                self.error = f"{story['title']}: {error}"
                print(f"[narrator] failed on '{sentence[:40]}': {error!r}", flush=True)
                return "failed"
            finally:
                self.current = None
                self.gate.touch()

    def failed_count(self, version: str, hashes) -> int:
        return sum(1 for h in hashes if self._failures.get((version, h), 0) >= MAX_TRIES)

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, daemon=True, name="narrator")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self.wake()
        if self._thread:
            self._thread.join(10)

    def _run(self) -> None:
        pauses = {"done": 0, "interrupted": 0.2, "busy": 0.5, "failed": 10, "idle": 3}
        while not self._stop.is_set():
            try:
                outcome = self.step()
                if outcome == "idle" and self.idle_unload and self.gate.idle_seconds() > self.idle_unload:
                    with self.gate.background() as cancel:
                        if cancel is not None:
                            self.unload()         # frees the graphics card for games and other programs
            except Exception as error:
                print(f"[narrator] {error!r}", flush=True)
                outcome = "failed"
            if pauses[outcome]:
                self._wake.wait(pauses[outcome])
                self._wake.clear()
            else:
                time.sleep(0.01)                  # lets a waiting request in between sentences
