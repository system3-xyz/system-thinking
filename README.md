<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/system3-wordmark-paper.svg">
  <img alt="system³" src="docs/brand/system3-wordmark-ink.svg" height="36">
</picture>

# system-thinking

A blank page for thinking through hard problems, in writing or out loud. A reasoning model reads along in the background and, now and then, leaves one short question in the margin. It never steers. The conclusions stay yours.

<p align="center">
  <img src="docs/media/demo.gif" alt="Writing on a blank page; after a pause, a short grey note writes itself into the right margin." width="900">
</p>

In the demo, the writer ends with a plan: a four-day week, and *"by September I need ten paid orders, or I stop pretending."* Six seconds after they stop typing, this appears beside the paragraph:

> You wrote 'ten paid orders' by September — what would count, and what would nine mean?
>
> — criteria

The page, notes and record in the screenshots are invented for the demo. The notes and record are real model output ([video](docs/media/demo.mp4)).

## What it does

- **Only the cursor.** An empty page shows a blinking caret and nothing else.
- **Notes in the margin.** After a pause, the model may leave one grey note of up to 25 words beside the paragraph it refers to. Most of the time it stays silent.
- **It asks, it doesn't advise.** Notes quote your own words, point at contradictions, repeated words and assumptions, and now and then ask the question behind a thinking framework: inversion, pre-mortem, second-order effects, steelman, 10/10/10 and others. The framework's name appears under the note, so over time you learn the frameworks by using them.
- **A private map.** Each turn, the model rewrites a hidden analysis of the page (the question, options, criteria, patterns) and carries it to the next turn. You never see it; it keeps the notes from starting cold.
- **Or speak.** Switch to `speak` and think out loud. Your words appear in light grey as you speak; when you pause for breath, the whole stretch is transcribed again and settles into the page as proper sentences you can edit. Notes come more often than when writing, a little shorter, and they quote what you meant, not the ums and restarts. Nothing is read aloud.
- **Decision record.** On request, a summary of the page in your own words: question, what matters, options, direction, reasoning, risks, open questions. If you haven't chosen a direction, it says "Not decided yet."
- **Any language.** Notes come back in the language you write in.

| | |
|---|---|
| ![Light mode with margin notes](docs/media/desktop-light.png) | ![Dark mode](docs/media/desktop-dark.png) |
| ![Decision record below the page](docs/media/record.png) | <img src="docs/media/phone.png" alt="On a phone, a note opens in a strip at the bottom" width="280"> |

## Run it

You need Node 22.9 or newer and an [OpenRouter](https://openrouter.ai) API key. There is nothing to install: no `package.json`, no dependencies, no build step.

```sh
git clone https://github.com/system3-xyz/system-thinking.git
cd system-thinking
cp .env.example .env.local     # then paste your key after OPENROUTER_API_KEY=
chmod 600 .env.local
node --watch --env-file-if-exists=.env.local server.js
```

Open the address it prints, `http://localhost:8080`. Always use that exact address: pages are stored in the browser per address, so `localhost` and `127.0.0.1` show different pages.

- Without a key, the page works and no notes appear.
- In OpenRouter, set a monthly credit limit on the key (a few dollars is plenty).
- To write on a phone on the same network, set `HOST=0.0.0.0` in `.env.local` and open the machine's IP address. Anyone on that network can then use your key. Speaking needs microphone access, which browsers only allow on `localhost` or HTTPS, so `speak` doesn't appear on the phone this way.

## Use it

| | |
|---|---|
| Write | Notes come after a pause of about 4 seconds, once there are at least 45 new words |
| `Ctrl/Cmd + K` or click the word count | Menu: decision record, past pages, new page, speak, download |
| `speak` / `write` in the menu | Switch between talking and typing. While listening, a small grey dot after the last word moves with your voice; click it to pause |
| `Esc` | Close the menu or past pages, or dismiss the latest note |
| `Ctrl/Cmd + .` | Hide or show all notes |
| Hover a note | Highlights the words it quotes |

Pages, notes and records are saved in the browser (IndexedDB). **Download** saves the page as Markdown, with notes as quotes under their paragraphs and the decision record at the end. It is also your backup.

## Models and privacy

The model list is one line in `.env.local`, tried in order:

```
MODELS=meta/muse-ember-1.1:free,meta/muse-ember,~deepseek/deepseek-flash-latest
```

- **Meta Muse Ember 1.1** (free variant) answers first. When it is rate-limited, the paid **Muse Ember** takes over, at about $0.03 per 1,500-word page.
- **DeepSeek Flash, latest** is the last fallback. The `~` id is an OpenRouter alias that always points to the newest DeepSeek Flash, so it stays current without edits.
- The server prints the active list at startup. Each saved note records the model that wrote it.
- Speech is transcribed by **NVIDIA Nemotron 3.5 Transcribe** (audio is transcribed twice, live and final: about $0.12 per hour of speech), with **Cohere Transcribe 2** as fallback (`STT_MODELS`).

What leaves your machine:

- Only the current page, its earlier notes and the model's private map go to OpenRouter and one model host, never your other pages.
- Audio stays in memory only until its chunk is sent for transcription. It is never stored.
- Every request sets `data_collection: "deny"`, and by default (`ZDR=1`) also `zdr: true`, so OpenRouter routes only to hosts that neither train on nor retain prompts. A model without such a host is skipped and the next one in the list answers. One exception: Cohere Transcribe 2 has no zero-retention host, so when it is used as the transcription fallback it runs with `data_collection: "deny"` only.
- The prompts are built on the server. The API key and the system prompt never reach the browser.
- Logging is off by default. With `LOG_AI=1`, model output is written to `logs/ai.jsonl` for prompt tuning. It quotes your writing; it stays local and is gitignored.

## How it works

```
server.js         serves public/, /api/chat and /api/transcribe: origin check, validation, rate limit, proxy
prompts.js        system prompts, phases, frameworks, model lists, buildRequest(), transcribe()
public/           the page: editor, margin notes, decision record, voice capture, storage (plain ES modules)
scripts/try.js    run prompts against fixtures from the terminal
fixtures/         invented sample pages with expected outcomes
SPEC.md           the full specification
```

The browser sends page data only. The server checks the request's origin and content, builds the prompt with the page inside random-id markers (so pasted text can't pose as instructions), and streams the model's answer back. The model's reasoning stays out of the stream. All model text is rendered as plain text.

To try prompt changes without the UI:

```sh
node --env-file-if-exists=.env.local scripts/try.js fixtures/                  # all fixtures, with format checks
node --env-file-if-exists=.env.local scripts/try.js fixtures/04-converging.txt # one page, streamed
node --env-file-if-exists=.env.local scripts/try.js --transcribe clip.wav      # one 16 kHz mono WAV through transcription
```

The specification, including the prompts and the reasoning behind each choice, is in [SPEC.md](SPEC.md).

## License

MIT © 2026 system³ · [system3.xyz](https://system3.xyz)
