"""Small audio helpers. Sound travels through the server as 16-bit mono PCM bytes."""
import io
import wave


def wav_bytes(pcm: bytes, rate: int) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(pcm)
    return buffer.getvalue()


def read_wav(data: bytes):
    """(16-bit mono PCM, sample rate). Raises ValueError for anything else."""
    try:
        with wave.open(io.BytesIO(data)) as source:
            channels, width, rate = source.getnchannels(), source.getsampwidth(), source.getframerate()
            pcm = source.readframes(source.getnframes())
    except (wave.Error, EOFError) as error:
        raise ValueError(f"Not a readable WAV file ({error})")
    if width != 2 or channels < 1 or rate < 8000:
        raise ValueError("The audio must be 16-bit WAV at 8 kHz or more")
    if channels > 1:        # keep the first channel
        step = 2 * channels
        pcm = b"".join(pcm[i:i + 2] for i in range(0, len(pcm) - step + 1, step))
    return pcm, rate


def encode(pcm: bytes, rate: int):
    """(file bytes, extension, media type). MP3 when the libraries for it are there, otherwise WAV."""
    try:
        import numpy as np
        import soundfile as sf

        buffer = io.BytesIO()
        sf.write(buffer, np.frombuffer(pcm, dtype=np.int16), rate, format="MP3")
        return buffer.getvalue(), ".mp3", "audio/mpeg"
    except Exception:
        return wav_bytes(pcm, rate), ".wav", "audio/wav"
