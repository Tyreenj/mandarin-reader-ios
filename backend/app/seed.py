import json
import os
from .database import SessionLocal
from .models import Story, GrammarPoint
from . import grammar_bank

DATA_DIR = os.path.join(os.path.dirname(__file__), "data")


def seed_if_empty():
    db = SessionLocal()
    try:
        if db.query(Story).count() == 0:
            with open(os.path.join(DATA_DIR, "stories.json"), encoding="utf-8") as f:
                stories = json.load(f)
            for s in stories:
                db.add(Story(
                    title_zh=s["title_zh"], title_en=s.get("title_en", ""),
                    level=s.get("level", "HSK1"), tags=s.get("tags", ""),
                    body_zh=s["body_zh"], source="original",
                ))

        # Additive: add any grammar points not already present by title_zh,
        # rather than skipping entirely if the table isn't empty. This lets
        # new points get added to existing installs without duplicating or
        # touching progress on points that already exist.
        with open(os.path.join(DATA_DIR, "grammar_points.json"), encoding="utf-8") as f:
            points = json.load(f)
        existing_titles = {g.title_zh for g in db.query(GrammarPoint).all()}
        for g in points:
            if g["title_zh"] in existing_titles:
                continue
            db.add(GrammarPoint(
                title_zh=g["title_zh"], title_en=g["title_en"], level=g.get("level", "HSK1"),
                explanation=g["explanation"], example_sentences=g.get("example_sentences", []),
            ))
            existing_titles.add(g["title_zh"])

        # Points that come with the built-in exercise bank (data/grammar/).
        for g in grammar_bank.new_points():
            if g["title_zh"] in existing_titles:
                continue
            db.add(GrammarPoint(
                title_zh=g["title_zh"], title_en=g["title_en"], level=g["level"],
                explanation=g["explanation"], example_sentences=g["example_sentences"],
            ))
            existing_titles.add(g["title_zh"])

        db.commit()
    finally:
        db.close()
