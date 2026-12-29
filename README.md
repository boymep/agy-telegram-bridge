# agy-telegram-bridge

Zero-dependency two-way Telegram bridge CLI and strict TypeScript/ESM library for AI coding agents (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Gemini CLI**, and custom scripts).

Send progress updates, screenshots, side-by-side image comparisons, documents, videos, and interactive approval buttons directly to Telegram—and long-poll for text replies, multi-message bursts, photos, button clicks, and auto-transcribed voice notes.

## Features

- **Zero runtime dependencies**: Built purely on Node.js 20+ built-ins (`fetch`, `FormData`, `Blob`, `node:fs`, `node:path`).
- **Strict TypeScript support**: Ships compiled ESM (`dist/*.js`) with full `.d.ts` type declarations and source maps.
- **Two-way workflow**: Push notifications (`--text`, `--photo`, `--document`, `--video`, `--compare`) and block until human feedback arrives (`--wait`).
- **Burst message coalescing**: Sliding debounce window (`--debounce`, `--max-wait`) collects rapid multi-message user bursts (e.g. 3 follow-up texts + a screenshot) into a single turn, with optional `--batch` JSON output (`coalesceMessages`).
- **"Typing..." indicator (`sendChatAction`)**: Show Telegram's native `typing...` status while the agent thinks—automatically via `--wait --auto-typing` (or `TELEGRAM_AUTO_TYPING=1`) with auto-stop on send/wait, or explicitly via `--typing` / `--typing-once` / `--stop-typing` and `--keep-typing` for intermediate updates.
- **Pre-send inbox guard (`--abort-if-inbox`)**: Before sending an outbound message, drains pending user messages; if the user sent new instructions while the agent was working, aborts the send, prints the new messages to stdout, and exits with code `2`.
- **Interactive approval buttons**: Single URL/callback buttons via flags or multi-row inline keyboards via `--buttons-file <json>`. Automatically acknowledges button clicks and clears inline keyboards after selection.
- **Side-by-side comparisons**: `--compare <leftImg> <rightImg>` sends a 2-photo Telegram media group followed by an optional caption and action buttons.
- **Voice note transcription**: Pluggable Speech-to-Text supporting **Google Gemini** (`gemini-3.5-flash-lite`) and **OpenAI Whisper** (`whisper-1`) with automatic fallback (`STT_PROVIDER=auto`).
- **Safe formatting fallback**: Retries as plain text automatically if Telegram rejects malformed HTML/MarkdownV2 entities.
- **Clean local state**: Persists update offset and downloaded inbox media under `.agy-telegram-bridge/` (configurable via `--state-dir`).

## Requirements

- Node.js `>= 20` (tested on Node 20 / 22 / 24 LTS)

## Quick Start

Install globally, add as a project dependency, or clone locally:

```bash
# Global install (exposes both `agy-telegram-bridge` and `agy-tg`)
npm install -g agy-telegram-bridge

# Or install directly from GitHub
npm install github:boymep/agy-telegram-bridge

# Or clone locally
git clone https://github.com/boymep/agy-telegram-bridge.git
cd agy-telegram-bridge
npm install && npm run build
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

| Flag            | Description                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--check`       | Verify `TELEGRAM_BOT_TOKEN` via `getMe` and auto-detect/save `TELEGRAM_CHAT_ID`.                                                                                      |
| `--drain`       | Advance saved update offset past all currently queued Telegram updates. Add `--batch` to process and output pending updates as a `CoalescedBatch` JSON object.        |
| `--wait`        | Long-poll `getUpdates` until a matching message, photo, voice note, or callback arrives; prints a JSON array to stdout (or a `CoalescedBatch` object with `--batch`). |
| `--typing`      | Start a detached `sendChatAction` heartbeat worker that refreshes every 4s until the next outbound send, `--wait`, `--stop-typing`, or TTL expiry.                    |
| `--stop-typing` | Stop any active typing heartbeat worker for the current `--state-dir`.                                                                                                |

### Content & Media

