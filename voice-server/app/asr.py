"""Turns what you said into text (Whisper large-v3-turbo on the same graphics card)."""
import array
import gc
import os
import threading
import time

# Whisper "hears" these in silence and noise, because subtitle files are full of them.
PHANTOMS = ("字幕", "订阅", "訂閱", "点赞", "點贊", "打赏", "打賞", "明镜", "明鏡", "感谢观看", "謝謝觀看", "谢谢观看",
            "Amara.org", "thanks for watching", "thank you for watching")


def is_phantom(text: str) -> bool:
    lower = text.lower()
    return len(text) < 40 and any(p.lower() in lower for p in PHANTOMS)


class WhisperASR:
    def __init__(self, model_dir: str):
        self.model_dir = model_dir
        self._lock = threading.Lock()
        self._model = None

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        with self._lock:
            self._load()

    def _load(self) -> None:
        if self._model is not None:
            return
        import torch
        from opencc import OpenCC
        from transformers import WhisperForConditionalGeneration, WhisperProcessor

        started = time.time()
        print("[asr] loading speech recognition", flush=True)
        self._processor = WhisperProcessor.from_pretrained(self.model_dir)
        model = WhisperForConditionalGeneration.from_pretrained(self.model_dir, torch_dtype=torch.float16)
        self._model = model.to("cuda").eval()
        self._simplified = OpenCC("t2s")
        print(f"[asr] ready in {time.time() - started:.0f}s", flush=True)

    def unload(self) -> None:
        with self._lock:
            if self._model is None:
                return
            self._model = None
            gc.collect()
            import torch
            torch.cuda.empty_cache()

    def transcribe(self, pcm: bytes, rate: int) -> dict:
        with self._lock:
            self._load()
            return self._transcribe(pcm, rate)

    def _transcribe(self, pcm: bytes, rate: int) -> dict:
        import numpy as np
        import torch
        import torchaudio

        nothing = {"text": "", "language": "zh"}
        sound = torch.from_numpy(np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0)
        if rate != 16000:
            sound = torchaudio.functional.resample(sound, rate, 16000)
        sound = sound[:30 * 16000]
        if sound.numel() < 16000 // 5 or float(sound.pow(2).mean().sqrt()) < 0.002:
            return nothing
        tokenizer, config = self._processor.tokenizer, self._model.generation_config
        with torch.inference_mode():
            features = self._processor(sound.numpy(), sampling_rate=16000, return_tensors="pt").input_features
            features = features.to("cuda", dtype=torch.float16)
            # One step tells us whether anyone is speaking, and whether it's Chinese or English.
            start = torch.tensor([[config.decoder_start_token_id]], device="cuda")
            odds = self._model(features, decoder_input_ids=start).logits[0, -1].float().softmax(-1)
            for name in ("<|nospeech|>", "<|nocaptions|>"):
                token = tokenizer.convert_tokens_to_ids(name)
                if token not in (None, tokenizer.unk_token_id) and float(odds[token]) > 0.6:
                    return nothing
            language = "en" if odds[config.lang_to_id["<|en|>"]] > odds[config.lang_to_id["<|zh|>"]] else "zh"
            tokens = self._model.generate(features, language=language, task="transcribe", max_new_tokens=400)
        text = self._processor.batch_decode(tokens, skip_special_tokens=True)[0].strip()
        if language == "zh":
            text = self._simplified.convert(text)
        if is_phantom(text):
            return nothing
        return {"text": text, "language": language}


class FakeASR:
    """Reports a fixed sentence for any sound loud enough (VOICE_ENGINE=fake)."""

    loaded = True

    def load(self) -> None:
        pass

    def unload(self) -> None:
        pass

    def transcribe(self, pcm: bytes, rate: int) -> dict:
        samples = array.array("h", pcm[:len(pcm) // 2 * 2])
        loud = len(samples) > rate // 5 and max(map(abs, samples), default=0) > 500
        return {"text": os.environ.get("VOICE_FAKE_HEARD", "你好，今天天气怎么样？") if loud else "", "language": "zh"}
