# Voice computer: CosyVoice3

Runs on the computer with the faster NVIDIA card (e.g. Windows 11, RTX 4070 Ti). It does the
**listening and speaking**; your Mandarin Reader server still runs the **AI** (Ollama).

```
 iPad ──▶ Mandarin Reader server (Ubuntu: app server + Ollama writes the words)
                      │
                      ▼
          this computer: Whisper hears you · CosyVoice3 speaks · narration is made and stored
```

## Set up

On **this (voice) computer**:

1. Install the current NVIDIA driver and [Docker Desktop](https://www.docker.com/products/docker-desktop/)
   (keep **Use WSL 2** ticked).
2. Copy the project here, then double-click `voice-server\setup-voice.bat`
   (or `setup-voice.bat -KeepAwake` to stop Windows sleeping while plugged in).
   Accept the firewall prompt. The first run builds the server and downloads about 7 GB of models.
3. It ends by printing a command for your server and opening the **Voice Studio**.

On the **Ubuntu server**, in the project folder (updated to this version), run the printed command:

```bash
./setup-server.sh http://<voice-computer-ip>:8880 <key>
```

(If it says "Permission denied": `bash setup-server.sh …`.) It removes the old voice server there, if
any, so the AI gets the whole graphics card, restarts the server and reports whether the AI and the
voice can be reached.

Finally build and install the new iPad app (see `ios-app/README.md`).

In Docker Desktop turn on **Settings → General → Start Docker Desktop when you sign in**, and give
this computer a fixed IP address in your router.

## Changing how the voice sounds

Open the **Voice Studio**: `http://localhost:8880/` on this computer (or
`http://<voice-computer-ip>:8880/` from another one; it asks for the key).

| You want | Do this |
|---|---|
| A different person | Upload or record 5–15 seconds of them, press **Write it down for me**, check the text, **Save as a new voice** |
| A different manner | Pick a **Style** (slow, happy, Sichuan dialect…) or write your own instruction |
| Faster / slower | Move **Speed** |
| Hear it first | **Preview** (nothing is saved) |
| Make it the one in use | **Use this voice** |

Only copy voices you have permission to use. A clear recording without music or echo matters more
than anything else. Recording in the page works only on `localhost`.

Voices are plain files in `data\voices\<name>\` (`voice.json` and `reference.wav`), so you can edit
them by hand too; changes are picked up at once.

**A change to a voice's sound makes new narration.** Each version has its own audio, so switching back
and forth between voices keeps what was already made. *Delete audio of old voice versions* frees space
from versions you've edited or deleted.

## Narration

The app sends each story to your server when you add it; the server passes it here, and it is
narrated sentence by sentence, whether or not the app is open. Whatever you're currently listening to
goes first. Audio is stored in `data\audio\` (roughly 15–30 MB per hour of speech).

If this computer is off, stories wait on your server and are sent when it's back. Playing narration
needs this computer on (sentences you've already played are also kept on the server and the iPad).

**Priority:** conversation → read-aloud you're waiting for → narration. While a conversation is open,
narration waits; a sentence being narrated is abandoned within a moment and redone later. Pause
narration (for gaming, say) in the Voice Studio or in the app's Settings.

After 10 idle minutes the models leave the graphics card (`VOICE_IDLE_UNLOAD` in `.env`); the first
sentence after that takes longer.

## Settings (`.env`, then run `setup-voice.bat` again)

| Setting | Default | |
|---|---|---|
| `VOICE_KEY` | made by setup | shared secret with your server |
| `VOICE_PORT` | 8880 | |
| `VOICE_FP16` | 0 | 1 = half precision, less graphics memory (set back to 0 if it sounds wrong) |
| `VOICE_IDLE_UNLOAD` | 600 | seconds; 0 keeps the models loaded |

## If something is wrong

- `docker logs -f mandarin-reader-voice` shows what the server is doing.
- From the Ubuntu server, `curl http://<voice-computer-ip>:8880/health` should answer. If not: is this
  computer awake, is the network **Private** in Windows, did you accept the firewall prompt?
- The server is plain HTTP with a shared key: keep it on your home network or a VPN.
- To try the plumbing without a graphics card: set `VOICE_ENGINE=fake` in `.env` (it beeps instead of
  speaking).
- Updating: copy the new project files over (keep `voice-server\data` and `.env`) and run
  `setup-voice.bat` again.

Models: [Fun-CosyVoice3-0.5B](https://github.com/FunAudioLLM/CosyVoice) (Apache-2.0) and
[Whisper large-v3-turbo](https://huggingface.co/openai/whisper-large-v3-turbo) (MIT).
