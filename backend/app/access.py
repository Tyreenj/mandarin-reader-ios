"""Who may see which story, plus small shared helpers."""
import datetime as dt

from fastapi import HTTPException
from sqlalchemy import or_
from sqlalchemy.orm import Session

from .models import Story, User


def visible_stories(db: Session, user: User):
    """Built-in stories plus the user's own imports."""
    return db.query(Story).filter(or_(Story.owner_id.is_(None), Story.owner_id == user.id))


def get_visible_story(db: Session, user: User, story_id: int) -> Story:
    # Someone else's private story is reported exactly like a missing one.
    story = visible_stories(db, user).filter(Story.id == story_id).first()
    if not story:
        raise HTTPException(404, "Story not found")
    return story


def client_time(value) -> dt.datetime:
    """Parse an ISO timestamp from the app into naive UTC. Missing, bad or future values mean 'now'."""
    now = dt.datetime.utcnow()
    if not value:
        return now
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return now
    if parsed.tzinfo:
        parsed = parsed.astimezone(dt.timezone.utc).replace(tzinfo=None)
    return min(parsed, now)


def clean_text(value: str) -> str:
    """Imported text is shown in web pages: neutralise anything that looks like markup."""
    return (value or "").replace("<", "＜").replace(">", "＞")