| Flag                       | Description                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `--text <string>`          | Message text or media caption. Unescapes literal `\n` sequences into newlines.                      |
| `--file <path>`            | Read message text or media caption from a UTF-8 text file.                                          |
| `--html`                   | Send with `parse_mode: "HTML"`.                                                                     |
| `--markdown`               | Send with `parse_mode: "MarkdownV2"`.                                                               |
| `--photo <path>`           | Upload an image via `sendPhoto`.                                                                    |
| `--document <path>`        | Upload an arbitrary file via `sendDocument`.                                                        |
| `--video <path>`           | Upload a video via `sendVideo`.                                                                     |
| `--compare <left> <right>` | Send two images as a side-by-side album (`sendMediaGroup`) plus a separate caption/buttons message. |

### Inline Buttons

| Flag                     | Description                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `--button-text <text>`   | Label for an inline URL button (requires `--button-url`).                                                       |
| `--button-url <url>`     | Destination URL for an inline URL button (requires `--button-text`).                                            |
| `--callback-text <text>` | Label for an inline callback button (requires `--callback-data`).                                               |
| `--callback-data <data>` | Payload returned when the callback button is tapped (requires `--callback-text`).                               |
| `--buttons-file <json>`  | Load inline keyboard buttons from a JSON file (flat array for 1 button/row, or 2D array for multi-button rows). |

### Typing Indicator ("Agent Is Thinking")

Telegram automatically clears a chat action after ~5 seconds or as soon as a message is sent. `agy-tg` manages a lightweight detached heartbeat worker (tracked atomically in `<stateDir>/typing.json`) so the user sees `typing...` throughout long reasoning or tool runs without leaving orphan processes behind.

| Flag                       | Description                                                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--typing-once`            | Send a single `sendChatAction` request without spawning a background heartbeat worker.                                                                                                                                                      |
| `--typing-action <action>` | Telegram chat action to send (`typing`, `upload_photo`, `record_video`, `upload_video`, `record_voice`, `upload_voice`, `upload_document`, `choose_sticker`, `find_location`, `record_video_note`, `upload_video_note`; default: `typing`). |
| `--typing-timeout <sec>`   | Safety TTL in seconds for the detached heartbeat worker (`5`..`1800`, default: `120` or `TELEGRAM_TYPING_TIMEOUT`).                                                                                                                         |
| `--auto-typing`            | In `--wait`, automatically start a typing heartbeat as soon as incoming user message(s) are received.                                                                                                                                       |
| `--no-auto-typing`         | In `--wait`, disable auto-typing even when `TELEGRAM_AUTO_TYPING=1` is set in `.env` or the environment.                                                                                                                                    |
| `--keep-typing`            | On outbound sends (`--text`, `--file`, `--photo`, `--document`, `--video`, `--compare`), keep/refresh the typing heartbeat after sending instead of stopping it (useful for intermediate progress messages).                                |

Lifecycle rules:

- Starting `--wait` automatically stops any stale typing heartbeat (the agent is back to waiting).
- When `--wait` receives user message(s) with `--auto-typing` (or `TELEGRAM_AUTO_TYPING=1`), it immediately starts a detached typing heartbeat before returning.
- Any outbound send automatically stops the active typing heartbeat right before sending—unless `--keep-typing` is passed, in which case the heartbeat is refreshed right after sending so Telegram restores the indicator.

### Burst Coalescing & Pre-Send Guard

| Flag               | Description                                                                                                                                                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--debounce <ms>`  | Sliding debounce window after the first incoming message in `--wait` (default: `2500` or `TG_WAIT_DEBOUNCE_MS`; set `0` to exit immediately on the first batch).                                                                                                                                           |
| `--max-wait <ms>`  | Hard cap measured from when the first message arrived in `--wait` (default: `12000` or `TG_WAIT_MAX_WAIT_MS`).                                                                                                                                                                                             |
| `--batch`          | Output a `CoalescedBatch` JSON object (`count`, `from`, `startedAt`, `endedAt`, `combinedText`, `photoPaths`, `voicePaths`, `callbackData`, `messages`) instead of a raw array. Works with `--wait`, `--drain`, and `--abort-if-inbox`.                                                                    |
| `--abort-if-inbox` | On outbound send commands (`--text`, `--file`, `--photo`, `--document`, `--video`, `--compare`), run a non-blocking drain first. If any new user messages exist, abort the send, download/transcribe media, print the new messages (or `CoalescedBatch` with `--batch`) to stdout, and exit with code `2`. |

