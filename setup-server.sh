#!/usr/bin/env bash
# Sets up (or updates) the Mandarin Reader server on this Linux computer and points it at the
# voice computer. Safe to run again at any time.
#
#   ./setup-server.sh http://192.168.1.20:8880 <voice-key>     (shown by setup-voice.bat)
#   ./setup-server.sh                                          update and restart, settings kept
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n== %s\n' "$1"; }
fail() { printf '\n%s\n' "$1" >&2; exit 1; }

command -v docker >/dev/null || fail "Docker isn't installed: https://docs.docker.com/engine/install/ubuntu/"
DOCKER="docker"
if ! docker info >/dev/null 2>&1; then
  echo "Docker needs administrator rights here; you may be asked for your password."
  sudo docker info >/dev/null || fail "Docker isn't running. Try: sudo systemctl start docker"
  DOCKER="sudo docker"
fi
$DOCKER compose version >/dev/null 2>&1 || fail "Docker Compose is missing: sudo apt install docker-compose-plugin"

get() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r' || true; }
put() {
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env
  else
    [ -z "$(tail -c 1 .env)" ] || echo >> .env
    echo "$1=$2" >> .env
  fi
}

say "Settings (.env)"
[ -f .env ] || cp .env.example .env
sed -i 's/\r$//' .env
secret="$(get JWT_SECRET)"
case "$secret" in
  ""|change-this-to-a-long-random-string|please-change-this-secret)
    put JWT_SECRET "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    echo "Made a new sign-in secret. If the app was connected before, sign in again in its Settings." ;;
esac

url="${1:-}"
key="${2:-}"
if [ -n "$url" ]; then
  case "$url" in http://*|https://*) ;; *) url="http://$url" ;; esac
  url="${url%/}"
  printf '%s' "$url" | grep -qE '^https?://[^/]+:[0-9]+$' || url="$url:8880"
  printf '%s' "$url" | grep -qE '^https?://[A-Za-z0-9._-]+:[0-9]+$' || fail "That doesn't look like an address: $url"
  if [ -z "$key" ]; then read -rp "Voice key (shown by setup-voice.bat): " key; fi
  printf '%s' "$key" | grep -qE '^[A-Za-z0-9_-]+$' || fail "The voice key should be letters and numbers only."
  put TTS_URL "$url"
  put VOICE_KEY "$key"
  # The voice now runs on the other computer: don't also run the old one here.
  profiles="$(get COMPOSE_PROFILES)"
  if [ -n "$profiles" ]; then
    kept="$(printf '%s' "$profiles" | tr ',' '\n' | grep -vx 'tts' | paste -sd, - || true)"
    put COMPOSE_PROFILES "$kept"
  fi
  if $DOCKER inspect mandarin-reader-tts >/dev/null 2>&1; then
    echo "Removing the old voice server here, which frees its graphics memory for the AI."
    $DOCKER rm -f mandarin-reader-tts >/dev/null
  fi
fi

say "Building and starting"
$DOCKER compose up -d --build

say "Checking"
for _ in $(seq 1 60); do
  $DOCKER exec mandarin-reader curl -fsS http://localhost:8000/api/health >/dev/null 2>&1 && break
  sleep 2
done
$DOCKER exec mandarin-reader curl -fsS http://localhost:8000/api/health >/dev/null 2>&1 \
  || fail "The server didn't start. See why with: docker logs mandarin-reader"
echo "Server: running."

# Asked from inside the container, which is what matters.
$DOCKER exec -i mandarin-reader python - <<'PY' || true
import asyncio

from app import ollama_client, voice_client


async def main():
    cfg = ollama_client.get_config()
    try:
        models = await ollama_client.list_models(cfg["host"])
        found = "ready" if cfg["model"] in models else f"reached, but the model '{cfg['model']}' isn't downloaded"
        print(f"AI (Ollama at {cfg['host']}): {found}.")
    except Exception as error:
        print(f"AI (Ollama at {cfg['host']}): CAN'T REACH IT ({error!r}).")
    status = await voice_client.status(max_age=0)
    where = voice_client.TTS_URL or "not set"
    if status["available"]:
        features = status.get("features", [])
        what = "conversation, read-aloud and narration" if "conversation" in features else "read-aloud only"
        print(f"Voice ({where}): ready - {what}.")
    else:
        print(f"Voice ({where}): NOT READY. {status['reason']}")


asyncio.run(main())
PY

address="$(hostname -I 2>/dev/null | awk '{print $1}')"
say "Done. In the app: Settings > AI & voice server > http://${address:-<this-computer>}:8000"
