# Mandarin Reader — iPad / iPhone app

A native app (Capacitor) that bundles the whole UI inside the app and talks to your
**Docker server** for data, the dictionary, and all AI features (via Ollama).

```
 iPad app (UI bundled in app)  ──HTTP + Bearer token──▶  Docker: FastAPI server ──▶ Ollama
                                                          (SQLite data, CC-CEDICT, jieba)
```

On first launch the app asks for the server address, then you log in / register.
The address and session are stored on the device; change the address any time in
**Settings → Server**.

## 1. Start the server (any machine with Docker)

From the folder above this one:

```bash
cp .env.example .env        # set JWT_SECRET; optionally OLLAMA_HOST / OLLAMA_MODEL
docker compose up -d --build
```

Ollama in Docker too (optional): `docker compose --profile ollama up -d --build`, set
`OLLAMA_HOST=http://ollama:11434` in `.env`, then
`docker exec -it ollama ollama pull qwen2.5:7b`.

Your server address is `http://<that-machine's-LAN-IP>:8000`. The iPad must be able to reach it
(same Wi-Fi, or Tailscale/VPN when away from home). You can also test it in Safari first.

## 2. Build the .ipa on codemagic.io

No Mac and no paid Apple account are needed. `../codemagic.yaml` has one workflow,
**iPad app (.ipa for sideloading)**, which compiles the app unsigned and packages it.

1. Put the project in a **private** GitHub/GitLab/Bitbucket repository, with `codemagic.yaml` at its
   root (the folder containing `ios-app/` and `backend/`). `.gitignore` already leaves out `.env`,
   `data-local/` (your test data) and the downloaded packages.

   ```powershell
   cd "C:\path\to\mandarin-reader"
   git init -b main
   git add .
   git commit -m "Mandarin Reader"
   git remote add origin https://github.com/YOUR-NAME/mandarin-reader.git
   git push -u origin main
   ```

   (Create the empty private repository on the website first.)
2. In Codemagic: **Add application** → pick the repository → choose the `codemagic.yaml`
   configuration → **Start new build** → *iPad app (.ipa for sideloading)*.
3. When it finishes, download `MandarinReader-<number>.ipa` from the build's **Artifacts**. If it
   fails, `xcodebuild.log` there (or the log of the red step) says why.

After changing the app: commit, push, build again and sideload the new .ipa over the old one.

## 3. Sideload it (Windows, Sideloadly)

1. Install the **web** versions of iTunes and iCloud from Apple, not the Microsoft Store versions
   (remove those first), then [Sideloadly](https://sideloadly.io).
2. Connect the iPad by USB and tap **Trust** on it.
3. Drag the .ipa into Sideloadly, enter your Apple ID and press **Start**. You sign in with your own
   Apple ID in Sideloadly; the app and Codemagic never see it. If you prefer, use a spare one.
4. On the iPad:
   - **Settings → Privacy & Security → Developer Mode** → on (it restarts).
   - **Settings → General → VPN & Device Management** → your Apple ID → **Trust**.
5. Open the app, allow **local network** access, and enter your server address. Microphone, speech
   recognition and notifications are asked for when first used.

AltStore or SideStore can install the same .ipa.

### Living with a free Apple ID

- The app stops opening after **7 days** until it is signed again. Sideloadly's auto-refresh does
  this when your PC can see the iPad (USB, or Wi-Fi sync switched on in iTunes). The app shows the
  date in **Settings → This install**, warns on the home screen in the last two days and, with
  notifications on, reminds you the day before.
- **Refresh or update over the top; don't delete the app.** Use the same Apple ID (and the same
  bundle ID, if you changed it). Deleting the app erases what it saved on the iPad: downloads,
  changes not yet synced, your voice setup and settings. Your words and books are on the server.
- Apple allows 3 sideloaded apps at a time and 10 new app IDs per week.

## Building on a Mac instead (optional)

The app runs on iPadOS / iOS 15 or later. Build it with **Xcode 26**: an app built with Xcode 27
has to use Apple's newer "scene" start-up, which Capacitor 7 doesn't, so it would not open.
(Moving to Capacitor 8.5 or later is the way to Xcode 27.)

