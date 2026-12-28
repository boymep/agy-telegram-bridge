# agy-telegram-bridge

Zero-dependency two-way Telegram bridge CLI and ESM library for AI coding agents (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Gemini CLI**, and custom scripts).

Send progress updates, screenshots, side-by-side image comparisons, documents, videos, and interactive approval buttons directly to Telegram—and long-poll for text replies, photos, button clicks, and auto-transcribed voice notes.

## Features

- **Zero dependencies**: Built purely on Node.js 20+ built-ins (`fetch`, `FormData`, `Blob`, `node:fs`, `node:path`).
- **Two-way workflow**: Push notifications (`--text`, `--photo`, `--document`, `--video`, `--compare`) and block until human feedback arrives (`--wait`).
- **Interactive approval buttons**: Single URL/callback buttons via flags or multi-row inline keyboards via `--buttons-file <json>`. Automatically acknowledges button clicks and clears inline keyboards after selection.
- **Side-by-side comparisons**: `--compare <leftImg> <rightImg>` sends a 2-photo Telegram media group followed by an optional caption and action buttons.
- **Voice note transcription**: Pluggable Speech-to-Text supporting **Google Gemini** (`gemini-3.5-flash-lite`) and **OpenAI Whisper** (`whisper-1`) with automatic fallback (`STT_PROVIDER=auto`).
- **Safe formatting fallback**: Retries as plain text automatically if Telegram rejects malformed HTML/MarkdownV2 entities.
- **Clean local state**: Persists update offset and downloaded inbox media under `.agy-telegram-bridge/` (configurable via `--state-dir`).

## Requirements

- Node.js `>= 20` (tested on Node 20 / 22 / 24 LTS)

## Quick Start

Install globally or run from a cloned repository:

```bash
# Global install (exposes both `agy-telegram-bridge` and `agy-tg`)
npm install -g agy-telegram-bridge

# Or clone locally
git clone https://github.com/boymep/agy-telegram-bridge.git
cd agy-telegram-bridge
cp .env.example .env
```

Add your `TELEGRAM_BOT_TOKEN` to `.env`, send `/start` to your bot in Telegram, and run:

```bash
agy-tg --check
```

`--check` verifies the bot token, detects your `TELEGRAM_CHAT_ID` from the recent `/start` message, and saves it into `.env` without touching other variables.

Send your first message:

```bash
agy-tg --text "Build succeeded!\nReady for review."
```

## BotFather Setup

