import os
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

DB_PATH = os.environ.get("DB_PATH", "/app/db/app.db")
DATABASE_URL = f"sqlite:///{DB_PATH}"

engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def ensure_columns():
    """Lightweight migration: add any new columns to already-existing tables.
    (Base.metadata.create_all only creates missing tables, not missing columns.)"""
    from sqlalchemy import text
    additions = {
        "user_story_progress": [("scroll_position", "FLOAT DEFAULT 0"), ("quiz_json", "JSON")],
        "user_words": [("sentence", "TEXT DEFAULT ''")],
        "stories": [("owner_id", "INTEGER"), ("book_id", "INTEGER"), ("chapter_index", "INTEGER")],
    }
    with engine.connect() as conn:
        for table, cols in additions.items():
            existing = {row[1] for row in conn.execute(text(f"PRAGMA table_info({table})"))}
            for col_name, col_def in cols:
                if col_name not in existing:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_def}"))
        _make_old_imports_private(conn)
        conn.commit()


def _make_old_imports_private(conn):
    """Stories imported before ownership existed get an owner: the only account that has
    opened them, otherwise the first account created (normally the server's owner)."""
    from sqlalchemy import text
    orphans = [r[0] for r in conn.execute(text(
        "SELECT id FROM stories WHERE source = 'user-import' AND owner_id IS NULL"))]
    if not orphans:
        return
    first_user = conn.execute(text("SELECT id FROM users ORDER BY id LIMIT 1")).scalar()
    if first_user is None:
        return
    for story_id in orphans:
        readers = [r[0] for r in conn.execute(text(
            "SELECT DISTINCT user_id FROM user_story_progress WHERE story_id = :s"), {"s": story_id})]
        owner = readers[0] if len(readers) == 1 else first_user
        conn.execute(text("UPDATE stories SET owner_id = :o WHERE id = :s"), {"o": owner, "s": story_id})
        print(f"[migration] story {story_id} is now private to user {owner}")
