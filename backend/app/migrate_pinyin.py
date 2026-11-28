"""
One-off migration: convert any already-saved UserWord.pinyin values from
numbered pinyin ('ni3 hao3') to accented pinyin ('nǐ hǎo'), for words that
were tracked before the accent-conversion fix existed.

Run once with:
    docker compose exec web python -m app.migrate_pinyin
"""
import re
from .database import SessionLocal
from .models import UserWord
from .dictionary import numbered_to_accented

NUMBERED_RE = re.compile(r"[a-zA-Züv][1-5](\s|$)", re.IGNORECASE)


def looks_numbered(pinyin: str) -> bool:
    return bool(pinyin) and bool(NUMBERED_RE.search(pinyin))


def main():
    db = SessionLocal()
    try:
        words = db.query(UserWord).all()
        updated = 0
        for w in words:
            if looks_numbered(w.pinyin):
                w.pinyin = numbered_to_accented(w.pinyin)
                updated += 1
        db.commit()
        print(f"Updated {updated} of {len(words)} word(s).")
    finally:
        db.close()


if __name__ == "__main__":
    main()
