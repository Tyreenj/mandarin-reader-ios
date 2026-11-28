"""
Chinese dictionary lookup for the hover-definition reader feature.

Uses CC-CEDICT (https://cc-cedict.org), an open Chinese-English dictionary
released under a Creative Commons Attribution-ShareAlike license, freely
redistributable with attribution. On first run this module downloads the
dictionary file to a local cache. If the machine has no internet access,
it falls back to pypinyin for pinyin only (definitions will be empty)
so the app still works.

Attribution: CC-CEDICT, https://cc-cedict.org/, CC BY-SA 4.0.
"""
import os
import re
import jieba
import httpx
from pypinyin import pinyin, Style

CEDICT_URL = "https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.zip"
CACHE_DIR = os.environ.get("DICT_CACHE_DIR", "/app/dict_cache")
CEDICT_TXT_PATH = os.path.join(CACHE_DIR, "cedict_ts.u8")

_dict_simplified = {}
_dict_traditional = {}
_loaded = False


TONE_MARKS = {
    "a": "āáǎàa", "e": "ēéěèe", "i": "īíǐìi", "o": "ōóǒòo",
    "u": "ūúǔùu", "ü": "ǖǘǚǜü", "v": "ǖǘǚǜü",
}


def _mark_syllable(syllable: str) -> str:
    m = re.match(r"^([a-zA-Züv:]+)([1-5])$", syllable, re.IGNORECASE)
    if not m:
        return syllable
    letters, tone = m.group(1), int(m.group(2))
    letters = letters.replace("v", "ü").replace("V", "Ü").replace("u:", "ü")
    if tone == 5:
        return letters
    idx = tone - 1
    lower = letters.lower()
    if "a" in lower:
        pos = lower.index("a")
    elif "e" in lower:
        pos = lower.index("e")
    elif "ou" in lower:
        pos = lower.index("o")
    else:
        # mark the last vowel (covers i/o/u/ü and the "iu"/"ui" cases)
        vowels = "aeiouü"
        positions = [i for i, c in enumerate(lower) if c in vowels]
        pos = positions[-1] if positions else None
    if pos is None:
        return letters
    ch = letters[pos]
    replacement = TONE_MARKS.get(ch.lower(), ch * 5)[idx]
    if ch.isupper():
        replacement = replacement.upper()
    return letters[:pos] + replacement + letters[pos + 1:]


def numbered_to_accented(pinyin_str: str) -> str:
    """Convert CC-CEDICT style numbered pinyin ('ni3 hao3') to accented ('nǐ hǎo')."""
    return " ".join(_mark_syllable(s) for s in pinyin_str.split())


def _parse_line(line: str):
    # CC-CEDICT format: Traditional Simplified [pin1 yin1] /def 1/def 2/
    m = re.match(r"^(\S+)\s+(\S+)\s+\[([^\]]+)\]\s+/(.+)/\s*$", line.strip())
    if not m:
        return None
    trad, simp, py, defs = m.groups()
    definitions = [d for d in defs.split("/") if d]
    return trad, simp, py, definitions


def ensure_dictionary_downloaded():
    os.makedirs(CACHE_DIR, exist_ok=True)
    if os.path.exists(CEDICT_TXT_PATH):
        return True
    zip_path = os.path.join(CACHE_DIR, "cedict.zip")
    try:
        with httpx.Client(timeout=60) as client:
            resp = client.get(CEDICT_URL, follow_redirects=True)
            resp.raise_for_status()
            with open(zip_path, "wb") as f:
                f.write(resp.content)
        import zipfile
        with zipfile.ZipFile(zip_path) as z:
            for name in z.namelist():
                if name.lower().startswith("cedict") or name.endswith(".u8"):
                    with z.open(name) as src, open(CEDICT_TXT_PATH, "wb") as dst:
                        dst.write(src.read())
                    break
        os.remove(zip_path)
        return os.path.exists(CEDICT_TXT_PATH)
    except Exception as e:
        print(f"[dictionary] Could not download CC-CEDICT automatically: {e}")
        print(f"[dictionary] Download it manually and place the file at: {CEDICT_TXT_PATH}")
        return False