### Options

| Flag                         | Description                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--callback-ack-text <text>` | Toast notification text sent to Telegram when acknowledging a callback click (default: `"Received ✅"`). |
| `--env-file <path>`          | Explicit `.env` file path (default: `./.env`).                                                           |
| `--state-dir <path>`         | Directory storing `offset` and `inbox/` downloads (default: `./.agy-telegram-bridge`).                   |
| `--timeout <sec>`            | Maximum seconds to wait in `--wait` mode before exiting with code `124` (default: wait indefinitely).    |
| `-h`, `--help`               | Show CLI usage help.                                                                                     |
| `-v`, `--version`            | Print package version.                                                                                   |

### Exit Codes

| Code  | Meaning                                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`   | Success (message sent, check/drain completed, or `--wait` received updates).                                                                     |
| `1`   | CLI validation error, missing credentials, or fatal API error.                                                                                   |
| `2`   | `EXIT_CODE_NEW_INBOX`: `--abort-if-inbox` detected pending user messages and aborted the outbound send (new messages printed to stdout as JSON). |
| `124` | `--wait --timeout <sec>` elapsed with no matching updates.                                                                                       |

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
  [{ "text": "Open preview", "url": "https://example.com/preview" }]
]
```

```bash
agy-tg \
  --compare screenshots/before.png screenshots/after.png \
  --text "Header alignment fix — before (left) vs after (right)." \
  --buttons-file buttons.json
