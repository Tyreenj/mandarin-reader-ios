"""Run the server on this computer and open the app's screens in a browser. No Docker needed.

    py test_local.py                 this computer only
    py test_local.py --lan           also reachable from your iPad (same Wi-Fi)
    py test_local.py --ollama http://192.168.1.10:11434 --model qwen2.5:7b
    py test_local.py --tts 192.168.1.10     use the natural voice from your server (remembered)
    py test_local.py --tts off              stop using it

Press Ctrl+C to stop. Test data is kept in ./data-local, separate from your Docker data.
"""
import argparse
import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
VENV = ROOT / ".venv-local"
DATA = ROOT / "data-local"


def venv_python() -> Path:
    return VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def ensure_dependencies() -> None:
    requirements = BACKEND / "requirements.txt"
    stamp = VENV / "requirements.sha256"
    wanted = hashlib.sha256(requirements.read_bytes()).hexdigest()
    if venv_python().exists() and stamp.exists() and stamp.read_text() == wanted:
        return
    print("First run: setting up Python packages (takes a minute or two)...", flush=True)
    if not venv_python().exists():
        subprocess.check_call([sys.executable, "-m", "venv", str(VENV)])
    subprocess.check_call([str(venv_python()), "-m", "pip", "install", "-q",
                           "--disable-pip-version-check", "-r", str(requirements)])
    stamp.write_text(wanted)


def jwt_secret() -> str:
    path = DATA / "jwt_secret"
    if not path.exists():
        path.write_text(secrets.token_hex(32))
    return path.read_text().strip()


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(1)
        return s.connect_ex(("127.0.0.1", port)) == 0


def lan_ip():
    # Connecting a UDP socket sends nothing; it only picks the outgoing network interface.
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
    except OSError:
        return None


def voice_server(given) -> str:
    """The voice server's address. One given with --tts is remembered; "--tts off" forgets it."""
    saved = DATA / "tts_url"
    if given is None:
        remembered = saved.read_text().strip() if saved.exists() else ""
        return os.environ.get("TTS_URL") or remembered
    url = given.strip().rstrip("/")
    if url.lower() in ("", "off", "none"):
        if saved.exists():
            saved.unlink()
        return ""
    if "://" not in url:
        url = "http://" + url
    if urllib.parse.urlsplit(url).port is None:
        url += ":8880"
    saved.write_text(url)
    return url


def voice_key(given) -> str:
    """The secret voice-server/ asks for. One given with --voice-key is remembered."""
    saved = DATA / "voice_key"
    if given is None:
        remembered = saved.read_text().strip() if saved.exists() else ""
        return os.environ.get("VOICE_KEY") or remembered
    saved.write_text(given.strip())
    return given.strip()


def voice_report(url: str) -> str:
    if not url:
        return "Natural voice: not set up (this computer's voices are used). See README."
    try:
        with urllib.request.urlopen(url + "/health", timeout=5) as reply:
            model = json.load(reply)["model"]
        return f"Natural voice: connected to {url} ({model.split('/')[-1]})"
    except (OSError, ValueError, KeyError):
        return f"Natural voice: CAN'T REACH {url} - is the voice server running there, with its port open?"


def announce_when_ready(port: int, lan: bool, open_browser: bool, tts: str) -> None:
    url = f"http://localhost:{port}/preview/"
    for _ in range(180):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2)
            break
        except OSError:
            time.sleep(1)
    else:
        return
    print("\n" + "=" * 62)
    print(f"  Ready.  On this computer:  {url}")
    if lan:
        ip = lan_ip()
        if ip:
            print(f"          On your iPad:      http://{ip}:{port}/preview/")
            print(f"          (built app's server address: http://{ip}:{port})")
    print("  " + voice_report(tts))
    print("  Press Ctrl+C here to stop.")
    print("=" * 62 + "\n", flush=True)
    if open_browser:
        webbrowser.open(url)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--lan", action="store_true", help="allow other devices on your network (e.g. your iPad)")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--ollama", default=os.environ.get("OLLAMA_HOST", "http://localhost:11434"),
                        help="Ollama address (a value saved in the app's Settings takes priority)")
    parser.add_argument("--model", default=os.environ.get("OLLAMA_MODEL", "qwen2.5:7b"))
    parser.add_argument("--tts", help='address of the natural-voice server, e.g. 192.168.1.10 (remembered; "off" forgets it)')
    parser.add_argument("--voice-key", help="the key shown by voice-server/setup-voice.bat (remembered)")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    if port_in_use(args.port):
        print(f"Port {args.port} is already in use. Close the other server or use --port {args.port + 1}.")
        return 1

    ensure_dependencies()
    (DATA / "db").mkdir(parents=True, exist_ok=True)
    (DATA / "dict_cache").mkdir(parents=True, exist_ok=True)

    tts = voice_server(args.tts)
    env = dict(
        os.environ,
        PYTHONUTF8="1",
        PYTHONUNBUFFERED="1",
        DB_PATH=str(DATA / "db" / "app.db"),
        DICT_CACHE_DIR=str(DATA / "dict_cache"),
        JWT_SECRET=jwt_secret(),
        OLLAMA_HOST=args.ollama,
        OLLAMA_MODEL=args.model,
        TTS_URL=tts,
        VOICE_KEY=voice_key(args.voice_key),
    )
    threading.Thread(target=announce_when_ready, args=(args.port, args.lan, not args.no_browser, tts),
                     daemon=True).start()
    try:
        return subprocess.call(
            [str(venv_python()), "-m", "uvicorn", "app.main:app",
             "--host", "0.0.0.0" if args.lan else "127.0.0.1", "--port", str(args.port)],
            cwd=str(BACKEND), env=env,
        )
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
