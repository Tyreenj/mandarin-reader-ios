# Mandarin Reader

A self-hosted graded-reader platform for learning Mandarin: hover-to-see
pinyin/definitions, per-user vocabulary tracking with spaced repetition,
and AI-powered story analysis, comprehension quizzes, and grammar
exercises via your own Ollama instance.

## What's in the box

- **Your own books**: import DRM-free EPUB files. They're split into chapters that follow the
  book's table of contents, and are private to your account.
- **Paged reader**: pages fit the screen; tap the right or left side (or swipe) to turn them.
  Adjustable text size, spacing and font, pinyin over unknown words, new-word underlining,
  and "explain this sentence" with your AI.
- **Read aloud**: sentence-by-sentence highlighting, speed control, speaker buttons on words
  and flashcards.
- **How hard is this chapter?**: the share of words you already know, and the common new ones to
  study first.
- **Listening & speaking drills**: tones, listening, dictation (typed or handwritten), speaking.
- **Tone check**: in the Speaking drill, **Check my tones** shows the pitch of each syllable you
  said against the tone you were aiming for. It runs on the device, for words of up to 4 characters.
- **Handwriting in reviews**: some review cards ask you to write the word.
- **Everything on the iPad**: the app keeps your books, words and progress itself and works with
  Wi-Fi off; your own computers are only needed for the AI, conversation, the natural voice and
  narration. Back up and restore in the app's Settings.
- **Talk**: a spoken, interruptible conversation (needs the second computer below).
- **Import & export** vocabulary: word lists (e.g. HSK), Anki text files, CSV backup.
- **Dark mode** (automatic or manual).

> The features above are in the app (`ios-app/`, also at `/preview/`), which keeps its own data.
> The older web pages served at `/` keep working, with data on the server, but don't include them.

- **Story catalogue** seeded with original graded stories (my own
  simple-Mandarin retellings of classic fables like 守株待兔 and
  愚公移山, plus original beginner dialogues) across HSK1–HSK4.
  Add more anytime by pasting text or uploading a `.txt` file — nothing
  is scraped from any third-party site. Includes search and tag filtering.
- **Hover/tap reader**: text is segmented sentence-by-sentence with `jieba`
  and looked up in CC-CEDICT (an open, CC BY-SA-licensed dictionary) for
  pinyin + definitions. Resumes exactly where you left off in each story.
- **Sentence mining**: every word you track saves the full sentence it
  appeared in, shown alongside it in flashcards and the review queue.
- **Login + per-user tracking**: known/learning words with a simplified
  SM-2 spaced-repetition queue, per-story reading/quiz progress, and
  custom decks for grouping words into study sets.
- **Flashcards & multiple-choice tests**, scoped to all words or a
  specific deck.
- **AI story analysis & comprehension quiz**: calls your Ollama server
  to summarize the story, extract key vocab/grammar, generate quiz
  questions, and grade your answers (including free-text answers).
  Both are written when you open a story (stopping if you leave), saved,
  and shown instantly next time. **New quiz** writes another one.
- **Grammar practice**: 55 grammar points (HSK1–4) with 550 built-in exercises: fill the gap,
  put the words in order, and pick the correct sentence. Marked instantly, with no AI, and offline
  in the iPad app. Add your own in `backend/app/data/grammar/` (see its README.txt), then run
  `ios-app/scripts/build_data.py` to put them in the app.
- **AI grammar exercises**: for any grammar point, your AI can also write fresh typed exercises and
  give graded feedback.
- **AI conversation practice** (`/chat`): chat in Mandarin with an AI
  partner that replies at your chosen HSK level and gently corrects
  mistakes.
- **Stats page**: reading streak, words known/learning, stories finished
  by level, and a 30-day chart of new words tracked.
- **Push notifications**: optional daily reminders and due-word alerts,
  installable as a Home Screen app on iOS with no browser chrome.
- **Customizable color theme** with presets, per account.

## iPad / iPhone app

A native app lives in [`ios-app/`](ios-app/README.md). It keeps all its data on the iPad and
connects to this Docker server only for the AI and the natural voice (set up in the app's
Settings). The web UI keeps working too. The app adds an Apple Pencil **handwriting practice mode**
with animated stroke order and stroke-by-stroke checking, with the stroke data built in.

