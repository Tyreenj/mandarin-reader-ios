"""Decides who may use the graphics card for speech.

One job at a time, in this order:
  1. conversation replies
  2. read-aloud and previews (someone is waiting)
  3. background narration - only when nobody is waiting and no conversation is open.
A running narration job is told to stop as soon as anything more important arrives.
"""
import threading
import time
from contextlib import contextmanager

CONVERSATION = 0
READING = 1


class Cancelled(Exception):
    """The request was abandoned while it waited its turn."""


class Gate:
    def __init__(self, session_ttl: float = 45.0, clock=time.monotonic):
        self.ttl = session_ttl
        self._clock = clock
        self._cond = threading.Condition()
        self._busy = False
        self._waiting = [0, 0]
        self._sessions = {}             # conversation id -> when it expires
        self._background = None         # cancel event of the narration job that is running
        self._last_used = clock()

    # ---------- conversations ----------
    def _talking_locked(self) -> bool:
        now = self._clock()
        for session, expires in list(self._sessions.items()):
            if expires <= now:
                del self._sessions[session]
        return bool(self._sessions)

    def talking(self) -> bool:
        with self._cond:
            return self._talking_locked()

    def touch_session(self, session: str) -> None:
        """A conversation has started or is still open. It lapses if not touched again."""
        with self._cond:
            self._sessions[session] = self._clock() + self.ttl
            self._last_used = self._clock()
            if self._background:
                self._background.set()
            self._cond.notify_all()

    def end_session(self, session: str) -> None:
        with self._cond:
            self._sessions.pop(session, None)
            self._cond.notify_all()

    def interrupt_background(self) -> None:
        with self._cond:
            if self._background:
                self._background.set()

    # ---------- turns ----------
    @contextmanager
    def live(self, priority: int, cancel: threading.Event = None):
        """Wait for a turn for a request somebody is waiting on."""
        cancel = cancel or threading.Event()
        with self._cond:
            self._waiting[priority] += 1
            if self._background:
                self._background.set()
            try:
                while self._busy or any(self._waiting[:priority]):
                    if cancel.is_set():
                        raise Cancelled()
                    self._cond.wait(0.05)
                if cancel.is_set():
                    raise Cancelled()
                self._busy = True
            finally:
                self._waiting[priority] -= 1
                self._cond.notify_all()
        try:
            yield cancel
        finally:
            self._release()

    @contextmanager
    def background(self):
        """Yields a cancel event if narration may run now, otherwise None (without waiting)."""
        with self._cond:
            if self._busy or any(self._waiting) or self._talking_locked():
                cancel = None
            else:
                cancel = threading.Event()
                self._busy = True
                self._background = cancel
        if cancel is None:
            yield None
            return
        try:
            yield cancel
        finally:
            self._release(background=True)

    def _release(self, background: bool = False) -> None:
        with self._cond:
            self._busy = False
            if background:
                self._background = None
            else:
                self._last_used = self._clock()
            self._cond.notify_all()

    def touch(self) -> None:
        """Note that the models were just used (so they aren't unloaded yet)."""
        with self._cond:
            self._last_used = self._clock()

    def idle_seconds(self) -> float:
        with self._cond:
            if self._busy or any(self._waiting) or self._talking_locked():
                return 0.0
            return self._clock() - self._last_used