```bash
cd ios-app
npm install
npm run ios:sync     # copies www/ into the app + re-applies Info.plist settings
npm run ios:open     # opens Xcode
```

(CocoaPods is required once: `brew install cocoapods`; `npm run ios:sync` runs `pod install`.) In
Xcode: **App** target → *Signing & Capabilities* → pick your Apple ID team, choose the iPad, press ▶.
`ios:sync` also patches `Info.plist` (plain `http://` to your server; local-network, microphone and
speech-recognition prompts) and adds Apple's privacy manifest.

## Project layout

```
ios-app/
  capacitor.config.json   app id/name, webDir = www
  www/                    the app's UI (static HTML/CSS/JS, bundled into the app)
    js/config.js          server URL + token storage, route guard, fetch() shim -> server
    js/offline.js         offline cache + sync queue
    js/reader.js          paged reader, read-aloud     (speech.js, difficulty.js)
    js/drills.js          listening/speaking drills    (handwriting.js: writing pad)
    js/tones.js           pitch tracking and tone check
    js/common.js          shared dialogs/logout + local notifications
    js/shell.js           sidebar / tab bar            (dropdown.js: menus)
    css/app.css           design system                (icons.css, reader.css, writing.css)
    server.html           "connect to server" screen
    *.html                one page per screen (generated once from the web templates)
  ios/                    Xcode project (generated by Capacitor)
  scripts/patch-ios.mjs   Info.plist patching
```

Page `fetch('/api/...')` calls are unchanged; `config.js` rewrites them to your server and adds
the token. **`www/` is the source of truth for the app UI.** The server's own web UI
(`backend/app/templates`) still works in a browser but is a separate, older copy.

## iPadOS behaviour

The design system is `www/css/app.css`: colour variables (light, dark and your custom colours),
a sidebar that becomes an icon rail in portrait and a tab bar in narrow Split View / Slide Over,
grouped settings, 44pt touch targets, safe-area padding, and no sticky hover effects on touch.
`js/dropdown.js` replaces the system dropdown lists with matching menus, `js/shell.js` draws the
navigation, and `css/icons.css` holds the line icons. The light/dark choice is applied before a
page is drawn, so it carries from screen to screen. Mouse/trackpad hover works in the reader.

Hardware-keyboard shortcuts:

| Where | Keys |
|---|---|
| Anywhere | ⌘1 Catalogue · ⌘2 Vocabulary · ⌘3 Grammar · ⌘4 Chat · ⌘5 Stats · ⌘6 Write · ⌘7 Drills · ⌘, Settings |
| Write | `→` next · `←` previous · `H` hint · `R` replay · `1` `2` `3` watch / trace / from memory |
| Catalogue | `/` focuses search |
| Reader | `→` / `Space` next page · `←` previous page · `Esc` closes the word popup |
| Review queue | `Space` show answer · `1`–`4` Forgot / Hard / Good / Easy |
| Flashcards | `Space` flip · `←` `→` navigate · `1` Still learning · `2` I know this |

Text fields are standard inputs, so Apple Pencil Scribble handwriting works in them (including Chinese
if the Chinese handwriting keyboard is enabled in iPadOS settings).

## Handwriting practice (Apple Pencil)

**Write** in the nav (⌘6) opens a stroke-order practice mode. Pick a set (all your words, a deck,
characters you struggled with, or type your own), then for each character:

- **Watch** — animated stroke order on a loop, with numbered stroke start points.
- **Trace** — the outline is shown; each stroke you draw is checked and must be the right stroke in
  the right order. A wrong stroke is rejected, and hints appear after repeated misses (💡 Hint flashes the
  next stroke on demand).
- **From memory** — no outline or numbers; same checking.

A summary shows which characters you got without mistakes; ones you missed are remembered on the iPad
and offered as "Characters I struggled with". `write.html?word=你好` deep-links into a session.

*Pencil handling:* the Pencil is detected through touch type; the first time you draw with it, "Apple
Pencil only" switches on so a resting palm or finger can't make stray strokes (toggle under the board).
The board uses `touch-action: none`, so drawing never scrolls the page.