## Voice conversation and narration (second computer, CosyVoice3)

With a second computer that has an NVIDIA card, [`voice-server/`](voice-server/README.md) adds:

- **Talk** (new screen): a spoken conversation you can interrupt just by speaking. Ollama on your
  server writes the replies; the voice computer hears you and speaks them.
- **Narration**: every story and book you add is recorded in the background and stored on the voice
  computer, even when the app is closed. Conversations take priority.
- **Voice Studio**: a web page to copy a voice from a short clip and set its style and speed.

Set up: double-click `voice-server\setup-voice.bat` on the voice computer, then run the command it
prints (`./setup-server.sh …`) on the server. Full steps: [voice-server/README.md](voice-server/README.md).
To send narration, the app sends your stories' text to your server (turn off in Settings → Narration).

## Natural voice on one computer (older option, read-aloud only)

Read-aloud can instead use a neural voice on the server itself:
[Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) (Apache-2.0), with five Chinese speakers.
Without it the app uses the iPad's built-in voice.

1. The server needs an NVIDIA driver and the
   [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
   (Docker Desktop on Windows includes GPU support through WSL 2).
2. Add `COMPOSE_PROFILES=tts` to `.env`, then run `docker compose up -d --build`.
   The first build downloads several GB (PyTorch), and the first sentence downloads the model.
3. In the app: **Settings → Read aloud** shows "Natural voice ready". Pick a voice there.

Check it with `docker logs -f mandarin-reader-tts` (it prints "ready" once the model is loaded)
and `nvidia-smi`.

- **Graphics memory (8 GB cards):** the default 0.6B model runs in half precision, falling back to
  full precision if that produces bad audio. It leaves the card after 5 idle minutes. If Ollama is
  using the card at the same time, one of them may run out of memory; the app then reads with the
  device voice. Options: a smaller Ollama model, `TTS_IDLE_UNLOAD=60`, or
  `OLLAMA_KEEP_ALIVE=1m` on Ollama.
- **Larger model:** `TTS_MODEL=Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` sounds better but needs most of
  an 8 GB card to itself.
- **Waiting:** each new sentence takes a moment to generate; the next one is prepared while the
  current one plays. Generated audio is cached on the server (`data/db/tts_cache`, 1 GB by default)
  and sentences you've played are kept on the iPad for offline listening.

## Updating an existing install

The app needs this version of the server. Back up `data/`, then run
`docker compose up -d --build`. The database is upgraded automatically on start. Stories imported
before this version become private: to the only account that had opened them, otherwise to the
first account created.

## Test before building the app

No Docker or Mac needed — just Python 3. The server also serves the app's screens at `/preview/`.

| How | What to do |
|---|---|
| On this Windows PC | Double-click `test-local.bat` (opens the browser when ready) |
| On your iPad, with Apple Pencil | Double-click `test-on-ipad.bat`, then open the printed `http://<pc-ip>:<port>/preview/` address in iPad Safari (same Wi-Fi). Allow Python on **private networks** if Windows Firewall asks. |
| Existing Docker server | `docker compose up -d --build`, then open `http://<server-ip>:8000/preview/` |

The first run installs Python packages and downloads the dictionary. Register a new account; test data
lives in `data-local/`, separate from Docker's `data/`. Press Ctrl+C in the window to stop.

### Natural voice while testing on another computer

1. On the computer with the NVIDIA card, copy this project, add `TTS_BIND=0.0.0.0` to `.env`
   (create it from `.env.example`), and start only the voice server:
   `docker compose --profile tts up -d --build tts`
2. Check from the test computer that `http://<gpu-computer-ip>:8880/health` opens in a browser.
3. On the test computer run `.\test-local.bat --tts <gpu-computer-ip>` once. The address is
   remembered, so double-clicking works afterwards (`--tts off` forgets it). The window says
   whether it connected.

The voice server has no login: only open it on a network you trust. Without it, Microsoft Edge on
Windows offers its own "Online (Natural)" Chinese voices under **Aa → Voice** (these send the text
to Microsoft).

AI features need Ollama. If it runs elsewhere: `py test_local.py --ollama http://<ollama-ip>:11434`
(add `--lan` for iPad testing), or set it in the app under Settings → AI.

After editing files in `ios-app/www`, just refresh the page. Server code changes need a restart
(Docker: `docker compose up -d --build`).

The preview is the same screens as the app, but not identical: it keeps its data in the browser
(connect to the server in its Settings for AI), a browser can't open the pages without the server,
notifications don't work, Safari's toolbar takes some screen height, a desktop mouse doesn't trigger
the touch-only sizing, and the microphone is only available in the app or on this computer via
`localhost`. Handwriting needs the server connection too, as stroke data is added when the app is built.

## Requirements

- Docker + Docker Compose on your VM
- [Ollama](https://ollama.com) running on that VM (or reachable from it),
  with a model pulled that handles Chinese reasonably well, e.g.:
  ```bash
  ollama pull qwen2.5:7b
  ```

## Setup

```bash
cp .env.example .env
# edit .env: set JWT_SECRET, and OLLAMA_HOST/OLLAMA_MODEL if not using defaults

docker compose up -d --build
```

Then visit `http://<your-vm-ip>:8000` and register an account.

On first boot the app tries to auto-download CC-CEDICT for
definitions. If your VM has no internet access, download
`cedict_1_0_ts_utf-8_mdbg.zip` from https://www.mdbg.net/chinese/dictionary?page=cc-cedict
manually, unzip it, and place `cedict_ts.u8` at `./data/dict_cache/cedict_ts.u8`
before starting the container — pinyin will still work without it
(via `pypinyin`), just not English definitions.

## Connecting to Ollama

- If Ollama runs **on the same machine** as Docker: the default
  `OLLAMA_HOST=http://host.docker.internal:11434` should work as-is
  (the compose file already adds the needed `host-gateway` mapping).
- If Ollama runs on a **different machine**: set `OLLAMA_HOST` to
  `http://<ollama-machine-ip>:11434` in `.env`.
- Any model works, but Chinese comprehension quality varies — `qwen2.5`
  and `qwen2.5-instruct` variants tend to do noticeably better on
  Chinese text than English-first models.

## Adding your own stories

Catalogue → "+ Add your own story" lets you paste in title, level,
tags, and body text. Use this for anything you have legitimate access
to and want in your personal reader — your own writing, textbook
excerpts you own, other public-domain texts, etc.

## Project layout

```
mandarin-reader/
  docker-compose.yml
  setup-server.sh          Sets up/updates the server and points it at the voice computer
  voice-server/            Voice computer: CosyVoice3, speech recognition, narration, Voice Studio
  tts-server/              Older optional natural voice (Qwen3-TTS)
  backend/
    app/
      main.py           FastAPI app + router wiring
      models.py          SQLAlchemy models
      dictionary.py       CC-CEDICT + jieba segmentation
      srs.py             Spaced-repetition scheduler
      ollama_client.py    Prompts for analysis/quiz/grammar/explanations
      conversation.py     A spoken turn: your words -> Ollama -> speech, sentence by sentence
      narration_sync.py   Passes the app's stories to the voice computer
      epub.py             EPUB -> chapters of plain text
      word_import.py      Word list / Anki / CSV import
      access.py           Who can see which story
      routers/            API + page routes
      templates/           Jinja2 HTML
      static/              CSS/JS
      data/                Seed stories, grammar points & grammar/ exercises
```

## Notes on scope

This is a working MVP, not a polished commercial product — a few
things worth knowing:

- Ollama calls run synchronously and can take anywhere from a few
  seconds to over a minute depending on your VM's hardware and the
  model size.
- Analysis and quiz are saved per user and story (`analysis_json`,
  `quiz_json`). Leaving a story cancels whatever is still being written.
  The AI's grammar exercises are made fresh each time.
- Speed depends on the model staying on the graphics card. If other
  programs ask Ollama for a different model, it reloads each time.
- There's no admin UI for managing users; deleting a user currently
  requires going into the SQLite DB directly (`./data/db/app.db`).
