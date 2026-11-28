"""Turns an uploaded word list into rows. Accepts:
  - one word per line, or several words separated by spaces / commas
  - CSV or tab-separated lists such as HSK lists ("1,爱,ài,to love")
  - Anki "notes in plain text" exports
  - this app's own CSV export (which also restores the review schedule)
"""
import csv
import datetime as dt
import html
import io
import re

from .access import client_time, clean_text

MAX_ROWS = 20_000
_CJK = "㐀-䶿一-鿿"
CJK_RUN = re.compile(f"[{_CJK}]+")
ONLY_CJK = re.compile(f"^[{_CJK}]+$")
TAG = re.compile(r"<[^<>]*>")


class ImportProblem(ValueError):
    pass


def _strip_markup(cell: str) -> str:
    cell = re.sub(r"<br\s*/?>", " ", cell, flags=re.IGNORECASE)
    cell = html.unescape(TAG.sub("", cell))
    return clean_text(cell).strip()


def _unguard(cell: str) -> str:
    return cell[1:] if len(cell) > 1 and cell[0] == "'" and cell[1] in "=+-@" else cell


def _future_time(value):
    """Due dates may be in the future, unlike review times."""
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return None
    if parsed.tzinfo:
        parsed = parsed.astimezone(dt.timezone.utc).replace(tzinfo=None)
    return parsed


def _backup_rows(records):
    rows, invalid = [], 0
    for record in records:
        r = {(k or "").strip().lower(): _unguard((v or "").strip()) for k, v in record.items() if k}
        hanzi = r.get("hanzi", "")
        if not hanzi or len(hanzi) > 32 or not CJK_RUN.search(hanzi):
            invalid += 1
            continue
        row = {"hanzi": clean_text(hanzi)}
        for field in ("pinyin", "definition", "sentence"):
            row[field] = clean_text(r.get(field, ""))
        status = r.get("status", "")
        if status in ("known", "learning"):
            row["status"] = status
        due = _future_time(r.get("due_at"))
        if due and status in ("known", "learning"):
            try:
                row["schedule"] = {
                    "status": status,
                    "ease": min(5.0, max(1.3, float(r.get("ease") or 2.5))),
                    "interval_days": min(36500.0, max(0.0, float(r.get("interval_days") or 0))),
                    "repetitions": min(1000, max(0, int(float(r.get("repetitions") or 0)))),
                    "due_at": due,
                    "last_reviewed_at": client_time(r["last_reviewed_at"]) if r.get("last_reviewed_at") else None,
                }
            except (ValueError, OverflowError):
                pass
        row["decks"] = [clean_text(n)[:128] for n in r.get("decks", "").split("|") if n.strip()]
        rows.append(row)
    return rows, invalid


def parse_words(text: str):
    """Returns (rows, number_of_lines_that_could_not_be_used)."""
    text = text.lstrip("﻿")
    lines = [ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
    if not lines:
        return [], 0
    if len(lines) > MAX_ROWS:
        raise ImportProblem(f"Too many lines (limit {MAX_ROWS}). Split the file and import it in parts.")

    sample = lines[:50]
    delimiter = "\t" if sum("\t" in ln for ln in sample) * 2 > len(sample) else ","
    first = [c.strip().lower() for c in lines[0].split(delimiter)]
    csv.field_size_limit(1_000_000)
    try:
        if "hanzi" in first:
            body = text[text.index(lines[0]):]
            reader = csv.DictReader(io.StringIO(body), delimiter=delimiter)
            reader.fieldnames = [(f or "").strip().lower() for f in reader.fieldnames]
            return _backup_rows(reader)
        table = list(csv.reader(io.StringIO("\n".join(lines)), delimiter=delimiter))
    except csv.Error as e:
        raise ImportProblem(f"Could not read that file: {e}")

    rows, invalid, seen = [], 0, set()

    def add(hanzi, pinyin="", definition=""):
        if not hanzi or len(hanzi) > 32 or hanzi in seen:
            return
        seen.add(hanzi)
        rows.append({"hanzi": hanzi, "pinyin": pinyin[:128], "definition": definition[:512]})

    for raw_cells in table:
        cells = [_strip_markup(c) for c in raw_cells]
        cells = [c for c in cells if c]
        if not cells:
            continue
        # A line made only of Chinese words ("你好 谢谢、再见") is a list of words.
        words = [w for c in cells for w in re.split(r"[\s，、；;/|｜]+", c) if w]
        if words and all(ONLY_CJK.match(w) for w in words):
            # ...unless it is a two/three column row with a Chinese-only definition (rare).
            for w in words:
                add(w)
            continue
        at = next((i for i, c in enumerate(cells) if CJK_RUN.search(c)), None)
        if at is None:
            invalid += 1
            continue
        match = CJK_RUN.search(cells[at])
        rest = [c for c in cells[at + 1:] if not c.isdigit() and not ONLY_CJK.match(c)]
        # "爱 ài love" in a single column: the dictionary fills in pinyin and meaning.
        pinyin = rest[0] if rest else ""
        definition = rest[1] if len(rest) > 1 else ""
        if pinyin and not definition and (";" in pinyin or len(pinyin) > 40):
            pinyin, definition = "", pinyin
        add(match.group(0), pinyin, definition)
    return rows, invalid
