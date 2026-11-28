"""
Generates (once) and persists a VAPID key pair used to authenticate this
server to push services (including Apple's, transparently, for iOS web push).
Keys are stored on the mounted db volume so they survive container restarts.
"""
import os
import base64
from py_vapid import Vapid02
from cryptography.hazmat.primitives import serialization

_DB_PATH = os.environ.get("DB_PATH", "/app/db/app.db")
KEYS_DIR = os.path.dirname(_DB_PATH) or "/app/db"
PRIVATE_KEY_PATH = os.path.join(KEYS_DIR, "vapid_private.pem")

_public_key_b64 = None
_vapid = None


def _ensure_keys():
    global _vapid, _public_key_b64
    if _vapid is not None:
        return
    os.makedirs(KEYS_DIR, exist_ok=True)
    vapid = Vapid02()
    if os.path.exists(PRIVATE_KEY_PATH):
        vapid.from_file(PRIVATE_KEY_PATH)
    else:
        vapid.generate_keys()
        vapid.save_key(PRIVATE_KEY_PATH)
    _vapid = vapid
    raw = vapid.public_key.public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    _public_key_b64 = base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def get_vapid():
    _ensure_keys()
    return _vapid, PRIVATE_KEY_PATH


def get_public_key_b64():
    _ensure_keys()
    return _public_key_b64
