"""The stories to narrate and the audio made for them, as plain files:

    data/stories/<key>.json                 title and sentences of one story
    data/audio/<voice version>/<hash>.mp3   one sentence in one version of a voice

What still needs doing is simply "sentences without a file", so work carries on after a restart.
"""
import hashlib
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path

KEY_RE = re.compile(r"^[a-f0-9]{16,64}$")
EXTENSIONS = (".mp3", ".wav")


def text_key(text: str) -> str:
    return hashlib.sha256(text.strip().encode("utf-8")).hexdigest()[:32]


class AudioStore:
    def __init__(self, root: Path):
        self.folder = Path(root) / "audio"
        self.folder.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._index = {}            # voice version -> {sentence hash: file name}
        self._bytes = sum(f.stat().st_size for f in self.folder.glob("*/*") if f.is_file())

    def _files(self, version: str) -> dict:
        files = self._index.get(version)
        if files is None:
            folder = self.folder / version
            files = {f.stem: f.name for f in folder.iterdir() if f.suffix in EXTENSIONS} if folder.is_dir() else {}
            self._index[version] = files
        return files

    def keys(self, version: str):
        with self._lock:
            return set(self._files(version))

    def find(self, version: str, key: str):
        with self._lock:
            name = self._files(version).get(key)
            if not name:
                return None
            path = self.folder / version / name
            if path.is_file():
                return path
            del self._files(version)[key]          # deleted by hand
            return None

    def put(self, version: str, key: str, data: bytes, extension: str) -> Path:
        with self._lock:
            folder = self.folder / version
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / (key + extension)
            temporary = path.with_name(path.name + ".tmp")
            temporary.write_bytes(data)
            os.replace(temporary, path)
            self._files(version)[key] = path.name
            self._bytes += len(data)
            return path

    def remove_sentences(self, keys) -> None:
        with self._lock:
            for folder in [f for f in self.folder.iterdir() if f.is_dir()]:
                files = self._files(folder.name)
                for key in keys:
                    name = files.pop(key, None)
                    if name:
                        path = folder / name
                        try:
                            size = path.stat().st_size
                            path.unlink()
                            self._bytes -= size
                        except OSError:
                            pass

    def drop_version(self, version: str) -> None:
        with self._lock:
            folder = self.folder / version
            if folder.is_dir():
                self._bytes -= sum(f.stat().st_size for f in folder.iterdir() if f.is_file())
                shutil.rmtree(folder, ignore_errors=True)
            self._index.pop(version, None)

    def size(self) -> int:
        return max(0, self._bytes)


class StoryStore:
    def __init__(self, root: Path):
        self.folder = Path(root) / "stories"
        self.folder.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._stories = {}
        for path in self.folder.glob("*.json"):
            try:
                story = json.loads(path.read_text(encoding="utf-8"))
                self._index(story)
            except (OSError, ValueError, KeyError, TypeError) as error:
                print(f"[stories] skipping {path.name}: {error}", flush=True)

    def _index(self, story: dict) -> None:
        story["hashes"] = [text_key(s) for s in story["sentences"]]
        self._stories[story["key"]] = story

    def _save(self, story: dict) -> None:
        path = self.folder / f"{story['key']}.json"
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps({k: v for k, v in story.items() if k != "hashes"}, ensure_ascii=False),
                             encoding="utf-8")
        os.replace(temporary, path)

    def put(self, key: str, title: str, sentences: list, source: str) -> None:
        with self._lock:
            old = self._stories.get(key)
            sources = sorted(set(old["sources"] if old else []) | {source})
            story = {"key": key, "title": title, "sentences": [s.strip() for s in sentences if s.strip()],
                     "sources": sources, "added": old["added"] if old else time.time(),
                     "wanted": old.get("wanted", 0) if old else 0}
            self._index(story)
            self._save(story)

    def remove(self, key: str, source: str):
        """Returns the sentence hashes nothing needs any more (empty while another server wants it)."""
        with self._lock:
            story = self._stories.get(key)
            if not story:
                return set()
            story["sources"] = [s for s in story["sources"] if s != source]
            if story["sources"]:
                self._save(story)
                return set()
            del self._stories[key]
            try:
                (self.folder / f"{key}.json").unlink()
            except OSError:
                pass
            still_used = {h for other in self._stories.values() for h in other["hashes"]}
            return set(story["hashes"]) - still_used

    def want(self, sentence_hash: str) -> None:
        """Someone is listening to this sentence: narrate its story before the others."""
        with self._lock:
            for story in self._stories.values():
                if sentence_hash in story["hashes"]:
                    # Saved at most once a minute: this is called for every sentence played.
                    if time.time() - story.get("wanted", 0) > 60:
                        story["wanted"] = time.time()
                        self._save(story)
                    return

    def ordered(self) -> list:
        """Stories being listened to first (latest first), then in the order they were added."""
        with self._lock:
            return sorted(self._stories.values(), key=lambda s: (-s.get("wanted", 0), s["added"]))
