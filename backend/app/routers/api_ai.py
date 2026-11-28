"""AI for the iPad app, which keeps its own data: each request carries the text it is about, and
the answer is saved on the iPad, not here."""
from typing import List, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from .. import ollama_client, story_ai
from ..auth import get_current_user
from ..models import User

router = APIRouter(prefix="/api/ai", tags=["ai"])


class TextIn(BaseModel):
    title: str = Field(default="", max_length=400)
    body: str = Field(min_length=1, max_length=100_000)


class QuizIn(TextIn):
    saved: Optional[dict] = None        # the previous quiz, so a new one asks other questions


class GradeIn(BaseModel):
    model_config = ConfigDict(protected_namespaces=())      # allows the name "model_answer"

    question: str = Field(max_length=2000)
    model_answer: str = Field(default="", max_length=2000)
    answer: str = Field(max_length=2000)


class GrammarIn(BaseModel):
    title: str = Field(max_length=200)
    explanation: str = Field(default="", max_length=3000)
    examples: List[str] = Field(default=[], max_length=20)


class GrammarGradeIn(BaseModel):
    exercise: dict
    answer: str = Field(max_length=2000)


class ChatStartIn(BaseModel):
    level: str = Field(default="HSK2", max_length=8)
    titles: List[str] = Field(default=[], max_length=5)


@router.post("/analyze")
async def analyze(payload: TextIn, request: Request, user: User = Depends(get_current_user)):
    return story_ai.clean_analysis(await story_ai.while_connected(
        request, ollama_client.analyze_story(payload.title, payload.body)))


@router.post("/quiz")
async def quiz(payload: QuizIn, request: Request, user: User = Depends(get_current_user)):
    saved = payload.saved or {}
    questions = [q for q in saved.get("questions") or [] if isinstance(q, dict) and isinstance(q.get("question"), str)]
    if questions:
        earlier = [q for q in saved.get("earlier") or [] if isinstance(q, str)]
        return await story_ai.while_connected(request, story_ai.new_quiz(
            payload.title, payload.body, {"questions": questions, "earlier": earlier}))
    return story_ai.clean_quiz(await story_ai.while_connected(
        request, ollama_client.generate_comprehension_quiz(payload.title, payload.body)))


@router.post("/grade")
async def grade(payload: GradeIn, request: Request, user: User = Depends(get_current_user)):
    return await story_ai.while_connected(request, ollama_client.grade_short_answer(
        payload.question, payload.model_answer, payload.answer))


@router.post("/grammar")
async def grammar(payload: GrammarIn, request: Request, user: User = Depends(get_current_user)):
    return await story_ai.while_connected(request, ollama_client.generate_grammar_exercises(
        payload.title, payload.explanation, payload.examples))


@router.post("/grammar/grade")
async def grammar_grade(payload: GrammarGradeIn, request: Request, user: User = Depends(get_current_user)):
    return await story_ai.while_connected(request, ollama_client.grade_grammar_answer(payload.exercise, payload.answer))


@router.post("/chat/start")
async def chat_start(payload: ChatStartIn, request: Request, user: User = Depends(get_current_user)):
    return await story_ai.while_connected(request, ollama_client.start_conversation(payload.level, payload.titles))
