"""Stroke-order data for handwriting practice.

Per-character stroke data comes from the `hanzi-writer-data` package (Make Me a Hanzi /
Arphic Public License). The server downloads each character once from the jsDelivr CDN and
caches it on disk (inside the persisted db volume), so later requests - and the iPad - never
need to reach the internet themselves.
"""
import os
import asyncio
import httpx
from typing import List
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ..auth import get_current_user
from ..database import DB_PATH
from ..models import User

router = APIRouter(prefix="/api/hanzi", tags=["hanzi"])

CACHE_DIR = os.path.join(os.path.dirname(DB_PATH), "hanzi_cache")
CDN_URL = "https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0.1/{char}.json"
os.makedirs(CACHE_DIR, exist_ok=True)


def _is_cjk(ch: str) -> bool:
    return len(ch) == 1 and ("㐀" <= ch <= "䶿" or "一" <= ch <= "鿿")


def _path(ch: str) -> str:
    # Filename derived from the code point only - never from user text.
    return os.path.join(CACHE_DIR, f"{ord(ch):x}.json")


async def _ensure_cached(client: httpx.AsyncClient, ch: str) -> bool:
    """True if stroke data for `ch` is now on disk."""
    p = _path(ch)
    if os.path.exists(p):
        return True
    from urllib.parse import quote
    r = await client.get(CDN_URL.format(char=quote(ch)))
    if r.status_code != 200:
        return False
    tmp = p + ".tmp"
    with open(tmp, "wb") as f:
        f.write(r.content)
    os.replace(tmp, p)
    return True


class PrefetchIn(BaseModel):
    chars: List[str]


@router.post("/prefetch")
async def prefetch(payload: PrefetchIn, user: User = Depends(get_current_user)):
    """Warm the cache for every distinct CJK character in the given strings."""
    chars = sorted({c for s in payload.chars for c in s if _is_cjk(c)})[:300]
    ok, missing = [], []
    sem = asyncio.Semaphore(8)
    async with httpx.AsyncClient(timeout=15.0) as client:
        async def one(c):
            async with sem:
                try:
                    (ok if await _ensure_cached(client, c) else missing).append(c)
                except httpx.HTTPError:
                    missing.append(c)
        await asyncio.gather(*(one(c) for c in chars))
    return {"ok": ok, "missing": missing}


@router.get("/{char}")
async def get_char(char: str, user: User = Depends(get_current_user)):
    if not _is_cjk(char):
        raise HTTPException(400, "Provide a single Chinese character")
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            found = await _ensure_cached(client, char)
    except httpx.HTTPError:
        raise HTTPException(502, "Could not download stroke data. The server needs internet access once per new character.")
    if not found:
        raise HTTPException(404, "No stroke data for this character")
    return FileResponse(_path(char), media_type="application/json",
                        # Vary: Origin stops a browser reusing a copy fetched without CORS headers
                        # (preview in the browser) for a cross-origin request (the app).
                        headers={"Cache-Control": "private, max-age=31536000", "Vary": "Origin"})
