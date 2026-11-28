import csv
import datetime as dt
import html
import io
import random
import re
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import UserWord, User, Deck, DeckWord
from ..schemas import WordReviewIn
from ..auth import get_current_user
from ..access import client_time, clean_text
from ..srs import schedule_next
from ..word_import import parse_words, ImportProblem
from .. import dictionary, ollama_client

router = APIRouter(prefix="/api/words", tags=["words"])

MAX_IMPORT_CHARS = 3_000_000


class DefineWordIn(BaseModel):
    word: str
    context: str = ""


class ExplainIn(BaseModel):
    sentence: str = Field(min_length=1, max_length=600)


class BulkWordIn(BaseModel):
    hanzi: str = Field(min_length=1, max_length=32)
    pinyin: str = ""
    definition: str = ""
    sentence: str = ""


class BulkIn(BaseModel):
    words: List[BulkWordIn] = Field(max_length=500)
    status: str = "learning"  # learning | known
    deck_id: Optional[int] = None
    deck_name: Optional[str] = None
    reviewed_at: Optional[str] = None


class ImportIn(BaseModel):
    text: str
    status: str = "known"
    deck_id: Optional[int] = None
    deck_name: Optional[str] = None
    overwrite: bool = False


class PinyinIn(BaseModel):
    texts: List[str] = Field(max_length=50)


def _iso(value):
    return value.isoformat() + "Z" if value else None


def _word_json(w: UserWord):
    return {
        "id": w.id, "hanzi": w.hanzi, "pinyin": w.pinyin, "definition": w.definition,
        "sentence": w.sentence, "status": w.status, "due_at": _iso(w.due_at),
        "repetitions": w.repetitions, "ease": w.ease, "interval_days": w.interval_days,
        "last_reviewed_at": _iso(w.last_reviewed_at),
    }


def _mine(db: Session, user: User):
    return db.query(UserWord).filter(UserWord.user_id == user.id)


def _new_word(user: User, hanzi: str, pinyin="", definition="", sentence="") -> UserWord:
    return UserWord(
        user_id=user.id, hanzi=hanzi, pinyin=pinyin, definition=definition, sentence=sentence,
        status="learning", ease=2.5, interval_days=0, repetitions=0, due_at=dt.datetime.utcnow(),
    )


def _apply_known(word: UserWord, when: dt.datetime, days: float = 30):
    word.status = "known"
    word.repetitions = max(word.repetitions or 0, 3)
    word.interval_days = max(word.interval_days or 0, days)
    word.due_at = when + dt.timedelta(days=days)


def _already_applied(word: UserWord, payload_time, when: dt.datetime) -> bool:
    """A replayed or older offline change must not overwrite a newer review."""
    return bool(payload_time and word.last_reviewed_at and when <= word.last_reviewed_at)


def _get_deck(db: Session, user: User, deck_id, deck_name) -> Optional[Deck]:
    if deck_id:
        deck = db.query(Deck).filter(Deck.id == deck_id, Deck.user_id == user.id).first()
        if not deck:
            raise HTTPException(404, "Deck not found")
        return deck
    name = (deck_name or "").strip()[:128]
    if not name:
        return None
    deck = db.query(Deck).filter(Deck.user_id == user.id, Deck.name == name).first()
    if not deck:
        deck = Deck(user_id=user.id, name=name)
        db.add(deck)
        db.flush()
    return deck


def _link(db: Session, deck: Deck, word: UserWord):
    db.flush()
    exists = db.query(DeckWord).filter(DeckWord.deck_id == deck.id, DeckWord.word_id == word.id).first()
    if not exists:
        db.add(DeckWord(deck_id=deck.id, word_id=word.id))


@router.post("/define")
async def define_word(payload: DefineWordIn, user: User = Depends(get_current_user)):
    try:
        result = await ollama_client.define_word(payload.word, payload.context)
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")
    return result


@router.post("/explain")
async def explain(payload: ExplainIn, user: User = Depends(get_current_user)):
    try:
        return await ollama_client.explain_sentence(payload.sentence)
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")


