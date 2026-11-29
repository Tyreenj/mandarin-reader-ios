import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from .database import Base, engine, ensure_columns
from .routers import (
    pages, api_auth, api_stories, api_words, api_quiz, api_grammar,
    api_settings, api_decks, api_stats, api_chat, api_push, api_hanzi, api_books, api_tts,
    api_ai, api_export, api_voice, api_narration,
)
from .seed import seed_if_empty
from . import narration_sync

Base.metadata.create_all(bind=engine)
ensure_columns()

app = FastAPI(title="Mandarin Reader")

# The iPad app loads its UI from capacitor://localhost and calls this server cross-origin.
# Auth is a Bearer token (no cookies), so a permissive origin policy is safe here.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health():
    """Used by the app's 'Connect to server' screen to verify the address."""
    return {"ok": True, "app": "mandarin-reader"}

app.mount("/static", StaticFiles(directory="app/static"), name="static")

# Browser preview of the iPad app's screens (the same files that get bundled into the app),
# served at /preview/ so they can be tried on a computer or in iPad Safari before building.
PREVIEW_DIR = os.environ.get(
    "APP_PREVIEW_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "ios-app", "www"),
)


class FreshStaticFiles(StaticFiles):
    """Browsers must not keep showing old copies of the preview after an update.
    (Done here, not in an HTTP middleware: that would stop the server noticing when a page is left,
    and the AI would carry on writing for nobody.)"""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


if os.path.isfile(os.path.join(PREVIEW_DIR, "index.html")):
    app.mount("/preview", FreshStaticFiles(directory=PREVIEW_DIR, html=True), name="preview")


@app.get("/sw.js")
def service_worker():
    """Served from root (not /static/) so its default scope covers the whole app,
    which lets notification-click correctly find/focus any open app tab."""
    return FileResponse("app/static/sw.js", media_type="application/javascript")

app.include_router(pages.router)
app.include_router(api_auth.router)
app.include_router(api_stories.router)
app.include_router(api_words.router)
app.include_router(api_quiz.router)
app.include_router(api_grammar.router)
app.include_router(api_settings.router)
app.include_router(api_decks.router)
app.include_router(api_stats.router)
app.include_router(api_chat.router)
app.include_router(api_push.router)
app.include_router(api_hanzi.router)
app.include_router(api_books.router)
app.include_router(api_tts.router)
app.include_router(api_ai.router)
app.include_router(api_export.router)
app.include_router(api_voice.router)
app.include_router(api_narration.router)


_loops = []


@app.on_event("startup")
async def on_startup():
    seed_if_empty()
    import asyncio
    _loops.append(asyncio.create_task(_notification_loop()))
    _loops.append(asyncio.create_task(narration_sync.run()))


async def _notification_loop():
    """Checks every minute for due daily reminders / due-word alerts and sends push notifications."""
    import asyncio
    import datetime as dt
    from .database import SessionLocal
    from .models import User, NotificationSettings, PushSubscription, UserWord
    from .notifications import send_push

    while True:
        try:
            db = SessionLocal()
            try:
                now = dt.datetime.utcnow()
                today_str = now.date().isoformat()
                current_hm = now.strftime("%H:%M")

                settings_rows = db.query(NotificationSettings).all()
                for s in settings_rows:
                    subs = db.query(PushSubscription).filter(PushSubscription.user_id == s.user_id).all()
                    if not subs:
                        continue

                    if s.daily_reminder_enabled and s.daily_reminder_time == current_hm and s.last_daily_sent_date != today_str:
                        due_count = db.query(UserWord).filter(
                            UserWord.user_id == s.user_id, UserWord.due_at <= now
                        ).count()
                        body = f"{due_count} word(s) ready to review." if due_count else "Time for your daily Mandarin practice!"
                        for sub in subs:
                            await send_push(
                                {"endpoint": sub.endpoint, "keys": {"p256dh": sub.p256dh, "auth": sub.auth}},
                                "读中文 — Daily reminder", body, "/words",
                            )
                        s.last_daily_sent_date = today_str
                        db.commit()
            finally:
                db.close()
        except Exception as e:
            print(f"[notification_loop] error: {e}")
        await asyncio.sleep(60)
