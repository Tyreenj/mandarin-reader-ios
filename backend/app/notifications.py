import json
import asyncio
from pywebpush import webpush, WebPushException
from .vapid_keys import get_vapid


def _send_sync(subscription_info: dict, title: str, body: str, url: str = "/dashboard"):
    vapid, private_key_path = get_vapid()
    payload = json.dumps({"title": title, "body": body, "url": url})
    try:
        webpush(
            subscription_info=subscription_info,
            data=payload,
            vapid_private_key=private_key_path,
            vapid_claims={"sub": "mailto:admin@example.com"},
        )
        return True
    except WebPushException as e:
        print(f"[push] send failed: {e}")
        return False


async def send_push(subscription_info: dict, title: str, body: str, url: str = "/dashboard"):
    """webpush() is blocking (uses requests), so run it off the event loop."""
    return await asyncio.to_thread(_send_sync, subscription_info, title, body, url)
