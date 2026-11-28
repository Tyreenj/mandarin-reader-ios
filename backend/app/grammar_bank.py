"""The built-in grammar exercises, read from the text files in data/grammar/ (format: its README.txt).
No AI is involved: each exercise carries its own answer, so the app can mark it at once, offline."""
import hashlib
import logging
import os
from collections import Counter
from functools import lru_cache

FOLDER = os.path.join(os.path.dirname(__file__), "data", "grammar")
KINDS = {"F": "fill", "O": "order", "S": "pick"}
BLANK = "___"
log = logging.getLogger(__name__)


def parse_exercise(kind: str, text: str) -> dict:
    """One "F:", "O:" or "S:" line. Raises ValueError, saying what is wrong with it."""
    text, _, note = text.partition(" # ")
    parts = [p.strip() for p in text.split("|")]
    if not all(parts):
        raise ValueError("there is an empty part between two '|'")
    if kind == "F":
        if len(parts) < 4:
            raise ValueError("needs a sentence, at least two choices and the English meaning")
        sentence, options, english = parts[0], parts[1:-1], parts[-1]
        if sentence.count(BLANK) != 1:
            raise ValueError(f"the sentence needs exactly one {BLANK}")
        exercise = {"sentence": sentence, "options": options, "answer": options[0], "en": english}
    elif kind == "S":
        if len(parts) < 3:
            raise ValueError("needs the English meaning and at least two sentences")
        english, options = parts[0], parts[1:]
        exercise = {"options": options, "answer": options[0], "en": english}
    else:
        if len(parts) < 2:
            raise ValueError("needs the English meaning and the tiles")
        english = parts[0]
        orders = [[t.strip() for t in p.split("/")] for p in parts[1:]]
        if len(orders[0]) < 3 or not all(all(order) for order in orders):
            raise ValueError("needs at least three tiles, none empty")
        if any(Counter(order) != Counter(orders[0]) for order in orders[1:]):
            raise ValueError("every accepted order must use the same tiles")
        exercise = {"tiles": orders[0], "answers": orders, "en": english}
    if "options" in exercise and len(set(exercise["options"])) != len(exercise["options"]):
        raise ValueError("the same choice appears twice")
    exercise["type"] = KINDS[kind]
    exercise["note"] = note.strip()
    exercise["id"] = hashlib.sha1(f"{kind}|{text}".encode("utf-8")).hexdigest()[:10]
    return exercise


def parse(folder: str = FOLDER):
    """(points keyed by title, in file order; problems found). A bad line is reported and left out."""
    points, problems = {}, []
    names = sorted(n for n in os.listdir(folder) if n.endswith(".txt") and n.lower() != "readme.txt") \
        if os.path.isdir(folder) else []
    for name in names:
        point = None
        with open(os.path.join(folder, name), encoding="utf-8-sig") as f:
            for number, line in enumerate(f, 1):
                line = line.strip()
                if not line or line.startswith("//"):
                    continue
                if line.startswith("=="):
                    title = line[2:].strip()
                    point = points.setdefault(title, {"title_zh": title, "title_en": "", "level": "", "explanation": "",
                                                      "example_sentences": [], "exercises": []})
                    continue
                key, colon, value = line.partition(":")
                value = value.strip()
                try:
                    if point is None or not colon or not value:
                        raise ValueError("expected '== title', or a line such as 'F: ...' below one")
                    if key in KINDS:
                        point["exercises"].append(parse_exercise(key, value))
                    elif key == "ex":
                        point["example_sentences"].append(value)
                    elif key in ("level", "en", "about"):
                        point[{"level": "level", "en": "title_en", "about": "explanation"}[key]] = value
                    else:
                        raise ValueError(f"unknown line type '{key}'")
                except ValueError as error:
                    problems.append(f"{name} line {number}: {error}")
    return points, problems


@lru_cache(maxsize=1)
def points() -> dict:
    found, problems = parse()
    for problem in problems:
        log.warning("Grammar bank: %s", problem)
    return found


def exercises_for(title_zh: str) -> list:
    point = points().get(title_zh)
    return point["exercises"] if point else []


def new_points() -> list:
    """Points the bank describes completely, so they can be added to the database."""
    return [p for p in points().values() if p["title_en"] and p["level"] and p["explanation"]]