*Stroke data:* the app asks the server for each character (`/api/hanzi/<char>`); the server downloads it
once from the `hanzi-writer-data` package via jsDelivr and caches it in `data/db/hanzi_cache/`. The
server therefore needs internet access the first time it sees a new character, but the iPad doesn't.
Covers roughly 9,000 common simplified and traditional characters; others are skipped with a notice.
Credits: [Hanzi Writer](https://hanziwriter.org) (MIT); stroke data from
[Make Me a Hanzi](https://github.com/skishore/makemeahanzi) under the Arphic Public License, which
requires keeping this attribution.

## Books, reading and study features

- **EPUB import** (Catalogue → Import EPUB): DRM-free files up to 80 MB. Chapters follow the table
  of contents; very long ones are split into parts. Copy-protected books (most store purchases)
  can't be read. Traditional-character books work, but word splitting is less accurate.
- **Pages**: tap the left or right side, swipe, or use arrow keys. Page turns are animated
  (**Aa → Page turn**: Flip, Slide or Off; Off by default if iPadOS Reduce Motion is on). Tapping a word opens its popup.
  Page numbers depend on screen and text size; your place is saved by position in the text, so it
  survives rotating the iPad. **Aa** has text size, spacing, font, pinyin, underlining,
  pages/scroll, appearance and voice.
- **Read aloud** uses the natural voice from your server if it's set up (see the main README);
  otherwise the iPad's Chinese voices (Settings → Accessibility → Spoken Content → Voices has
  better ones to download).
- **📊 How hard is this?** counts known, learning and new words. Import the words you already know
  first, or everything counts as new.
- **Review cards that ask you to write**: Vocabulary → Review → Writing cards: Off / Some / All.
  A perfect answer is graded Easy, a slip or two Hard, more than that comes back tomorrow.
- **Drills**: Tones, Listening, Dictation, Speaking. In Speaking, **Speak** uses Apple's speech
  recognition: it checks which words it heard, **not** your tones, and iPadOS may send that audio
  to Apple.
- **Check my tones** (Speaking drill, words of up to 4 characters) follows the pitch of your voice,
  on the device, and compares each syllable with the four tones. The first time, you say
  mā má mǎ mà so it learns how high and low your voice goes (**Set up my voice again** redoes it).
  It is an estimate: expect the odd wrong call, especially between tones 2 and 3. Neutral tones
  aren't judged. In a browser the microphone only works on `localhost` or HTTPS. The code is
  `www/js/tones.js`.
- **Grammar**: rounds of 10 (or all) built-in exercises per point; the ones you missed come back
  first. They come from the server, so update it to get them, and use **Download everything** to
  practise offline. Which ones you got right is remembered on the iPad; scores are on the server.
- **Import & export** (Vocabulary tab): one word per line, CSV/TSV, Anki plain-text exports, or the
  app's CSV backup (restores the review schedule and decks). Export opens the share sheet.

## Offline study

Everything you open is kept on the iPad. **Settings → Download everything** (or *Download for
offline* on a book) saves stories, vocabulary, grammar pages and stroke data. Without the server
you can read, review, look up saved words, practise writing and drill. Changes are queued and sent
when the server is reachable again; a pill in the corner shows how many are waiting. AI features,
importing, creating decks and deleting need a connection.

## Differences from the web version

- **Notifications:** web push can't run inside a native app shell, so the daily reminder is a
  *local* notification scheduled on the iPad (refreshed whenever you open the dashboard). The "due
  words" option only changes the reminder text to show the current due count; it can't fire
  mid-day on its own. True server-pushed alerts would need APNs + a paid developer account.
- **Fonts:** Google Fonts load when online and fall back to system fonts (Songti SC) offline.
- **Offline:** see above. The old web pages have no offline mode and none of the newer features.
- **Security:** the server speaks plain HTTP and trusts any network client that can log in. Keep it on
  your LAN/VPN, or put it behind HTTPS (e.g. Caddy/Tailscale) before exposing it to the internet.
- **Icon and launch screen:** the 读 mark, in `ios/App/App/Assets.xcassets` (light and dark launch
  screens). Replace those PNGs to change them. The letter shape is from Noto Serif SC (SIL Open
  Font License).
