"""One turn of spoken conversation: your recording is turned into text on the voice computer, the AI
(Ollama, on this server's side) writes a reply, and each sentence is spoken while the next is still
being written. Hanging up - which is how you interrupt - stops both."""
import asyncio
import base64
import re

import httpx

from . import ollama_client, story_ai, voice_client

OPENING = "（对话开始。请你先开口，打个招呼，用一两句话开始聊天。）"
HISTORY_MESSAGES = 16
MIN_AUDIO_BYTES = 4800          # send sound on in pieces of at least a tenth of a second


def system_prompt(level: str, topic: str) -> str:
    prompt = f"""你是小明，一个友好、耐心的中文对话伙伴，正在和一位中文学习者用语音聊天。学习者的水平大约是 {level}。
规则：
- 只用简体中文回答。不要拼音、英文翻译、表情符号、括号注释或任何格式，因为你的话会被直接读出来。
- 用适合 {level} 的词汇和语法，句子要短。每次回答一到三句话，像真正的口语聊天。
- 经常问一个简单的问题，让对话继续下去。
- 如果对方说错了，在回答里自然地用正确的说法重复一遍，不要长篇讲解。
- 如果对方用英语问某个词怎么说，用简单的中文回答，并说出那个中文词。
- 对方的话来自语音识别，可能有错字，请按最可能的意思理解；实在听不懂，就请对方再说一次。
- 对方可能打断你（你的话以……结尾表示被打断了）。这时直接回应对方的新内容。"""
    if topic.strip():
        prompt += f"\n今天的话题或场景：{topic.strip()}"
    return prompt


def build_messages(level: str, topic: str, history: list, heard) -> list:
    """The chat for Ollama. `history` is [{role, text}]; `heard` is None when the AI should open."""
    messages = [{"role": "system", "content": system_prompt(level, topic)}]
    spoken = [(m["role"], m["text"].strip()) for m in history if m["text"].strip()][-HISTORY_MESSAGES:]
    spoken.append(("user", heard.strip() if heard else OPENING))
    for role, text in spoken:
        if messages[-1]["role"] == role:        # two things said in a row, e.g. after an interruption
            messages[-1]["content"] += " " + text
        else:
            messages.append({"role": role, "content": text})
    return messages


_END = re.compile(r"""[。！？!?\n…]+[”’」』）》】"')\]]*""")
_SOFT = "，,；;：:"
_ASIDE = re.compile(r"[（(][^（）()]*[A-Za-zÀ-ɏ̀-ͯǍ-ǜ][^（）()]*[)）]")
_UNSPOKEN = re.compile(r"[\U0001F000-\U0001FAFF☀-➿️*#_`~]")
_SPEAKABLE = re.compile(r"[㐀-䶿一-鿿A-Za-z0-9]")


def clean_sentence(text: str) -> str:
    """Remove what shouldn't be read aloud. Returns "" if nothing speakable is left."""
    text = _UNSPOKEN.sub("", _ASIDE.sub("", text))
    text = re.sub(r"^\s*小明\s*[:：]", "", text).strip()
    return text[:300] if _SPEAKABLE.search(text) else ""


class SentenceSplitter:
    """Cuts the reply into sentences as it arrives, so speaking can start with the first one."""

    LONG = 28           # a sentence this long is also cut at a comma

    def __init__(self):
        self.buffer = ""

    def _take(self, end: int, out: list) -> None:
        sentence = clean_sentence(self.buffer[:end])
        self.buffer = self.buffer[end:]
        if sentence:
            out.append(sentence)

    def feed(self, text: str) -> list:
        self.buffer += text
        # Some models think out loud first; none of that is part of the reply.
        self.buffer = re.sub(r"<think>.*?</think>", "", self.buffer, flags=re.S)
        if "<think>" in self.buffer:
            return []
        out = []
        while True:
            found = _END.search(self.buffer)
            if found:
                self._take(found.end(), out)
                continue
            if len(self.buffer) >= self.LONG:
                cut = max(self.buffer.rfind(mark) for mark in _SOFT)
                if cut >= 8:
                    self._take(cut + 1, out)
                    continue
            return out

    def flush(self) -> list:
        out = []
        self.buffer = self.buffer.split("<think>")[0]
        self._take(len(self.buffer), out)
        return out


