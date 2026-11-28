from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session
import datetime as dt

from ..database import get_db
from ..models import Story, UserStoryProgress, User, Book
from ..access import visible_stories, get_visible_story, client_time
from ..schemas import StoryProgressIn, StoryImportIn, ScrollPositionIn, StoryExtractIn, StoryBulkImportIn
from ..auth import get_current_user
from ..dictionary import segment_story
from .. import ollama_client, story_ai

router = APIRouter(prefix="/api/stories", tags=["stories"])


@router.get("")
def list_stories(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    stories = visible_stories(db, user).order_by(Story.level, Story.id).all()
    progress_by_story = {
        p.story_id: p for p in
        db.query(UserStoryProgress).filter(UserStoryProgress.user_id == user.id).all()
    }
    out = []
    for s in stories:
        p = progress_by_story.get(s.id)
        out.append({
            "id": s.id,
            "title_zh": s.title_zh,
            "title_en": s.title_en,
            "level": s.level,
            "tags": s.tags,
            "length": len(s.body_zh),
            "status": p.status if p else "unread",
            "best_score": p.best_score if p else None,
            "private": s.owner_id is not None,
            "book_id": s.book_id,
            "chapter_index": s.chapter_index,
        })
    return out


@router.post("")
def import_story(payload: StoryImportIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    story = Story(
        title_zh=payload.title_zh,
        title_en=payload.title_en,
        level=payload.level,
        tags=payload.tags,
        body_zh=payload.body_zh,
        source="user-import",
        owner_id=user.id,
    )
    db.add(story)
    db.commit()
    db.refresh(story)
    return {"id": story.id}


@router.post("/extract")
async def extract_stories(payload: StoryExtractIn, user: User = Depends(get_current_user)):
    try:
        result = await ollama_client.extract_stories_from_text(payload.raw_text)
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")
    return result


@router.post("/bulk")
def import_stories_bulk(payload: StoryBulkImportIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    created_ids = []
    for s in payload.stories:
        story = Story(
            title_zh=s.title_zh,
            title_en=s.title_en,
            level=payload.level,
            tags=payload.tags,
            body_zh=s.body_zh,
            source="user-import",
            owner_id=user.id,
        )
        db.add(story)
        db.flush()
        created_ids.append(story.id)
    db.commit()
    return {"ok": True, "created": created_ids}


@router.delete("/{story_id}")
def delete_story(story_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    story = get_visible_story(db, user, story_id)
    if story.book_id:
        raise HTTPException(400, "This is a chapter of a book. Delete the whole book instead.")
    db.query(UserStoryProgress).filter(UserStoryProgress.story_id == story_id).delete()
    db.delete(story)
    db.commit()
    return {"ok": True}


@router.get("/{story_id}")
def get_story(story_id: int, download: bool = False,
              db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """download=1 fetches for offline use without marking the story as being read."""
    story = get_visible_story(db, user, story_id)
    segmented = segment_story(story.body_zh)
    progress = db.query(UserStoryProgress).filter(
        UserStoryProgress.user_id == user.id, UserStoryProgress.story_id == story_id
    ).first()
    if not download and (not progress or progress.status == "unread"):
        if not progress:
            progress = UserStoryProgress(user_id=user.id, story_id=story_id)
            db.add(progress)
        progress.status = "reading"
        db.commit()
        db.refresh(progress)
    return {
        "id": story.id,
        "title_zh": story.title_zh,
        "title_en": story.title_en,
        "level": story.level,
        "segmented": segmented,
        "status": progress.status if progress else "unread",
        "scroll_position": (progress.scroll_position or 0.0) if progress else 0.0,
        "private": story.owner_id is not None,
        "book": _book_context(db, story),
    }


def _book_context(db: Session, story: Story):
    if not story.book_id:
        return None
    book = db.query(Book).filter(Book.id == story.book_id).first()
    if not book:
        return None
    ids = [row[0] for row in db.query(Story.id).filter(Story.book_id == book.id)
           .order_by(Story.chapter_index).all()]
    at = ids.index(story.id)
    return {
        "id": book.id, "title": book.title, "chapter_number": at + 1, "chapter_count": len(ids),
        "prev_id": ids[at - 1] if at > 0 else None,
        "next_id": ids[at + 1] if at + 1 < len(ids) else None,
    }


@router.post("/{story_id}/scroll")
def save_scroll(story_id: int, payload: ScrollPositionIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    get_visible_story(db, user, story_id)
    when = client_time(payload.at)
    progress = db.query(UserStoryProgress).filter(
        UserStoryProgress.user_id == user.id, UserStoryProgress.story_id == story_id
    ).first()
    if not progress:
        progress = UserStoryProgress(user_id=user.id, story_id=story_id, status="reading")
        db.add(progress)
    elif payload.at and progress.last_read_at and when < progress.last_read_at:
        return {"ok": True, "stale": True}  # an older offline update; keep the newer position
    progress.scroll_position = max(0.0, min(1.0, payload.fraction))
    progress.last_read_at = when
    db.commit()
    return {"ok": True}


@router.post("/{story_id}/progress")
def set_progress(story_id: int, payload: StoryProgressIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    get_visible_story(db, user, story_id)
    if payload.status not in ("unread", "reading", "finished"):
        raise HTTPException(400, "Unknown status")
    progress = db.query(UserStoryProgress).filter(
        UserStoryProgress.user_id == user.id, UserStoryProgress.story_id == story_id
    ).first()
    if not progress:
        progress = UserStoryProgress(user_id=user.id, story_id=story_id)
        db.add(progress)
    progress.status = payload.status
    progress.last_read_at = max(client_time(payload.at), progress.last_read_at or dt.datetime.min)
    db.commit()
    return {"ok": True}


@router.get("/{story_id}/ai")
def saved_ai(story_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """The analysis and quiz already written for this user, if any."""
    get_visible_story(db, user, story_id)
    progress = story_ai.progress_of(db, user.id, story_id)
    return {"analysis": progress.analysis_json if progress else None,
            "quiz": progress.quiz_json if progress else None}


@router.post("/{story_id}/analyze")
async def analyze(story_id: int, request: Request,
                  db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    story = get_visible_story(db, user, story_id)
    progress = story_ai.progress_of(db, user.id, story_id)
    if progress and progress.analysis_json:
        return progress.analysis_json
    user_id, title, body = user.id, story.title_zh, story.body_zh
    db.commit()                      # don't hold the database while the AI writes
    analysis = story_ai.clean_analysis(
        await story_ai.while_connected(request, ollama_client.analyze_story(title, body)))
    story_ai.save(db, user_id, story_id, analysis_json=analysis)
    return analysis
