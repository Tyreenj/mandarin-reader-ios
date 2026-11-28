"""Builds the data bundled inside the app (ios-app/www/data/), so it works without any server.

Run this on a computer after changing the built-in stories or grammar, then commit the result:

    .venv-local\\Scripts\\python.exe ios-app\\scripts\\build_data.py

(test-local.bat creates .venv-local and downloads the dictionary the first time.)
The dictionary choices are made with the server's own code, so both give the same answers.
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "ios-app", "www", "data")
os.environ.setdefault("DICT_CACHE_DIR", os.path.join(ROOT, "data-local", "dict_cache"))
sys.path.insert(0, os.path.join(ROOT, "backend"))
sys.dont_write_bytecode = True

import jieba  # noqa: E402
from jieba.finalseg.prob_emit import P as EMIT  # noqa: E402
from jieba.finalseg.prob_start import P as START  # noqa: E402
from jieba.finalseg.prob_trans import P as TRANS  # noqa: E402
from pypinyin.constants import PHRASES_DICT  # noqa: E402

from app import dictionary, grammar_bank  # noqa: E402

CJK_RANGES = ((0x3400, 0x4DBF), (0x4E00, 0x9FFF))


def write(name, text):
    with open(os.path.join(OUT, name), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print(f"{name:16} {len(text.encode('utf-8')) / 1048576:6.2f} MB")


def clean(value):
    return " ".join(str(value).split())


def main():
    if not dictionary.ensure_dictionary_downloaded():
        sys.exit("The CC-CEDICT dictionary is missing. Run test-local.bat once, then try again.")
    dictionary.load_dictionary()
    os.makedirs(OUT, exist_ok=True)

    # word <tab> pinyin <tab> meanings joined by "/". A traditional spelling whose entry is the same
    # as another word's is written as: word <tab> = <tab> that word.
    lines, seen = [], {}
    for word in list(dictionary._dict_simplified) + [w for w in dictionary._dict_traditional
                                                     if w not in dictionary._dict_simplified]:
        found = dictionary.lookup(word)
        value = (clean(found["pinyin"]), "/".join(clean(d) for d in found["definitions"]))
        if value in seen:
            lines.append(f"{word}\t=\t{seen[value]}")
        else:
            seen[value] = word
            lines.append(f"{word}\t{value[0]}\t{value[1]}")
    write("dict.txt", "\n".join(lines) + "\n")

    # How common each word is, for splitting text into words (jieba's table).
    frequencies = []
    with jieba.dt.get_dict_file() as f:
        for raw in f:
            word, count = raw.decode("utf-8").split(" ")[:2]
            frequencies.append((word, int(count)))
    write("words.txt", "".join(f"{w} {n}\n" for w, n in frequencies))
    write("hmm.json", json.dumps({"start": START, "trans": TRANS, "emit": EMIT}, ensure_ascii=False, separators=(",", ":")))

    # Pinyin for single characters, and for words whose pinyin differs from their characters'.
    single = {}
    for low, high in CJK_RANGES:
        for code in range(low, high + 1):
            ch = chr(code)
            sound = dictionary.word_pinyin(ch)
            if sound != ch:
                single[ch] = sound
    write("chars.txt", "".join(f"{c}\t{p}\n" for c, p in single.items()))
    # Every word pypinyin knows (it decides where words end), with its pinyin where that differs.
    phrases = []
    for word in PHRASES_DICT:
        sound = dictionary.word_pinyin(word)
        phrases.append(f"{word}\t{'' if sound == ' '.join(single.get(c, c) for c in word) else sound}\n")
    write("phrases.txt", "".join(phrases))

    # Built-in stories and grammar.
    data = os.path.join(ROOT, "backend", "app", "data")
    with open(os.path.join(data, "stories.json"), encoding="utf-8") as f:
        stories = [{"title_zh": s["title_zh"], "title_en": s.get("title_en", ""), "level": s.get("level", "HSK1"),
                    "tags": s.get("tags", ""), "body_zh": s["body_zh"]} for s in json.load(f)]
    with open(os.path.join(data, "grammar_points.json"), encoding="utf-8") as f:
        points = json.load(f)
    titles = {p["title_zh"] for p in points}
    points += [p for p in grammar_bank.new_points() if p["title_zh"] not in titles]
    grammar = [{"id": number, "title_zh": p["title_zh"], "title_en": p["title_en"], "level": p.get("level", "HSK1"),
                "explanation": p["explanation"], "example_sentences": p.get("example_sentences", []),
                "exercises": grammar_bank.exercises_for(p["title_zh"])} for number, p in enumerate(points, 1)]
    write("content.json", json.dumps({"stories": stories, "grammar": grammar}, ensure_ascii=False, separators=(",", ":")))

    write("LICENSES.txt", """Data included in this app

dict.txt: CC-CEDICT, https://cc-cedict.org/ , Creative Commons Attribution-ShareAlike 4.0
(https://creativecommons.org/licenses/by-sa/4.0/). Converted: one entry chosen per word.

words.txt, hmm.json: from jieba, https://github.com/fxsjy/jieba , MIT License,
Copyright (c) 2013 Sun Junyi.

chars.txt, phrases.txt: from pypinyin, https://github.com/mozillazg/python-pinyin , MIT License,
Copyright (c) 2016 mozillazg.

hanzi/: stroke data from hanzi-writer-data / Make Me a Hanzi,
https://github.com/chanind/hanzi-writer-data , Arphic Public License. Copyright (c) 1999
Arphic Technology Co., Ltd. Packed into files; the data is unchanged.
""")
    print(f"{len(lines)} dictionary words, {len(stories)} stories, {len(grammar)} grammar points")


if __name__ == "__main__":
    main()
