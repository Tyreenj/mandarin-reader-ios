from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Deck, DeckWord, UserWord, User
from ..schemas import DeckCreateIn, DeckWordIn
from ..auth import get_current_user

router = APIRouter(prefix="/api/decks", tags=["decks"])


@router.get("")
def list_decks(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    decks = db.query(Deck).filter(Deck.user_id == user.id).order_by(Deck.created_at).all()
    out = []
    for d in decks:
        count = db.query(DeckWord).filter(DeckWord.deck_id == d.id).count()
        out.append({"id": d.id, "name": d.name, "word_count": count})
    return out


@router.post("")
def create_deck(payload: DeckCreateIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    name = payload.name.strip()
    if not name:
        raise HTTPException(400, "Deck name can't be empty")
    deck = Deck(user_id=user.id, name=name)
    db.add(deck)
    db.commit()
    db.refresh(deck)
    return {"id": deck.id, "name": deck.name, "word_count": 0}


@router.delete("/{deck_id}")
def delete_deck(deck_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.user_id == user.id).first()
    if not deck:
        raise HTTPException(404, "Deck not found")
    db.query(DeckWord).filter(DeckWord.deck_id == deck_id).delete()
    db.delete(deck)
    db.commit()
    return {"ok": True}


@router.get("/{deck_id}/words")
def list_deck_words(deck_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.user_id == user.id).first()
    if not deck:
        raise HTTPException(404, "Deck not found")
    word_ids = [dw.word_id for dw in db.query(DeckWord).filter(DeckWord.deck_id == deck_id).all()]
    words = db.query(UserWord).filter(UserWord.id.in_(word_ids)).all() if word_ids else []
    return [
        {
            "id": w.id, "hanzi": w.hanzi, "pinyin": w.pinyin, "definition": w.definition,
            "sentence": w.sentence, "status": w.status, "due_at": w.due_at.isoformat() + "Z",
            "repetitions": w.repetitions,
        }
        for w in words
    ]


@router.post("/{deck_id}/words")
def add_word_to_deck(deck_id: int, payload: DeckWordIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.user_id == user.id).first()
    if not deck:
        raise HTTPException(404, "Deck not found")
    mine = db.query(UserWord).filter(UserWord.user_id == user.id)
    if payload.hanzi:
        word = mine.filter(UserWord.hanzi == payload.hanzi).first()
    else:
        word = mine.filter(UserWord.id == payload.word_id).first()
    if not word:
        raise HTTPException(404, "Word not found")
    existing = db.query(DeckWord).filter(DeckWord.deck_id == deck_id, DeckWord.word_id == word.id).first()
    if not existing:
        db.add(DeckWord(deck_id=deck_id, word_id=word.id))
        db.commit()
    return {"ok": True}


@router.delete("/{deck_id}/words/{word_id}")
def remove_word_from_deck(deck_id: int, word_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.user_id == user.id).first()
    if not deck:
        raise HTTPException(404, "Deck not found")
    db.query(DeckWord).filter(DeckWord.deck_id == deck_id, DeckWord.word_id == word_id).delete()
    db.commit()
    return {"ok": True}
