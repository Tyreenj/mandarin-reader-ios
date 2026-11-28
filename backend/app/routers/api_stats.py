import datetime as dt
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from sqlalchemy import func

from ..database import get_db
from ..models import UserWord, UserStoryProgress, Story, User
from ..auth import get_current_user
from ..access import visible_stories

router = APIRouter(prefix="/api/stats", tags=["stats"])


@router.get("")
def get_stats(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    words = db.query(UserWord).filter(UserWord.user_id == user.id).all()
    known = sum(1 for w in words if w.status == "known")
    learning = sum(1 for w in words if w.status != "known")

    progress_rows = db.query(UserStoryProgress).filter(UserStoryProgress.user_id == user.id).all()
    finished = sum(1 for p in progress_rows if p.status == "finished")

    stories_by_level = {}
    for p in progress_rows:
        if p.status == "finished":
            story = visible_stories(db, user).filter(Story.id == p.story_id).first()
            if story:
                stories_by_level[story.level] = stories_by_level.get(story.level, 0) + 1

    # Words tracked per day over the last 30 days
    since = dt.datetime.utcnow() - dt.timedelta(days=30)
    daily = {}
    for w in words:
        if w.created_at and w.created_at >= since:
            day = w.created_at.date().isoformat()
            daily[day] = daily.get(day, 0) + 1
    daily_series = [{"date": k, "count": v} for k, v in sorted(daily.items())]

    # Reading streak: consecutive days (ending today) with any activity
    activity_dates = set()
    for w in words:
        if w.last_reviewed_at:
            activity_dates.add(w.last_reviewed_at.date())
        elif w.created_at:
            activity_dates.add(w.created_at.date())
    for p in progress_rows:
        if p.last_read_at:
            activity_dates.add(p.last_read_at.date())

    streak = 0
    day = dt.datetime.utcnow().date()
    while day in activity_dates:
        streak += 1
        day -= dt.timedelta(days=1)

    return {
        "words_known": known,
        "words_learning": learning,
        "words_total": len(words),
        "stories_finished": finished,
        "stories_total": len(progress_rows),
        "stories_by_level": stories_by_level,
        "daily_new_words": daily_series,
        "reading_streak_days": streak,
    }
