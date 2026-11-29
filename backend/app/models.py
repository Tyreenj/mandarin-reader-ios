import datetime as dt
from sqlalchemy import (
    Column, Integer, String, Text, DateTime, ForeignKey, Float, Boolean, JSON, UniqueConstraint
)
from sqlalchemy.orm import relationship
from .database import Base


def now():
    return dt.datetime.utcnow()


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True)
    username = Column(String(64), unique=True, nullable=False, index=True)
    password_hash = Column(String(256), nullable=False)
    created_at = Column(DateTime, default=now)

    story_progress = relationship("UserStoryProgress", back_populates="user")
    words = relationship("UserWord", back_populates="user")
    grammar_progress = relationship("UserGrammarProgress", back_populates="user")


class Story(Base):
    __tablename__ = "stories"

    id = Column(Integer, primary_key=True)
    title_zh = Column(String(256), nullable=False)
    title_en = Column(String(256), nullable=True)
    level = Column(String(16), default="HSK1")  # HSK1..HSK6
    tags = Column(String(256), default="")
    body_zh = Column(Text, nullable=False)
    source = Column(String(64), default="original")  # original | user-import | epub
    created_at = Column(DateTime, default=now)
    # NULL = built-in story visible to everyone; otherwise private to this user.
    owner_id = Column(Integer, nullable=True, index=True)
    # Set for chapters of an imported book.
    book_id = Column(Integer, nullable=True, index=True)
    chapter_index = Column(Integer, nullable=True)

    progress = relationship("UserStoryProgress", back_populates="story")


class Book(Base):
    """An imported EPUB. Its chapters are Story rows, so the reader, quiz and analysis work on them."""
    __tablename__ = "books"

    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    title = Column(String(256), nullable=False)
    author = Column(String(256), default="")
    level = Column(String(16), default="HSK4")
    tags = Column(String(256), default="")
    created_at = Column(DateTime, default=now)


class UserStoryProgress(Base):
    __tablename__ = "user_story_progress"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    story_id = Column(Integer, ForeignKey("stories.id"), nullable=False)
    status = Column(String(16), default="unread")  # unread | reading | finished
    best_score = Column(Float, nullable=True)
    last_read_at = Column(DateTime, default=now)
    analysis_json = Column(JSON, nullable=True)  # cached AI story analysis
    quiz_json = Column(JSON, nullable=True)  # the latest AI comprehension quiz
    scroll_position = Column(Float, default=0.0)  # 0..1 fraction through the story

    user = relationship("User", back_populates="story_progress")
    story = relationship("Story", back_populates="progress")


class UserWord(Base):
    __tablename__ = "user_words"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    hanzi = Column(String(32), nullable=False, index=True)
    pinyin = Column(String(128), default="")
    definition = Column(String(512), default="")
    sentence = Column(Text, default="")  # sentence-mined context the word was found in
    status = Column(String(16), default="learning")  # learning | known
    ease = Column(Float, default=2.5)
    interval_days = Column(Float, default=0)
    repetitions = Column(Integer, default=0)
    due_at = Column(DateTime, default=now)
    last_reviewed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=now)

    user = relationship("User", back_populates="words")


class Deck(Base):
    __tablename__ = "decks"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    name = Column(String(128), nullable=False)
    created_at = Column(DateTime, default=now)


class DeckWord(Base):
    __tablename__ = "deck_words"

    id = Column(Integer, primary_key=True)
    deck_id = Column(Integer, ForeignKey("decks.id"), nullable=False)
    word_id = Column(Integer, ForeignKey("user_words.id"), nullable=False)


class PushSubscription(Base):
    __tablename__ = "push_subscriptions"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    endpoint = Column(Text, nullable=False, unique=True)
    p256dh = Column(String(256), nullable=False)
    auth = Column(String(128), nullable=False)
    created_at = Column(DateTime, default=now)


class NotificationSettings(Base):
    __tablename__ = "notification_settings"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    daily_reminder_enabled = Column(Boolean, default=False)
    daily_reminder_time = Column(String(5), default="09:00")  # "HH:MM", 24h, server-local time
    due_words_alert_enabled = Column(Boolean, default=False)
    last_daily_sent_date = Column(String(10), default="")  # "YYYY-MM-DD" guard against duplicate sends


class UserSettings(Base):
    __tablename__ = "user_settings"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    theme_json = Column(JSON, default=dict)


class NarrationStory(Base):
    """A story from the app's library that the voice computer should narrate. The app keeps its own
    library, so it sends the sentences here; narration_sync.py passes them on."""
    __tablename__ = "narration_stories"
    __table_args__ = (UniqueConstraint("user_id", "key"),)

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    key = Column(String(64), nullable=False, index=True)     # made from the sentences
    title = Column(String(300), default="")
    sentences = Column(JSON, nullable=False)
    created_at = Column(DateTime, default=now)


class GrammarPoint(Base):
    __tablename__ = "grammar_points"

    id = Column(Integer, primary_key=True)
    title_zh = Column(String(128), nullable=False)
    title_en = Column(String(128), nullable=False)
    level = Column(String(16), default="HSK1")
    explanation = Column(Text, nullable=False)
    example_sentences = Column(JSON, default=list)


class UserGrammarProgress(Base):
    __tablename__ = "user_grammar_progress"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    grammar_id = Column(Integer, ForeignKey("grammar_points.id"), nullable=False)
    attempts = Column(Integer, default=0)
    best_score = Column(Float, nullable=True)
    last_practiced_at = Column(DateTime, default=now)

    user = relationship("User", back_populates="grammar_progress")