async def transcribe(recording: bytes) -> str:
    try:
        async with voice_client.client(httpx.Timeout(60.0, connect=5.0)) as http:
            reply = await http.post("/transcribe", content=recording, headers={"Content-Type": "audio/wav"})
    except httpx.HTTPError:
        raise RuntimeError("Can't reach the voice computer. Check that it's on and awake.")
    if reply.status_code != 200:
        raise RuntimeError(voice_client.error_detail(reply, "Your speech couldn't be understood."))
    return str(reply.json().get("text", "")).strip()


async def keep_session(session: str) -> None:
    """Tells the voice computer a conversation is on, so narration waits."""
    try:
        async with voice_client.client(4.0) as http:
            await http.post(f"/sessions/{session}")
    except httpx.HTTPError:
        pass


async def _speak(http: httpx.AsyncClient, index: int, sentence: str, voice: str):
    """Events carrying one sentence's sound as it is made."""
    try:
        async with http.stream("POST", "/stream", json={"text": sentence, "voice": voice}) as reply:
            if reply.status_code != 200:
                await reply.aread()
                yield {"type": "voice_error", "index": index,
                       "message": voice_client.error_detail(reply, "The voice couldn't say that.")}
                return
            rate = int(reply.headers.get("x-sample-rate", 24000))

            def sound(pcm):
                return {"type": "audio", "index": index, "rate": rate, "data": base64.b64encode(pcm).decode("ascii")}

            waiting = b""
            async for part in reply.aiter_bytes():
                waiting += part
                if len(waiting) >= MIN_AUDIO_BYTES:
                    whole = len(waiting) // 2 * 2        # never split a 16-bit sample
                    yield sound(waiting[:whole])
                    waiting = waiting[whole:]
            if len(waiting) >= 2:
                yield sound(waiting[:len(waiting) // 2 * 2])
    except httpx.HTTPError:
        yield {"type": "voice_error", "index": index, "message": "The voice computer stopped answering."}


async def run_turn(session: str, level: str, topic: str, history: list, recording: bytes = None, voice: str = ""):
    """Yields the events of one turn: heard / nothing, then sentence, audio..., sentence_end for each
    sentence of the reply, then done. "error" ends it early."""
    await keep_session(session)
    heard = None
    if recording is not None:
        try:
            heard = await transcribe(recording)
        except (RuntimeError, ValueError) as error:
            yield {"type": "error", "message": str(error)}
            return
        if not heard:
            yield {"type": "nothing"}
            return
        yield {"type": "heard", "text": heard}

    sentences = asyncio.Queue()

    async def write():
        splitter = SentenceSplitter()
        try:
            async for piece in ollama_client.chat_stream(build_messages(level, topic, history, heard)):
                for sentence in splitter.feed(piece):
                    sentences.put_nowait(sentence)
            for sentence in splitter.flush():
                sentences.put_nowait(sentence)
            sentences.put_nowait(None)
        except Exception as error:
            sentences.put_nowait(error)

    writer = asyncio.ensure_future(write())     # writes ahead while earlier sentences are spoken
    try:
        count = 0
        async with voice_client.client(httpx.Timeout(90.0, connect=5.0)) as http:
            while True:
                item = await sentences.get()
                if item is None:
                    break
                if isinstance(item, Exception):
                    print(f"[conversation] AI failed: {item!r}")
                    yield {"type": "error", "message": story_ai.explain_failure(item)}
                    return
                yield {"type": "sentence", "index": count, "text": item}
                async for event in _speak(http, count, item, voice):
                    yield event
                yield {"type": "sentence_end", "index": count}
                count += 1
        if not count:
            yield {"type": "error", "message": "The AI didn't answer. Try again."}
            return
        yield {"type": "done"}
    finally:
        if not writer.done():
            writer.cancel()                     # stops Ollama writing
            try:
                await writer
            except asyncio.CancelledError:
                pass