```

**Wait for a burst of user messages and coalesce into a single batch:**

```bash
agy-tg --wait --timeout 600 --debounce 2500 --max-wait 12000 --batch
```

Example `CoalescedBatch` JSON output (`--batch`):

```json
{
  "count": 2,
  "from": "maintainer",
  "startedAt": "2026-01-15T10:31:10.000Z",
  "endedAt": "2026-01-15T10:31:12.000Z",
  "combinedText": "Looks great, two quick tweaks:\nPlease also bump the changelog.",
  "photoPaths": [],
  "voicePaths": ["/path/to/project/.agy-telegram-bridge/inbox/tg_90042.ogg"],
  "callbackData": [],
  "messages": [
    {
      "type": "message",
      "date": "2026-01-15T10:31:10.000Z",
      "from": "maintainer",
      "text": "Looks great, two quick tweaks:"
    },
    {
      "type": "message",
      "date": "2026-01-15T10:31:12.000Z",
      "from": "maintainer",
      "isVoice": true,
      "text": "Please also bump the changelog.",
      "voicePath": "/path/to/project/.agy-telegram-bridge/inbox/tg_90042.ogg",
      "transcriptionProvider": "gemini"
    }
  ]
}
```

Without `--batch`, `--wait` outputs the raw JSON array of `messages` directly (100% backwards-compatible). Pass `--debounce 0` to exit immediately after the very first batch without waiting for follow-up messages.

When the user replies to a previous message in Telegram (or highlights a partial quote), the incoming event also includes `messageId` and a `replyTo` object (`messageId`, `from`, `date`, `text`, `mediaType`, `fileName`, `quote`), and `combinedText` prefixes a compact tag such as `[reply to #684 reel_105.mp4]` or `[reply to #684: "quoted snippet"]`.

**Guard an outbound reply against mid-flight user messages:**

```bash
agy-tg --text "Tests passed. Deploying to staging now." --abort-if-inbox --batch
# Exit code 0 -> message was sent
# Exit code 2 -> user sent new messages first; read them from stdout and reconsider before sending
```

**Show `typing...` while the agent thinks (automatic or manual):**

```bash
# Automatic: start typing immediately when a user reply arrives, stop on final answer
agy-tg --wait --auto-typing --batch

# Send an intermediate progress update while keeping the typing indicator active
agy-tg --text "Running integration tests..." --keep-typing

# Final answer automatically stops the typing heartbeat
agy-tg --text "All 42 tests passed!"

# Manual controls
agy-tg --typing --typing-timeout 180
agy-tg --typing --typing-once --typing-action upload_document
agy-tg --stop-typing
```

## Configuration (`.env`)

```dotenv
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=

# Burst coalescing defaults for --wait (ms)
TG_WAIT_DEBOUNCE_MS=2500
TG_WAIT_MAX_WAIT_MS=12000

# Typing indicator defaults
TELEGRAM_AUTO_TYPING=0
TELEGRAM_TYPING_TIMEOUT=120

# Voice transcription: auto | gemini | openai | none
STT_PROVIDER=auto
GEMINI_API_KEY=your_gemini_api_key
STT_GEMINI_MODEL=gemini-3.5-flash-lite
OPENAI_API_KEY=your_openai_api_key
STT_OPENAI_MODEL=whisper-1
```

## Voice Note Transcription

When `--wait`, `--drain --batch`, or `--abort-if-inbox` receives a Telegram voice note (`voice`), audio file (`audio`), or audio document, it downloads the audio into `<stateDir>/inbox/` and automatically transcribes it if an API key is configured.

- Transcription preserves the original spoken language verbatim without commentary.
- Gemini receives the API key in the `x-goog-api-key` HTTP header (never in the URL query string).
- OpenAI Whisper omits `prompt` unless explicitly provided by the caller.
- If no STT API key is set, `STT_PROVIDER=none`, or a provider request fails, transcription degrades gracefully (`{ transcript: "", provider: "none" }`) while still returning `voicePath` so your agent never crashes.

## Agent Integration (Recommended Burst-Coalescing Loop)

`agy-telegram-bridge` works cleanly as a shell tool inside **Antigravity**, **Claude Code**, **Codex**, **Cursor**, or **Gemini CLI**.

Recommended pattern for an agent instruction file (`AGENTS.md` / `CLAUDE.md`):

1. Drain stale updates once at session start:
   ```bash
   agy-tg --drain
   ```
2. Before sending a status update or question, guard with `--abort-if-inbox --batch` so you never talk over a user who just sent a correction:
   ```bash
   agy-tg --text "Tests passed (51/51). Ready to open PR?" \
     --callback-text "Open PR" --callback-data "pr:open" \
     --abort-if-inbox --batch
   ```
   - If exit code is `2`, read the `CoalescedBatch` JSON from stdout, incorporate the user's new instructions, and skip the stale reply.
   - If exit code is `0`, the message was delivered.
3. Wait for the user's full thought (coalescing rapid multi-message bursts automatically):
   ```bash
   agy-tg --wait --timeout 1800 --batch
   ```
4. Read `combinedText`, `photoPaths`, `voicePaths`, and `callbackData` from the JSON batch and continue the loop.

## Programmatic API (TypeScript & ESM)

Import directly from `agy-telegram-bridge` with full TypeScript definitions (`.d.ts`):

```ts
import {
  loadEnv,
  createTelegramClient,
  coalesceMessages,
  processUpdates,
  transcribeAudio,
  EXIT_CODE_NEW_INBOX,
  type CoalescedBatch,
  type IncomingMessage,
} from 'agy-telegram-bridge';

const env = loadEnv();
const tg = createTelegramClient({ token: env.TELEGRAM_BOT_TOKEN! });

await tg.sendMessage({
  chatId: env.TELEGRAM_CHAT_ID!,
  text: '<b>Job complete</b>',
  parseMode: 'HTML',
});

// Long-poll with sliding debounce (2.5s after last message, 12s hard cap)
const { updates, nextOffset, timedOut } = await tg.waitForUpdates({
  offset: 0,
  chatId: env.TELEGRAM_CHAT_ID,
  debounceMs: 2500,
  maxWaitMs: 12000,
  timeoutMs: 60_000,
});

if (!timedOut) {
  const { events } = await processUpdates({
    updates,
    chatId: env.TELEGRAM_CHAT_ID!,
    client: tg,
    inboxDir: './.agy-telegram-bridge/inbox',
    env,
  });

  const batch: CoalescedBatch = coalesceMessages(events);
  console.log(batch.combinedText, batch.photoPaths, nextOffset, EXIT_CODE_NEW_INBOX);
}

const { transcript, provider } = await transcribeAudio({
  filePath: './voice.ogg',
  mimeType: 'audio/ogg',
  env,
});
```

Exported symbols:

- Environment: `parseEnvContent`, `resolveEnvPath`, `loadEnv`, `saveChatId`
- Telegram client & coalescing: `TelegramClient`, `createTelegramClient`, `waitForUpdates`, `coalesceMessages`, `extractReplyContext`, `isRelevantUpdate`, `isFatalTelegramError`, `TELEGRAM_API_BASE`, `DEFAULT_WAIT_DEBOUNCE_MS`, `DEFAULT_WAIT_MAX_WAIT_MS`, `FATAL_TELEGRAM_CODES`
- Typing heartbeat: `CHAT_ACTIONS`, `isChatAction`, `isFatalTypingError`, `startTypingHeartbeat`, `stopTypingHeartbeat`, `createTypingController`, `readTypingState`, `writeTypingStateAtomic`, `removeTypingStateIfTokenMatches`, `resolveTypingWorkerPath`, `DEFAULT_TYPING_ACTION`, `DEFAULT_TYPING_TIMEOUT_SEC`, `MIN_TYPING_TIMEOUT_SEC`, `MAX_TYPING_TIMEOUT_SEC`, `DEFAULT_TYPING_INTERVAL_MS`
- Transcription: `transcribeAudio`, `transcribeWithGemini`, `transcribeWithOpenAI`, `detectAudioMimeType`, `DEFAULT_GEMINI_MODEL`, `DEFAULT_OPENAI_MODEL`, `DEFAULT_TRANSCRIBE_PROMPT`
- CLI helpers: `parseArgs`, `buildInlineKeyboard`, `processUpdates`, `runCli`, `loadOffset`, `saveOffset`, `CliError`, `EXIT_CODE_NEW_INBOX`, `DEFAULT_STATE_DIR`, `DEFAULT_CALLBACK_ACK_TEXT`, `MAX_DRAIN_ITERATIONS`, `getHelpText`, `getVersion`
- Types: `ChatAction`, `TypingStateFile`, `TypingController`, `StartTypingHeartbeatOptions`, `StartTypingHeartbeatResult`, `StopTypingHeartbeatOptions`, `StopTypingHeartbeatResult`, `ReplyContext`, `ReplyMediaType`, `IncomingMessage`, `IncomingTextOrMediaEvent`, `IncomingCallbackEvent`, `CoalescedBatch`, `WaitForUpdatesOptions`, `WaitForUpdatesResult`, `TelegramClientOptions`, `TelegramUpdate`, `TelegramMessage`, `TelegramInlineKeyboardMarkup`, `ParsedCliOptions`, `RunCliOptions`, and more.

## Security Notes

- **Never commit `.env`**: `.env`, `.env.local`, and `.agy-telegram-bridge/` are listed in `.gitignore`.
- **Single-chat filtering**: `--wait`, `--drain --batch`, and `--abort-if-inbox` strictly ignore messages and callbacks from any chat other than `TELEGRAM_CHAT_ID`.
- **Bot token hygiene**: Bot tokens are automatically redacted (`[REDACTED]`) from all error messages; rotate via `@BotFather` (`/revoke`) if ever exposed.
- **Download safety**: `downloadFile` rejects path traversal in remote `file_path`, sanitizes filename prefixes and extensions, and verifies destination containment.
- **Process env precedence**: Variables already set in `process.env` always take precedence over `.env` files, making CI and secret-manager injection safe by default.

## Development

```bash
npm run lint          # Run ESLint across src/, test/, and bin/
npm run format        # Format code, JSON, and Markdown with Prettier
npm run check         # Run lint, format:check, typecheck, and build
npm test              # Compile and run the Node test suite
```

A Husky `pre-commit` hook automatically runs `lint-staged` (ESLint + Prettier on staged files), `npm run typecheck`, and `npm test` before each commit.

## License

[MIT](./LICENSE)