1. Open [@BotFather](https://t.me/BotFather) in Telegram and run `/newbot`.
2. Choose a display name and a username ending in `bot`.
3. Copy the HTTP API token into `.env` as `TELEGRAM_BOT_TOKEN=<your_token>`.
4. Open a private chat with your new bot and press **Start** (sends `/start`).
5. Run `agy-tg --check` to detect and store `TELEGRAM_CHAT_ID`.

> **Tip:** To avoid receiving stale messages from earlier tests, run `agy-tg --drain` before your first `--wait`.

## CLI Reference

Both `agy-telegram-bridge` and the short alias `agy-tg` run the same CLI.

### Modes

| Flag | Description |
| --- | --- |
| `--check` | Verify `TELEGRAM_BOT_TOKEN` via `getMe` and auto-detect/save `TELEGRAM_CHAT_ID`. |
| `--drain` | Advance saved update offset past all currently queued Telegram updates. |
| `--wait` | Long-poll `getUpdates` until a matching message, photo, voice note, or callback arrives; prints JSON array to stdout. |

### Content & Media

| Flag | Description |
| --- | --- |
| `--text <string>` | Message text or media caption. Unescapes literal `\n` sequences into newlines. |
| `--file <path>` | Read message text or media caption from a UTF-8 text file. |
| `--html` | Send with `parse_mode: "HTML"`. |
| `--markdown` | Send with `parse_mode: "MarkdownV2"`. |
| `--photo <path>` | Upload an image via `sendPhoto`. |
| `--document <path>` | Upload an arbitrary file via `sendDocument`. |
| `--video <path>` | Upload a video via `sendVideo`. |
| `--compare <left> <right>` | Send two images as a side-by-side album (`sendMediaGroup`) plus a separate caption/buttons message. |

### Inline Buttons

| Flag | Description |
| --- | --- |
| `--button-text <text>` | Label for an inline URL button (requires `--button-url`). |
| `--button-url <url>` | Destination URL for an inline URL button (requires `--button-text`). |
| `--callback-text <text>` | Label for an inline callback button (requires `--callback-data`). |
| `--callback-data <data>` | Payload returned when the callback button is tapped (requires `--callback-text`). |
| `--buttons-file <json>` | Load inline keyboard buttons from a JSON file (flat array for 1 button/row, or 2D array for multi-button rows). |

### Options

| Flag | Description |
| --- | --- |
| `--callback-ack-text <text>` | Toast notification text sent to Telegram when acknowledging a callback click (default: `"Received ✅"`). |
| `--env-file <path>` | Explicit `.env` file path (default: `./.env`). |
| `--state-dir <path>` | Directory storing `offset` and `inbox/` downloads (default: `./.agy-telegram-bridge`). |
| `--timeout <sec>` | Maximum seconds to wait in `--wait` mode before exiting with code `124` (default: wait indefinitely). |
| `-h`, `--help` | Show CLI usage help. |
| `-v`, `--version` | Print package version. |

### Examples

**Send an HTML message with a callback button:**

```bash
agy-tg \
  --text "<b>Deploy ready</b>\nTarget: staging" \
  --html \
  --callback-text "Approve deploy" \
  --callback-data "deploy:staging:approve"
```

**Send a side-by-side visual diff with multi-row buttons:**

`buttons.json`:

```json
[
  [
    { "text": "Approve", "callback_data": "ui:approve" },
    { "text": "Request changes", "callback_data": "ui:reject" }
  ],
  [
    { "text": "Open preview", "url": "https://example.com/preview" }
  ]
]
```

```bash
agy-tg \
  --compare screenshots/before.png screenshots/after.png \
  --text "Header alignment fix — before (left) vs after (right)." \
  --buttons-file buttons.json
```

**Wait for the human response (up to 10 minutes):**

```bash
agy-tg --wait --timeout 600
```

Example JSON output from `--wait`:

```json
[
  {
    "type": "callback",
    "date": "2026-01-15T10:30:00.000Z",
    "from": "maintainer",
    "callbackData": "ui:approve",
    "messageId": 412
  }
]
```

Or when the user replies with a voice note or photo:

```json
[
  {
    "type": "message",
    "date": "2026-01-15T10:31:12.000Z",
    "from": "maintainer",
    "isVoice": true,
    "text": "Looks great, please merge after updating the changelog.",
    "voicePath": "/path/to/project/.agy-telegram-bridge/inbox/tg_90042.ogg",
    "transcriptionProvider": "gemini"
  }
]
```

## Voice Note Transcription

When `--wait` receives a Telegram voice note (`voice`), audio file (`audio`), or audio document, it downloads the audio into `<stateDir>/inbox/` and automatically transcribes it if an API key is configured.

Configure via `.env` or environment variables:

```dotenv
# auto | gemini | openai | none
STT_PROVIDER=auto

# Google Gemini (tried first in `auto` mode)
GEMINI_API_KEY=your_gemini_api_key
STT_GEMINI_MODEL=gemini-3.5-flash-lite

# OpenAI Whisper (used in `openai` mode or as fallback in `auto` mode)
OPENAI_API_KEY=your_openai_api_key
STT_OPENAI_MODEL=whisper-1
```

- Transcription preserves the original spoken language verbatim without commentary.
- If no STT API key is set, `STT_PROVIDER=none`, or a provider request fails, transcription degrades gracefully (`{ transcript: "", provider: "none" }`) while still returning `voicePath` so your agent never crashes.

## Agent Integration

`agy-telegram-bridge` works cleanly as a shell tool inside **Antigravity**, **Claude Code**, **Codex**, **Cursor**, or **Gemini CLI**.

Typical human-in-the-loop pattern for an agent instruction file (`AGENTS.md` / `CLAUDE.md`):

1. Before asking for input, drain stale updates once at session start:
   ```bash
   agy-tg --drain
   ```
2. When a decision, visual sign-off, or long-running task finishes, notify the user:
   ```bash
   agy-tg --text "Tests passed (42/42). Ready to open PR?" \
     --callback-text "Open PR" --callback-data "pr:open"
   ```
3. Wait for the reply (text, screenshot, voice note, or button tap):
   ```bash
   agy-tg --wait --timeout 1800
   ```
4. Parse the returned JSON array from stdout and continue the workflow.

## Programmatic API

Import directly from `agy-telegram-bridge` in ESM projects:

```js
import {
  loadEnv,
  createTelegramClient,
  transcribeAudio,
} from 'agy-telegram-bridge';

const env = loadEnv();
const tg = createTelegramClient({ token: env.TELEGRAM_BOT_TOKEN });

await tg.sendMessage({
  chatId: env.TELEGRAM_CHAT_ID,
  text: '<b>Job complete</b>',
  parseMode: 'HTML',
});

const { transcript, provider } = await transcribeAudio({
  filePath: './voice.ogg',
  mimeType: 'audio/ogg',
  env,
});
```

Exported symbols:

- Environment: `parseEnvContent`, `resolveEnvPath`, `loadEnv`, `saveChatId`
- Telegram client: `TelegramClient`, `createTelegramClient`, `TELEGRAM_API_BASE`
- Transcription: `transcribeAudio`, `transcribeWithGemini`, `transcribeWithOpenAI`, `detectAudioMimeType`, `DEFAULT_GEMINI_MODEL`, `DEFAULT_OPENAI_MODEL`, `DEFAULT_TRANSCRIBE_PROMPT`
- CLI helpers: `parseArgs`, `buildInlineKeyboard`, `processUpdates`, `runCli`, `loadOffset`, `saveOffset`, `CliError`

## Security Notes

- **Never commit `.env`**: `.env`, `.env.local`, and `.agy-telegram-bridge/` are listed in `.gitignore`.
- **Single-chat filtering**: `--wait` strictly ignores messages and callbacks from any chat other than `TELEGRAM_CHAT_ID`.
- **Bot token hygiene**: Keep your bot token private; rotate it via `@BotFather` (`/revoke`) if exposed.
- **Process env precedence**: Variables already set in `process.env` always take precedence over `.env` files, making CI and secret-manager injection safe by default.

## License

[MIT](./LICENSE)
