"""Simplified SM-2 spaced-repetition scheduling for vocabulary review."""
import datetime as dt


def schedule_next(ease: float, interval_days: float, repetitions: int, grade: int, now: dt.datetime = None):
    """
    grade: 0-5 self-rating (0 = totally forgot, 5 = perfect recall)
    Returns (new_ease, new_interval_days, new_repetitions, due_at, status)
    """
    if grade < 3:
        repetitions = 0
        interval_days = 1
    else:
        if repetitions == 0:
            interval_days = 1
        elif repetitions == 1:
            interval_days = 6
        else:
            interval_days = round(interval_days * ease, 1)
        repetitions += 1

    ease = ease + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02))
    ease = max(1.3, ease)

    due_at = (now or dt.datetime.utcnow()) + dt.timedelta(days=interval_days)
    status = "known" if (repetitions >= 3 and interval_days >= 21) else "learning"
    return ease, interval_days, repetitions, due_at, status
