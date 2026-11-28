import time
from fastapi import APIRouter, Request, Depends
from fastapi.responses import RedirectResponse
from fastapi.templating import Jinja2Templates
from sqlalchemy.orm import Session

from ..database import get_db
from ..auth import get_current_user_optional

router = APIRouter()
templates = Jinja2Templates(directory="app/templates")
templates.env.globals["static_version"] = str(int(time.time()))


@router.get("/")
def home(request: Request, user=Depends(get_current_user_optional)):
    if user:
        return RedirectResponse("/dashboard")
    return RedirectResponse("/login")


@router.get("/login")
def login_page(request: Request, user=Depends(get_current_user_optional)):
    if user:
        return RedirectResponse("/dashboard")
    return templates.TemplateResponse("login.html", {"request": request})


@router.get("/register")
def register_page(request: Request, user=Depends(get_current_user_optional)):
    if user:
        return RedirectResponse("/dashboard")
    return templates.TemplateResponse("register.html", {"request": request})


@router.get("/dashboard")
def dashboard_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("dashboard.html", {"request": request, "user": user})


@router.get("/catalogue")
def catalogue_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("catalogue.html", {"request": request, "user": user})


@router.get("/read/{story_id}")
def reader_page(request: Request, story_id: int, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("reader.html", {"request": request, "user": user, "story_id": story_id})


@router.get("/grammar")
def grammar_list_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("grammar_list.html", {"request": request, "user": user})


@router.get("/grammar/{grammar_id}")
def grammar_page(request: Request, grammar_id: int, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("grammar.html", {"request": request, "user": user, "grammar_id": grammar_id})


@router.get("/words")
def words_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("words.html", {"request": request, "user": user})


@router.get("/settings")
def settings_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("settings.html", {"request": request, "user": user})


@router.get("/stats")
def stats_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("stats.html", {"request": request, "user": user})


@router.get("/chat")
def chat_page(request: Request, user=Depends(get_current_user_optional)):
    if not user:
        return RedirectResponse("/login")
    return templates.TemplateResponse("chat.html", {"request": request, "user": user})
