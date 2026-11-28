from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
import datetime as dt

from ..database import get_db
from ..models import GrammarPoint, UserGrammarProgress, User
from ..schemas import GrammarSubmitIn, GrammarScoreIn
from ..auth import get_current_user
from .. import ollama_client, grammar_bank

router = APIRouter(prefix="/api/grammar", tags=["grammar"])


@router.get("")
def list_grammar(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    points = db.query(GrammarPoint).order_by(GrammarPoint.level, GrammarPoint.id).all()
    progress_by_id = {
        p.grammar_id: p for p in
        db.query(UserGrammarProgress).filter(UserGrammarProgress.user_id == user.id).all()
    }
    out = []
    for g in points:
        p = progress_by_id.get(g.id)
        out.append({
            "id": g.id, "title_zh": g.title_zh, "title_en": g.title_en, "level": g.level,
            "attempts": p.attempts if p else 0,
            "best_score": p.best_score if p else None,
            "exercise_count": len(grammar_bank.exercises_for(g.title_zh)),
        })
    return out


@router.get("/{grammar_id}")
def get_grammar(grammar_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    g = db.query(GrammarPoint).filter(GrammarPoint.id == grammar_id).first()
    if not g:
        raise HTTPException(404, "Grammar point not found")
    return {
        "id": g.id, "title_zh": g.title_zh, "title_en": g.title_en, "level": g.level,
        "explanation": g.explanation, "example_sentences": g.example_sentences,
        "exercises": grammar_bank.exercises_for(g.title_zh),
    }


def _record(db: Session, user_id: int, grammar_id: int, score: float) -> UserGrammarProgress:
    """Counts a practice round and keeps the best score."""
    progress = db.query(UserGrammarProgress).filter(
        UserGrammarProgress.user_id == user_id, UserGrammarProgress.grammar_id == grammar_id
    ).first()
    if not progress:
        progress = UserGrammarProgress(user_id=user_id, grammar_id=grammar_id, attempts=0)
        db.add(progress)
    progress.attempts += 1
    progress.last_practiced_at = dt.datetime.utcnow()
    if progress.best_score is None or score > progress.best_score:
        progress.best_score = score
    db.commit()
    return progress


@router.post("/{grammar_id}/score")
def record_score(grammar_id: int, payload: GrammarScoreIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if not db.query(GrammarPoint).filter(GrammarPoint.id == grammar_id).first():
        raise HTTPException(404, "Grammar point not found")
    if payload.correct > payload.total:
        raise HTTPException(422, "More right answers than questions")
    progress = _record(db, user.id, grammar_id, payload.correct / payload.total)
    return {"attempts": progress.attempts, "best_score": progress.best_score}


@router.post("/{grammar_id}/generate")
async def generate_exercises(grammar_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    g = db.query(GrammarPoint).filter(GrammarPoint.id == grammar_id).first()
    if not g:
        raise HTTPException(404, "Grammar point not found")
    try:
        exercises = await ollama_client.generate_grammar_exercises(
            g.title_zh, g.explanation, g.example_sentences or []
        )
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")
    return exercises


@router.post("/{grammar_id}/submit")
async def submit_exercises(grammar_id: int, payload: GrammarSubmitIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    results = []
    total = 0.0
    for ans in payload.answers:
        if ans.exercise_index >= len(payload.exercises):
            continue
        ex = payload.exercises[ans.exercise_index]
        try:
            graded = await ollama_client.grade_grammar_answer(ex, ans.answer)
        except Exception as e:
            raise HTTPException(502, f"Could not reach Ollama: {e}")
        correct = graded.get("correct", False)
        score = 1.0 if correct else 0.0
        total += score
        results.append({
            "exercise_index": ans.exercise_index,
            "correct": correct,
            "score": score,
            "feedback": graded.get("feedback_en", ""),
            "corrected_answer": graded.get("corrected_answer", ""),
        })
    overall = total / len(results) if results else 0.0
    _record(db, user.id, grammar_id, overall)

    return {"overall_score": overall, "results": results}
