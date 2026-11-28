"""Imported EPUB books. Always private to the person who imported them."""
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Book, Story, UserStoryProgress, User
from ..auth import get_current_user
from ..access import clean_text
from ..epub import parse_epub, EpubError

router = APIRouter(prefix="/api/books", tags=["books"])

MAX_UPLOAD_BYTES = 80 * 1024 * 1024  # picture-heavy books are big, but only the text is kept


def _own_book(db: Session, user: User, book_id: int) -> Book:
    book = db.query(Book).filter(Book.id == book_id, Book.owner_id == user.id).first()
    if not book:
        raise HTTPException(404, "Book not found")
    return book


def _chapters(db: Session, user: User, book_ids):
    """Chapter rows (without their text) and this user's progress, grouped by book."""
    if not book_ids:
        return {}
    rows = (db.query(Story.id, Story.book_id, Story.title_zh, func.length(Story.body_zh))
            .filter(Story.book_id.in_(book_ids)).order_by(Story.chapter_index).all())
    progress = {p.story_id: p for p in db.query(UserStoryProgress).join(
        Story, Story.id == UserStoryProgress.story_id).filter(
        UserStoryProgress.user_id == user.id, Story.book_id.in_(book_ids)).all()}
    grouped = {}
    for story_id, book_id, title, length in rows:
        p = progress.get(story_id)
        grouped.setdefault(book_id, []).append({
            "id": story_id, "title": title, "length": length,
            "status": p.status if p else "unread",
            "scroll_position": (p.scroll_position or 0.0) if p else 0.0,
            "best_score": p.best_score if p else None,
            "last_read_at": p.last_read_at.isoformat() + "Z" if p and p.last_read_at else None,
        })
    return grouped


def _summary(book: Book, chapters):
    total = sum(c["length"] for c in chapters) or 1
    read = sum(c["length"] * (1.0 if c["status"] == "finished" else c["scroll_position"]) for c in chapters)
    started = [c for c in chapters if c["last_read_at"]]
    current = max(started, key=lambda c: c["last_read_at"]) if started else None
    if current and current["status"] == "finished":
        after = chapters[chapters.index(current) + 1:]
        current = after[0] if after else current
    return {
        "id": book.id, "title": book.title, "author": book.author or "", "level": book.level,
        "tags": book.tags or "", "length": total, "chapter_count": len(chapters),
        "finished_count": sum(1 for c in chapters if c["status"] == "finished"),
        "progress": min(1.0, read / total),
        "continue_id": (current or (chapters[0] if chapters else {})).get("id"),
        "started": bool(started),
    }


@router.get("")
def list_books(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    books = db.query(Book).filter(Book.owner_id == user.id).order_by(Book.created_at.desc()).all()
    chapters = _chapters(db, user, [b.id for b in books])
    return [_summary(b, chapters.get(b.id, [])) for b in books]


@router.get("/{book_id}")
def get_book(book_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    book = _own_book(db, user, book_id)
    chapters = _chapters(db, user, [book.id]).get(book.id, [])
    return {**_summary(book, chapters), "chapters": chapters}


@router.post("/import")
def import_book(file: UploadFile = File(...), level: str = Form("HSK4"), tags: str = Form(""),
                db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "That file is larger than 80 MB.")
    name = (file.filename or "book.epub").rsplit(".", 1)[0]
    try:
        parsed = parse_epub(data, fallback_title=name)
    except EpubError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        print(f"[epub] import failed: {e!r}")
        raise HTTPException(400, "This EPUB couldn't be read. It may be damaged or use an unusual layout.")

    if level not in {f"HSK{n}" for n in range(1, 7)}:
        level = "HSK4"
    tags = clean_text(tags)[:256]
    book = Book(owner_id=user.id, title=parsed["title"], author=parsed["author"], level=level, tags=tags)
    db.add(book)
    db.flush()
    for index, chapter in enumerate(parsed["chapters"]):
        db.add(Story(
            title_zh=chapter["title"], title_en=parsed["title"], level=level, tags=tags,
            body_zh=chapter["text"], source="epub", owner_id=user.id, book_id=book.id, chapter_index=index,
        ))
    db.commit()
    return {"id": book.id, "title": book.title, "chapter_count": len(parsed["chapters"])}


@router.delete("/{book_id}")
def delete_book(book_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    book = _own_book(db, user, book_id)
    ids = [row[0] for row in db.query(Story.id).filter(Story.book_id == book.id).all()]
    if ids:
        db.query(UserStoryProgress).filter(UserStoryProgress.story_id.in_(ids)).delete(synchronize_session=False)
        db.query(Story).filter(Story.id.in_(ids)).delete(synchronize_session=False)
    db.delete(book)
    db.commit()
    return {"ok": True}