def load_dictionary():
    global _loaded
    if _loaded:
        return
    ok = ensure_dictionary_downloaded()
    if ok and os.path.exists(CEDICT_TXT_PATH):
        with open(CEDICT_TXT_PATH, encoding="utf-8") as f:
            for line in f:
                if line.startswith("#") or not line.strip():
                    continue
                parsed = _parse_line(line)
                if not parsed:
                    continue
                trad, simp, py, defs = parsed
                entry = {"pinyin": py, "definitions": defs}
                _dict_simplified.setdefault(simp, []).append(entry)
                _dict_traditional.setdefault(trad, []).append(entry)
        jieba.initialize()
    _loaded = True


def word_pinyin(word: str) -> str:
    syllables = pinyin(word, style=Style.TONE, heteronym=False)
    return " ".join(s[0] for s in syllables)


MINOR_SENSES = ("surname ", "variant of", "old variant", "used in ")


def _most_common(word: str, entries: list):
    """CC-CEDICT lists readings in no useful order (都 starts with the surname Du), so prefer
    ordinary senses with the word's usual pronunciation."""
    if len(entries) == 1:
        return entries[0]
    usual = word_pinyin(word).replace(" ", "").lower()

    def rank(entry):
        first = entry["definitions"][0] if entry["definitions"] else ""
        minor = entry["pinyin"][:1].isupper() or first.startswith(MINOR_SENSES)
        differs = numbered_to_accented(entry["pinyin"]).replace(" ", "").lower() != usual
        return (minor, differs)

    return min(entries, key=rank)


def lookup(word: str):
    """Look up a word (simplified or traditional). Falls back to pinyin-only."""
    entries = _dict_simplified.get(word) or _dict_traditional.get(word)
    if entries:
        best = _most_common(word, entries)
        return {
            "word": word,
            "pinyin": numbered_to_accented(best["pinyin"]),
            "definitions": best["definitions"],
        }
    return {
        "word": word,
        "pinyin": word_pinyin(word),
        "definitions": [],
    }


def segment_with_definitions(text: str):
    """Segment Chinese text and attach pinyin + definition to each token."""
    load_dictionary()
    tokens = list(jieba.cut(text))
    result = []
    for tok in tokens:
        if CJK_RE.match(tok):
            result.append(lookup(tok))
        else:
            result.append({"word": tok, "pinyin": "", "definitions": [], "punct": True})
    return result


# A sentence ends at 。！？ (or ! ?) plus any closing quotes/brackets, or at the end of a line.
SENTENCE_SPLIT_RE = re.compile(r"""[^。！？!?\n]*[。！？!?]+[”’」』）》】"')\]]*|[^。！？!?\n]+""")
CJK_RE = re.compile(r"^[㐀-䶿一-鿿]+$")


def split_sentences(text: str):
    """Split Chinese text into sentences on 。！？ (and a trailing fragment, if any)."""
    return [s for s in (m.group(0).strip() for m in SENTENCE_SPLIT_RE.finditer(text)) if s]


def segment_story(text: str):
    """
    Segment Chinese text sentence-by-sentence, attaching pinyin, definition,
    the full containing sentence (for sentence mining) and a sentence number "s".
    Paragraph breaks are returned as punctuation tokens with "br": true.
    """
    load_dictionary()
    result = []
    sentence_no = 0
    for paragraph in text.split("\n"):
        sentences = split_sentences(paragraph)
        if not sentences:
            continue
        if result:
            result.append({"word": "\n", "pinyin": "", "definitions": [], "sentence": "",
                           "punct": True, "br": True})
        for sentence in sentences:
            for tok in jieba.cut(sentence):
                if CJK_RE.match(tok):
                    entry = lookup(tok)
                else:
                    entry = {"word": tok, "pinyin": "", "definitions": [], "punct": True}
                entry["sentence"] = sentence
                entry["s"] = sentence_no
                result.append(entry)
            sentence_no += 1
    return result
