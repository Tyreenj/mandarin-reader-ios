"""Speech synthesis. Every engine has:

    id, sample_rate, loaded, load(), unload()
    synthesize(text, voice, stream, cancel)  ->  yields 16-bit mono PCM bytes

Only one synthesis runs at a time (see gate.py). Setting `cancel` stops it early.
"""
import gc
import math
import struct
import sys
import time

SOURCE = "/opt/CosyVoice"


class CosyVoiceEngine:
    """Fun-CosyVoice3-0.5B (https://github.com/FunAudioLLM/CosyVoice, Apache-2.0)."""

    id = "Fun-CosyVoice3-0.5B-2512"
    sample_rate = 24000

    def __init__(self, model_dir: str, fp16: bool = False):
        self.model_dir = model_dir
        self.fp16 = fp16
        self._model = None
        self._cancel = None
        self._error = None

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        if self._model is not None:
            return
        for path in (SOURCE, f"{SOURCE}/third_party/Matcha-TTS"):
            if path not in sys.path:
                sys.path.append(path)
        import torch
        from cosyvoice.cli.cosyvoice import AutoModel

        if not torch.cuda.is_available():
            raise RuntimeError("No NVIDIA graphics card is visible inside the container.")
        started = time.time()
        print(f"[voice] loading {self.id} (fp16={self.fp16})", flush=True)
        model = AutoModel(model_dir=self.model_dir, fp16=self.fp16)
        self._make_cancellable(model.model.llm)
        self._model = model
        print(f"[voice] ready in {time.time() - started:.0f}s", flush=True)

    def _make_cancellable(self, llm) -> None:
        """CosyVoice has no way to stop a sentence half way, and if the thread that writes its sound
        tokens dies, streaming waits for it forever. Wrapping the token generator solves both."""
        original = llm.inference

        def inference(*args, **kwargs):
            try:
                for token in original(*args, **kwargs):
                    if self._cancel is not None and self._cancel.is_set():
                        return
                    yield token
            except Exception as error:
                self._error = error

        llm.inference = inference

    def unload(self) -> None:
        if self._model is None:
            return
        self._model = None
        gc.collect()
        import torch
        torch.cuda.empty_cache()
        print("[voice] model unloaded", flush=True)

    def _speaker(self, voice) -> str:
        """Reads the reference clip once per version of a voice."""
        if voice.version not in self._model.frontend.spk2info:
            if voice.style:
                prompt = f"You are a helpful assistant. {voice.style}<|endofprompt|>"
            else:
                prompt = f"You are a helpful assistant.<|endofprompt|>{voice.transcript}"
            self._model.add_zero_shot_spk(prompt, str(voice.reference), voice.version)
        return voice.version

    def prepare(self, voice) -> None:
        self.load()
        self._speaker(voice)

    def synthesize(self, text: str, voice, stream: bool, cancel):
        self.load()
        speaker = self._speaker(voice)
        self._cancel, self._error = cancel, None
        stream = stream and voice.speed == 1.0      # CosyVoice can only change speed on whole sentences
        # Streaming grows this setting and never puts it back, which would delay every later first word.
        self._model.model.token_hop_len = 25
        method = self._model.inference_instruct2 if voice.style else self._model.inference_zero_shot
        output = method(text, "", "", zero_shot_spk_id=speaker, stream=stream, speed=voice.speed)
        finished = False
        try:
            for chunk in output:
                if cancel.is_set():
                    continue                        # let it run to its end, so it tidies up
                wave = chunk["tts_speech"].clamp(-1, 1).mul(32767).short()
                yield wave.cpu().numpy().reshape(-1).tobytes()
            finished = True
            if self._error and not cancel.is_set():
                raise RuntimeError(str(self._error))
        except Exception as error:
            finished = True
            if not cancel.is_set():
                raise RuntimeError(str(self._error or error))
        finally:
            if not finished:                        # the caller stopped listening
                cancel.set()
                try:
                    for _ in output:
                        pass
                except Exception:
                    pass
            self._cancel = None


class FakeEngine:
    """A tone instead of speech, so everything can be tried without a graphics card (VOICE_ENGINE=fake)."""

    id = "fake"
    sample_rate = 24000

    def __init__(self, chunk_delay: float = 0.05):
        self.chunk_delay = chunk_delay
        self.loaded = False

    def load(self) -> None:
        self.loaded = True

    def unload(self) -> None:
        self.loaded = False

    def prepare(self, voice) -> None:
        self.load()

    def synthesize(self, text: str, voice, stream: bool, cancel):
        self.load()
        if "[fail]" in text:
            raise RuntimeError("asked to fail")
        chunks = max(2, min(40, len(text)))
        samples = self.sample_rate // 10            # 0.1 s of sound per character
        tone = b"".join(struct.pack("<h", int(2500 * math.sin(2 * math.pi * 330 * i / self.sample_rate)))
                        for i in range(samples))
        whole = []
        for _ in range(chunks):
            if cancel.wait(self.chunk_delay):
                return
            if stream:
                yield tone
            else:
                whole.append(tone)
        if whole:
            yield b"".join(whole)
