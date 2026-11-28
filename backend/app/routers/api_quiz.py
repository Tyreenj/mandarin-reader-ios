from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import UserStoryProgress, User
from ..schemas import QuizSubmitIn
from ..auth import get_current_user
from ..access import get_visible_story
from .. import ollama_client, story_ai

router = APIRouter(prefix="/api/quiz", tags=["quiz"])


@router.post("/{story_id}/generate")
async def generate_quiz(story_id: int, request: Request, new: bool = False,
                        db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Returns the saved quiz, writing one first if there isn't one. new=true replaces it."""
    story = get_visible_story(db, user, story_id)
    progress = story_ai.progress_of(db, user.id, story_id)
    saved = progress.quiz_json if progress else None
    if saved and not new:
        return saved
    user_id, title, body = user.id, story.title_zh, story.body_zh
    db.commit()                      # don't hold the database while the AI writes
    if saved:
        quiz = await story_ai.while_connected(request, story_ai.new_quiz(title, body, saved))
    else:
        quiz = story_ai.clean_quiz(await story_ai.while_connected(
            request, ollama_client.generate_comprehension_quiz(title, body)))
    story_ai.save(db, user_id, story_id, quiz_json=quiz)
    return quiz


@router.post("/{story_id}/submit")
async def submit_quiz(story_id: int, payload: QuizSubmitIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """
    Body: {"quiz": <the object returned by /generate>, "answers": [{"question_index": 0, "answer": "..."}]}
    Grades multiple-choice locally and short answers via Ollama, then returns
    per-question results + overall score.
    """
    get_visible_story(db, user, story_id)
    questions = payload.quiz.get("questions", [])
    results = []
    total = 0.0
    for ans in payload.answers:
        if ans.question_index >= len(questions):
            continue
        q = questions[ans.question_index]
        if q.get("type") == "multiple_choice":
            correct_idx = q.get("correct_index")
            correct = str(ans.answer) == str(correct_idx)
            score = 1.0 if correct else 0.0
            options = q.get("options", [])
            correct_text = options[correct_idx] if isinstance(correct_idx, int) and correct_idx < len(options) else ""
            feedback = "Correct!" if correct else f"The correct answer was: {correct_text}"
        else:
            try:
                graded = await ollama_client.grade_short_answer(
                    q.get("question", ""), q.get("model_answer", ""), ans.answer
                )
            except Exception as e:
                raise HTTPException(502, f"Could not reach Ollama: {e}")
            correct = graded.get("correct", False)
            score = 1.0 if correct else 0.0
            feedback = graded.get("feedback_en", "")
        total += score
        results.append({
            "question_index": ans.question_index,
            "correct": correct, "score": score, "feedback": feedback,
        })

    overall = total / len(results) if results else 0.0

    progress = db.query(UserStoryProgress).filter(
        UserStoryProgress.user_id == user.id, UserStoryProgress.story_id == story_id
    ).first()
    if not progress:
        progress = UserStoryProgress(user_id=user.id, story_id=story_id)
        db.add(progress)
    progress.status = "finished"
    if progress.best_score is None or overall > progress.best_score:
        progress.best_score = overall
    db.commit()

    return {"overall_score": overall, "results": results}
