from pydantic import BaseModel, Field
from typing import Optional, List, Any


class RegisterIn(BaseModel):
    username: str
    password: str


class LoginIn(BaseModel):
    username: str
    password: str


class WordReviewIn(BaseModel):
    hanzi: str
    pinyin: str = ""
    definition: str = ""
    sentence: str = ""
    grade: int  # 0..5, SM-2 style self-rating
    reviewed_at: Optional[str] = None  # ISO time of the review (sent by the app for offline sync)


class ScrollPositionIn(BaseModel):
    fraction: float  # 0..1
    at: Optional[str] = None


class DeckCreateIn(BaseModel):
    name: str


class DeckWordIn(BaseModel):
    word_id: Optional[int] = None
    hanzi: Optional[str] = None  # used by offline sync for words created while offline


class ChatMessageIn(BaseModel):
    history: List[dict] = []  # [{role: "user"|"assistant", content_zh: "...", content_en: "..."}]
    message: str
    level: str = "HSK2"


class ChatStartIn(BaseModel):
    level: str = "HSK2"


class StoryProgressIn(BaseModel):
    status: str
    at: Optional[str] = None


class QuizAnswerIn(BaseModel):
    question_index: int
    answer: str


class QuizSubmitIn(BaseModel):
    quiz: dict
    answers: List[QuizAnswerIn]


class GrammarScoreIn(BaseModel):
    """The result of a round of built-in exercises, which the app marks itself."""
    correct: int = Field(ge=0, le=500)
    total: int = Field(ge=1, le=500)


class GrammarAnswerIn(BaseModel):
    exercise_index: int
    answer: str


class GrammarSubmitIn(BaseModel):
    exercises: List[dict]
    answers: List[GrammarAnswerIn]


class StoryImportIn(BaseModel):
    title_zh: str
    title_en: Optional[str] = ""
    level: str = "HSK2"
    tags: str = ""
    body_zh: str


class StoryExtractIn(BaseModel):
    raw_text: str


class ExtractedStoryIn(BaseModel):
    title_zh: str
    title_en: str = ""
    body_zh: str


class StoryBulkImportIn(BaseModel):
    level: str = "HSK2"
    tags: str = ""
    stories: List[ExtractedStoryIn]
