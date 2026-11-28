"""Everything this server holds for the signed-in person, for copying onto the iPad."""
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..access import visible_stories
from ..auth import get_current_user
from ..database import get_db
from ..models import (Book, Deck, DeckWord, GrammarPoint, NotificationSettings, Story, User, UserGrammarProgress,
                      UserSettings, UserStoryProgress, UserWord)

router = APIRouter(prefix="/api/export", tags=["export"])


def _iso(value):
    return value.isoformat() + "Z" if value else None


@router.get("")
def export_everything(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    stories = visible_stories(db, user).order_by(Story.id).all()
    visible = {s.id for s in stories}
    decks = db.query(Deck).filter(Deck.user_id == user.id).order_by(Deck.id).all()
    links = {}
    for deck_id, word_id in db.query(DeckWord.deck_id, DeckWord.word_id).filter(
            DeckWord.deck_id.in_([d.id for d in decks])).all():
        links.setdefault(deck_id, []).append(word_id)
    theme = db.query(UserSettings).filter(UserSettings.user_id == user.id).first()
    notify = db.query(NotificationSettings).filter(NotificationSettings.user_id == user.id).first()
    titles = {g.id: g.title_zh for g in db.query(GrammarPoint).all()}
    return {
        "version": 1,
        "stories": [{
            "id": s.id, "title_zh": s.title_zh, "title_en": s.title_en or "", "level": s.level, "tags": s.tags or "",
            "body_zh": s.body_zh, "source": s.source, "private": s.owner_id is not None, "book_id": s.book_id,
            "chapter_index": s.chapter_index,
        } for s in stories],
        "books": [{
            "id": b.id, "title": b.title, "author": b.author or "", "level": b.level, "tags": b.tags or "",
            "created_at": _iso(b.created_at),
        } for b in db.query(Book).filter(Book.owner_id == user.id).order_by(Book.id).all()],
        "progress": [{
            "story_id": p.story_id, "status": p.status, "best_score": p.best_score,
            "last_read_at": _iso(p.last_read_at), "scroll_position": p.scroll_position or 0.0,
            "analysis": p.analysis_json, "quiz": p.quiz_json,
        } for p in db.query(UserStoryProgress).filter(UserStoryProgress.user_id == user.id).all()
            if p.story_id in visible],
        "words": [{
            "id": w.id, "hanzi": w.hanzi, "pinyin": w.pinyin or "", "definition": w.definition or "",
            "sentence": w.sentence or "", "status": w.status, "ease": w.ease, "interval_days": w.interval_days,
            "repetitions": w.repetitions, "due_at": _iso(w.due_at), "last_reviewed_at": _iso(w.last_reviewed_at),
            "created_at": _iso(w.created_at),
        } for w in db.query(UserWord).filter(UserWord.user_id == user.id).order_by(UserWord.id).all()],
        "decks": [{"id": d.id, "name": d.name, "created_at": _iso(d.created_at), "words": links.get(d.id, [])}
                  for d in decks],
        "grammar": [{
            "title_zh": titles[p.grammar_id], "attempts": p.attempts, "best_score": p.best_score,
            "last_practiced_at": _iso(p.last_practiced_at),
        } for p in db.query(UserGrammarProgress).filter(UserGrammarProgress.user_id == user.id).all()
            if p.grammar_id in titles],
        "theme": (theme.theme_json if theme else None) or {},
        "notify": {
            "daily_reminder_enabled": notify.daily_reminder_enabled, "daily_reminder_time": notify.daily_reminder_time,
            "due_words_alert_enabled": notify.due_words_alert_enabled,
        } if notify else {},
    }
