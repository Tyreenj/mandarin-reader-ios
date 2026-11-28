from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from typing import Optional
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import PushSubscription, NotificationSettings, User
from ..auth import get_current_user
from ..vapid_keys import get_public_key_b64
from ..notifications import send_push

router = APIRouter(prefix="/api/push", tags=["push"])


class SubscribeIn(BaseModel):
    endpoint: str
    keys: dict  # {"p256dh": "...", "auth": "..."}


class NotificationSettingsIn(BaseModel):
    daily_reminder_enabled: Optional[bool] = None
    daily_reminder_time: Optional[str] = None
    due_words_alert_enabled: Optional[bool] = None


@router.get("/vapid-public-key")
def vapid_public_key():
    return {"key": get_public_key_b64()}


@router.post("/subscribe")
def subscribe(payload: SubscribeIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    existing = db.query(PushSubscription).filter(PushSubscription.endpoint == payload.endpoint).first()
    if existing:
        existing.user_id = user.id
        existing.p256dh = payload.keys.get("p256dh", "")
        existing.auth = payload.keys.get("auth", "")
    else:
        db.add(PushSubscription(
            user_id=user.id, endpoint=payload.endpoint,
            p256dh=payload.keys.get("p256dh", ""), auth=payload.keys.get("auth", ""),
        ))
    db.commit()
    return {"ok": True}


@router.post("/unsubscribe")
def unsubscribe(payload: SubscribeIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    db.query(PushSubscription).filter(
        PushSubscription.endpoint == payload.endpoint, PushSubscription.user_id == user.id
    ).delete()
    db.commit()
    return {"ok": True}


@router.get("/settings")
def get_settings(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    s = db.query(NotificationSettings).filter(NotificationSettings.user_id == user.id).first()
    if not s:
        return {"daily_reminder_enabled": False, "daily_reminder_time": "09:00", "due_words_alert_enabled": False}
    return {
        "daily_reminder_enabled": s.daily_reminder_enabled,
        "daily_reminder_time": s.daily_reminder_time,
        "due_words_alert_enabled": s.due_words_alert_enabled,
    }


@router.post("/settings")
def save_settings(payload: NotificationSettingsIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    s = db.query(NotificationSettings).filter(NotificationSettings.user_id == user.id).first()
    if not s:
        s = NotificationSettings(user_id=user.id)
        db.add(s)
    if payload.daily_reminder_enabled is not None:
        s.daily_reminder_enabled = payload.daily_reminder_enabled
    if payload.daily_reminder_time is not None:
        s.daily_reminder_time = payload.daily_reminder_time
    if payload.due_words_alert_enabled is not None:
        s.due_words_alert_enabled = payload.due_words_alert_enabled
    db.commit()
    return {"ok": True}


@router.post("/test")
async def send_test(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    subs = db.query(PushSubscription).filter(PushSubscription.user_id == user.id).all()
    if not subs:
        raise HTTPException(400, "No push subscription found. Enable notifications first.")
    sent = 0
    for sub in subs:
        ok = await send_push(
            {"endpoint": sub.endpoint, "keys": {"p256dh": sub.p256dh, "auth": sub.auth}},
            "读中文", "Test notification — it works! 🎉", "/dashboard",
        )
        if ok:
            sent += 1
    return {"ok": True, "sent": sent, "total": len(subs)}
