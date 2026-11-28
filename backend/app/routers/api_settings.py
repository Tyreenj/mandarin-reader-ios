from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from typing import Optional
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import UserSettings, User
from ..auth import get_current_user
from .. import ollama_client

router = APIRouter(prefix="/api/settings", tags=["settings"])

DEFAULT_THEME = {
    "paper": "#F2F0E6",
    "paper_raised": "#FBFAF5",
    "ink": "#22252B",
    "seal": "#B23A2E",
    "jade": "#4F7566",
    "amber": "#B8863B",
}


class ThemeIn(BaseModel):
    paper: Optional[str] = None
    paper_raised: Optional[str] = None
    ink: Optional[str] = None
    seal: Optional[str] = None
    jade: Optional[str] = None
    amber: Optional[str] = None


@router.get("")
def get_settings(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    row = db.query(UserSettings).filter(UserSettings.user_id == user.id).first()
    theme = {**DEFAULT_THEME}
    if row and row.theme_json:
        theme.update({k: v for k, v in row.theme_json.items() if v})
    return {"theme": theme, "defaults": DEFAULT_THEME}


@router.post("")
def save_settings(payload: ThemeIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    row = db.query(UserSettings).filter(UserSettings.user_id == user.id).first()
    if not row:
        row = UserSettings(user_id=user.id, theme_json={})
        db.add(row)
    current = dict(row.theme_json or {})
    updates = {k: v for k, v in payload.model_dump().items() if v}
    current.update(updates)
    row.theme_json = current
    db.commit()
    return {"ok": True, "theme": {**DEFAULT_THEME, **current}}


@router.post("/reset")
def reset_settings(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    row = db.query(UserSettings).filter(UserSettings.user_id == user.id).first()
    if row:
        row.theme_json = {}
        db.commit()
    return {"ok": True, "theme": DEFAULT_THEME}


class AIIn(BaseModel):
    host: str
    model: str


@router.get("/ai")
def get_ai(user: User = Depends(get_current_user)):
    return ollama_client.get_config()


@router.post("/ai")
def save_ai(payload: AIIn, user: User = Depends(get_current_user)):
    if not payload.host.startswith(("http://", "https://")):
        raise HTTPException(400, "Host must start with http:// or https://")
    return ollama_client.save_config(payload.host, payload.model)


@router.post("/ai/reset")
def reset_ai(user: User = Depends(get_current_user)):
    return ollama_client.reset_config()


@router.post("/ai/test")
async def test_ai(payload: AIIn, user: User = Depends(get_current_user)):
    try:
        models = await ollama_client.list_models(payload.host)
    except Exception as e:
        return {"ok": False, "error": str(e) or e.__class__.__name__, "models": []}
    return {"ok": True, "models": models, "model_found": payload.model in models}