@router.post("/pinyin")
def pinyin_for(payload: PinyinIn, user: User = Depends(get_current_user)):
    """Pinyin for short texts; used to compare speech recognition results by sound."""
    return {"pinyin": [dictionary.word_pinyin(t[:200]) for t in payload.texts]}


@router.get("")
def list_words(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return [_word_json(w) for w in _mine(db, user).order_by(UserWord.due_at).all()]


@router.get("/due")
def due_words(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    now = dt.datetime.utcnow()
    words = _mine(db, user).filter(UserWord.due_at <= now).order_by(UserWord.due_at).all()
    return [_word_json(w) for w in words]


@router.post("/review")
def review_word(payload: WordReviewIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    when = client_time(payload.reviewed_at)
    word = _mine(db, user).filter(UserWord.hanzi == payload.hanzi).first()
    if not word:
        word = _new_word(user, payload.hanzi, payload.pinyin, payload.definition, payload.sentence)
        db.add(word)
        db.flush()
    elif _already_applied(word, payload.reviewed_at, when):
        return {"ok": True, "status": word.status, "interval_days": word.interval_days, "stale": True}

    ease, interval, reps, due_at, status = schedule_next(
        word.ease, word.interval_days, word.repetitions, max(0, min(5, payload.grade)), now=when
    )
    word.ease, word.interval_days, word.repetitions = ease, interval, reps
    word.due_at, word.status = due_at, status
    word.last_reviewed_at = when
    if payload.pinyin:
        word.pinyin = payload.pinyin
    if payload.definition:
        word.definition = payload.definition
    if payload.sentence and not word.sentence:
        word.sentence = payload.sentence
    db.commit()
    return {"ok": True, "status": word.status, "interval_days": word.interval_days}


@router.post("/mark-known")
def mark_known(payload: WordReviewIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    when = client_time(payload.reviewed_at)
    word = _mine(db, user).filter(UserWord.hanzi == payload.hanzi).first()
    if not word:
        word = _new_word(user, payload.hanzi, payload.pinyin, payload.definition, payload.sentence)
        db.add(word)
    elif _already_applied(word, payload.reviewed_at, when):
        return {"ok": True, "stale": True}
    _apply_known(word, when)
    word.last_reviewed_at = when
    if payload.sentence and not word.sentence:
        word.sentence = payload.sentence
    db.commit()
    return {"ok": True}


@router.post("/bulk")
def bulk(payload: BulkIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Add several words at once: as new words to study, or as already known."""
    if payload.status not in ("learning", "known"):
        raise HTTPException(400, "Status must be 'learning' or 'known'")
    when = client_time(payload.reviewed_at)
    deck = _get_deck(db, user, payload.deck_id, payload.deck_name)
    existing = {w.hanzi: w for w in _mine(db, user).filter(
        UserWord.hanzi.in_([w.hanzi for w in payload.words])).all()}
    added = updated = 0
    for item in payload.words:
        word = existing.get(item.hanzi)
        if not word:
            word = _new_word(user, item.hanzi, item.pinyin, item.definition, item.sentence)
            db.add(word)
            existing[item.hanzi] = word
            added += 1
            if payload.status == "known":
                _apply_known(word, when)
        elif payload.status == "known" and not _already_applied(word, payload.reviewed_at, when):
            _apply_known(word, when)
            word.last_reviewed_at = when
            updated += 1
        if deck:
            _link(db, deck, word)
    db.commit()
    return {"ok": True, "added": added, "updated": updated, "deck_id": deck.id if deck else None}


@router.post("/import")
def import_words(payload: ImportIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if len(payload.text) > MAX_IMPORT_CHARS:
        raise HTTPException(413, "That file is too large (limit about 3 million characters).")
    if payload.status not in ("learning", "known"):
        raise HTTPException(400, "Status must be 'learning' or 'known'")
    try:
        rows, invalid = parse_words(payload.text)
    except ImportProblem as e:
        raise HTTPException(400, str(e))
    if not rows:
        raise HTTPException(400, "No Chinese words were found in that text.")

    dictionary.load_dictionary()
    target_deck = _get_deck(db, user, payload.deck_id, payload.deck_name)
    existing = {w.hanzi: w for w in _mine(db, user).all()}
    decks_by_name = {}
    now = dt.datetime.utcnow()
    added = updated = skipped = 0

    for row in rows:
        word = existing.get(row["hanzi"])
        is_new = word is None
        if is_new:
            looked_up = None
            if not row.get("pinyin") or not row.get("definition"):
                looked_up = dictionary.lookup(row["hanzi"])
            word = _new_word(
                user, row["hanzi"],
                (row.get("pinyin") or looked_up["pinyin"])[:128],
                (row.get("definition") or "; ".join(looked_up["definitions"]))[:512],
                row.get("sentence", ""),
            )
            db.add(word)
            existing[row["hanzi"]] = word
            added += 1
        elif payload.overwrite:
            for field in ("pinyin", "definition", "sentence"):
                if row.get(field):
                    setattr(word, field, row[field])
            updated += 1
        else:
            skipped += 1

        if is_new or payload.overwrite:
            if row.get("schedule"):  # restoring a CSV backup: keep the saved review schedule
                for field, value in row["schedule"].items():
                    setattr(word, field, value)
            elif (row.get("status") or payload.status) == "known":
                # Spread future reviews out so a large list doesn't all come due on one day.
                days = random.randint(21, 90)
                word.status, word.repetitions, word.interval_days = "known", 3, days
                word.due_at = now + dt.timedelta(days=days)
            else:
                word.status, word.repetitions, word.interval_days = "learning", 0, 0
                word.due_at = now

        if target_deck:
            _link(db, target_deck, word)
        for name in row.get("decks", []):
            if name not in decks_by_name:
                decks_by_name[name] = _get_deck(db, user, None, name)
            _link(db, decks_by_name[name], word)

    db.commit()
    return {"ok": True, "added": added, "updated": updated, "skipped": skipped, "invalid": invalid}


def _safe_cell(value) -> str:
    """Stop spreadsheet programs from treating exported text as a formula."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@") else text


@router.get("/export")
def export_words(format: str = "csv", deck_id: Optional[int] = None,
                 db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if format not in ("csv", "anki"):
        raise HTTPException(400, "Format must be 'csv' or 'anki'")
    query = _mine(db, user)
    if deck_id:
        _get_deck(db, user, deck_id, None)
        query = query.join(DeckWord, DeckWord.word_id == UserWord.id).filter(DeckWord.deck_id == deck_id)
    words = query.order_by(UserWord.id).all()

    deck_names = {}
    for word_id, name in (db.query(DeckWord.word_id, Deck.name).join(Deck, Deck.id == DeckWord.deck_id)
                          .filter(Deck.user_id == user.id).all()):
        deck_names.setdefault(word_id, []).append(name)

    out = io.StringIO()
    stamp = dt.date.today().isoformat()
    if format == "anki":
        out.write("#separator:tab\n#html:true\n#columns:Front\tBack\tTags\n#tags column:3\n")
        for w in words:
            back = "<br>".join(html.escape(re.sub(r"\s+", " ", part))
                               for part in (w.pinyin, w.definition, w.sentence) if part)
            front = re.sub(r"\s+", " ", w.hanzi)
            tags = " ".join(["mandarin-reader", w.status] + [
                re.sub(r"\s+", "_", n) for n in deck_names.get(w.id, [])])
            out.write(f"{front}\t{back}\t{tags}\n")
        filename, media = f"mandarin-anki-{stamp}.txt", "text/plain; charset=utf-8"
    else:
        out.write("﻿")  # lets Excel detect UTF-8
        writer = csv.writer(out)
        writer.writerow(["hanzi", "pinyin", "definition", "sentence", "status", "ease", "interval_days",
                         "repetitions", "due_at", "last_reviewed_at", "decks"])
        for w in words:
            writer.writerow([_safe_cell(v) for v in (
                w.hanzi, w.pinyin, w.definition, w.sentence, w.status)] + [
                w.ease, w.interval_days, w.repetitions, _iso(w.due_at) or "",
                _iso(w.last_reviewed_at) or "", _safe_cell("|".join(deck_names.get(w.id, [])))])
        filename, media = f"mandarin-words-{stamp}.csv", "text/csv; charset=utf-8"

    return Response(out.getvalue().encode("utf-8"), media_type=media,
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})
