from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..database import get_db
from ..schemas import ChatMessageIn, ChatStartIn
from ..auth import get_current_user
from ..models import User, UserStoryProgress, Story
from ..access import visible_stories
from .. import ollama_client

router = APIRouter(prefix="/api/chat", tags=["chat"])


@router.post("/message")
async def chat_message(payload: ChatMessageIn, user: User = Depends(get_current_user)):
    try:
        result = await ollama_client.chat_reply(payload.history, payload.message, payload.level)
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")
    return result


@router.post("/start")
async def chat_start(payload: ChatStartIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    recent = (
        db.query(UserStoryProgress)
        .filter(UserStoryProgress.user_id == user.id)
        .order_by(UserStoryProgress.last_read_at.desc())
        .limit(3)
        .all()
    )
    titles = []
    for p in recent:
        story = visible_stories(db, user).filter(Story.id == p.story_id).first()
        if story:
            titles.append(story.title_zh)
    try:
        result = await ollama_client.start_conversation(payload.level, titles)
    except Exception as e:
        raise HTTPException(502, f"Could not reach Ollama: {e}")
    return result
