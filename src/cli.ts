import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, resolveEnvPath, saveChatId } from './env.js';
import { runDaemonCli } from './launchd.js';
import {
  DEFAULT_WAIT_DEBOUNCE_MS,
  DEFAULT_WAIT_MAX_WAIT_MS,
  TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES,
  coalesceMessages,
  createTelegramClient,
  extractReplyContext,
} from './telegram.js';
import { detectAudioMimeType, transcribeAudio } from './transcribe.js';
import {
  DEFAULT_TYPING_ACTION,
  DEFAULT_TYPING_TIMEOUT_SEC,
  MAX_TYPING_TIMEOUT_SEC,
  MIN_TYPING_TIMEOUT_SEC,
  createTypingController,
  isChatAction,
} from './typing.js';
import { CHAT_ACTIONS } from './types.js';
import type { TelegramClient } from './telegram.js';
import type {
  BuildInlineKeyboardOptions,
  EnvMap,
  IncomingMessage,
  ParsedCliOptions,
  RunCliOptions,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramParseMode,
  TelegramSentMessage,
  TelegramUpdate,
  TranscribeAudioOptions,
  TranscribeAudioResult,
  TypingController,
  WritableOutput,
} from './types.js';

function readPackageVersion(): string {
  const candidates = [
    new URL('../package.json', import.meta.url),
    new URL('../../package.json', import.meta.url),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: string };
      if (typeof parsed.version === 'string') {
        return parsed.version;
      }
    }
  }
  return '0.0.0';
}

const PKG_VERSION = readPackageVersion();

export const DEFAULT_STATE_DIR = '.agy-telegram-bridge';
export const DEFAULT_CALLBACK_ACK_TEXT = 'Received ✅';
export const MAX_DRAIN_ITERATIONS = 50;
export const EXIT_CODE_NEW_INBOX = 2;

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export interface ProcessUpdatesOptions {
  updates: TelegramUpdate[];
  chatId: string | number;
  client: TelegramClient;
  inboxDir: string;
  callbackAckText?: string | undefined;
  env?: EnvMap | undefined;
  transcribeFn?: ((options: TranscribeAudioOptions) => Promise<TranscribeAudioResult>) | undefined;
  stderr?: WritableOutput | undefined;
  onOffset?: ((nextOffset: number) => void) | undefined;
}

export interface ProcessUpdatesResult {
  events: IncomingMessage[];
  nextOffset: number | null;
}

export function getHelpText(): string {
  return `agy-telegram-bridge v${PKG_VERSION}
Zero-dependency two-way Telegram bridge CLI for AI coding agents.

Usage:
  agy-tg --check
  agy-tg --drain [--batch]
  agy-tg --wait [--timeout <sec>] [--debounce <ms>] [--max-wait <ms>] [--batch] [--auto-typing | --no-auto-typing] [--typing-action <action>] [--typing-timeout <sec>] [--callback-ack-text <text>]
  agy-tg --typing [--typing-once] [--typing-action <action>] [--typing-timeout <sec>]
  agy-tg --stop-typing
  agy-tg --text <message> [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg --file <path> [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg --photo <path> [--text <caption>] [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg --document <path> [--text <caption>] [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg --video <path> [--text <caption>] [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg --compare <leftImg> <rightImg> [--text <caption>] [--html | --markdown] [--abort-if-inbox] [--keep-typing] [--batch] [buttons...]
  agy-tg daemon --config <bots.json> [--dry-run]
  agy-tg daemon <plist | install-launchd | uninstall-launchd> [options...]

Daemon:
  daemon --config <bots.json> [--dry-run]  Run multi-bot daemon (or validate config with --dry-run)
  daemon plist                             Print or write macOS LaunchAgent plist XML
  daemon install-launchd                   Install and load macOS LaunchAgent service
  daemon uninstall-launchd                 Stop and remove macOS LaunchAgent service
  daemon --help                            Show full daemon subcommand options

Modes:
  --check                     Verify bot token and auto-detect TELEGRAM_CHAT_ID
  --drain                     Advance saved offset past pending updates (add --batch to output JSON batch)
  --wait                      Long-poll until a reply, photo, video, voice note, or callback arrives
  --typing                    Start a detached typing heartbeat until next send, --wait, --stop-typing, or TTL
  --stop-typing               Stop any active typing heartbeat for the current state directory

Content & Media:
  --text <string>             Message text or media caption (unescapes literal \\n to newlines)
  --file <path>               Read message text or media caption from a UTF-8 file
  --html                      Use Telegram HTML parse_mode
  --markdown                  Use Telegram MarkdownV2 parse_mode
  --photo <path>              Send an image via sendPhoto
  --document <path>           Send a file via sendDocument
  --video <path>              Send a video via sendVideo
  --compare <left> <right>    Send two images side-by-side + optional caption/buttons message

Inline Buttons:
  --button-text <text>        Inline URL button label (requires --button-url)
  --button-url <url>          Inline URL button destination (requires --button-text)
  --callback-text <text>      Inline callback button label (requires --callback-data)
  --callback-data <data>      Inline callback payload (requires --callback-text)
  --buttons-file <json>       Load inline keyboard buttons from a JSON file

Typing Indicator:
  --typing-once               Send a single sendChatAction without spawning a background heartbeat
  --typing-action <action>    Telegram chat action (default: "${DEFAULT_TYPING_ACTION}")
  --typing-timeout <sec>      Heartbeat safety TTL in seconds (${MIN_TYPING_TIMEOUT_SEC}..${MAX_TYPING_TIMEOUT_SEC}, default: ${DEFAULT_TYPING_TIMEOUT_SEC})
  --auto-typing               In --wait, start typing heartbeat automatically when a message arrives
  --no-auto-typing            In --wait, disable auto-typing even if TELEGRAM_AUTO_TYPING is enabled
  --keep-typing               On outbound sends, keep/refresh typing heartbeat after sending

Burst Coalescing & Inbox Guard:
  --debounce <ms>             Sliding debounce window after first message in --wait (default: ${DEFAULT_WAIT_DEBOUNCE_MS}, 0 disables)
  --max-wait <ms>             Hard cap from first message in --wait debounce window (default: ${DEFAULT_WAIT_MAX_WAIT_MS})
  --batch                     Output a CoalescedBatch JSON object instead of a raw message array
  --abort-if-inbox            Before sending, check pending updates; if any exist, print them and exit with code ${EXIT_CODE_NEW_INBOX}

Options:
  --callback-ack-text <text>  Toast text sent on callback_query (default: "${DEFAULT_CALLBACK_ACK_TEXT}")
  --env-file <path>           Path to .env file (default: ./.env)
  --state-dir <path>          Directory for offset and inbox/ (default: ./${DEFAULT_STATE_DIR})
  --timeout <sec>             Max seconds to wait in --wait mode (default: wait indefinitely)
  -h, --help                  Show this help message
  -v, --version               Show version
`;
}

export function getVersion(): string {
  return PKG_VERSION;
}

function resolveNonNegativeMs(
  cliValue: number | undefined,
  envValue: string | undefined,
  defaultValue: number,
  envVarName: string,
): number {
  if (cliValue !== undefined) {
    return cliValue;
  }
  if (envValue !== undefined && envValue.trim() !== '') {
    const parsed = Number(envValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new CliError(
        `Invalid ${envVarName} value "${envValue}". Must be a non-negative number of milliseconds.`,
      );
    }
    return parsed;
  }
  return defaultValue;
}

function resolveAutoTyping(cliValue: boolean | undefined, envValue: string | undefined): boolean {
  if (cliValue !== undefined) {
    return cliValue;
  }
  if (envValue === undefined) {
    return false;
  }
  const normalized = envValue.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function resolveTypingTimeoutSec(
  cliValue: number | undefined,
  envValue: string | undefined,
): number {
  if (cliValue !== undefined) {
    return cliValue;
  }
  if (envValue !== undefined && envValue.trim() !== '') {
    const parsed = Number(envValue);
    if (
      !Number.isFinite(parsed) ||
      parsed < MIN_TYPING_TIMEOUT_SEC ||
      parsed > MAX_TYPING_TIMEOUT_SEC
    ) {
      throw new CliError(
        `Invalid TELEGRAM_TYPING_TIMEOUT value "${envValue}". Must be a number of seconds between ${MIN_TYPING_TIMEOUT_SEC} and ${MAX_TYPING_TIMEOUT_SEC}.`,
      );
    }
    return parsed;
  }
  return DEFAULT_TYPING_TIMEOUT_SEC;
}

/**
 * Parse CLI arguments into a normalized options object.
 */
export function parseArgs(argv: string[]): ParsedCliOptions {
  const opts: ParsedCliOptions = {
    help: false,
    version: false,
    check: false,
    drain: false,
    wait: false,
    typing: false,
    stopTyping: false,
    typingOnce: false,
    typingAction: DEFAULT_TYPING_ACTION,
    typingTimeoutSec: undefined,
    autoTyping: undefined,
    keepTyping: false,
    batch: false,
    abortIfInbox: false,
    text: undefined,
    file: undefined,
    html: false,
    markdown: false,
    photo: undefined,
    document: undefined,
    video: undefined,
    compare: undefined,
    buttonText: undefined,
    buttonUrl: undefined,
    callbackText: undefined,
    callbackData: undefined,
    buttonsFile: undefined,
    callbackAckText: DEFAULT_CALLBACK_ACK_TEXT,
    envFile: undefined,
    stateDir: DEFAULT_STATE_DIR,
    timeout: undefined,
    debounce: undefined,
    maxWait: undefined,
  };

  let sawAutoTyping = false;
  let sawNoAutoTyping = false;

  const requireNext = (flag: string, idx: number, { rejectEmpty = false } = {}): string => {
    if (idx + 1 >= argv.length) {
      throw new CliError(`Missing value for ${flag}`);
    }
    const val = argv[idx + 1] ?? '';
    if (rejectEmpty && !val.trim()) {
      throw new CliError(`Empty value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-v':
      case '--version':
        opts.version = true;
        break;
      case '--check':
        opts.check = true;
        break;
      case '--drain':
        opts.drain = true;
        break;
      case '--wait':
        opts.wait = true;
        break;
      case '--typing':
        opts.typing = true;
        break;
      case '--stop-typing':
        opts.stopTyping = true;
        break;
      case '--typing-once':
        opts.typingOnce = true;
        break;
      case '--typing-action': {
        const raw = requireNext(arg, i, { rejectEmpty: true });
        if (!isChatAction(raw)) {
          throw new CliError(
            `Invalid --typing-action value "${raw}". Must be one of: ${CHAT_ACTIONS.join(', ')}.`,
          );
        }
        opts.typingAction = raw;
        i += 1;
        break;
      }
      case '--typing-timeout': {
        const raw = requireNext(arg, i);
        const seconds = raw.trim() === '' ? Number.NaN : Number(raw);
        if (
          !Number.isFinite(seconds) ||
          seconds < MIN_TYPING_TIMEOUT_SEC ||
          seconds > MAX_TYPING_TIMEOUT_SEC
        ) {
          throw new CliError(
            `Invalid --typing-timeout value "${raw}". Must be a number of seconds between ${MIN_TYPING_TIMEOUT_SEC} and ${MAX_TYPING_TIMEOUT_SEC}.`,
          );
        }
        opts.typingTimeoutSec = seconds;
        i += 1;
        break;
      }
      case '--auto-typing':
        sawAutoTyping = true;
        opts.autoTyping = true;
        break;
      case '--no-auto-typing':
        sawNoAutoTyping = true;
        opts.autoTyping = false;
        break;
      case '--keep-typing':
        opts.keepTyping = true;
        break;
      case '--batch':
        opts.batch = true;
        break;
      case '--abort-if-inbox':
        opts.abortIfInbox = true;
        break;
      case '--html':
        opts.html = true;
        break;
      case '--markdown':
        opts.markdown = true;
        break;
      case '--text':
        opts.text = requireNext(arg, i, { rejectEmpty: true }).replace(/\\n/g, '\n');
        i += 1;
        break;
      case '--file':
        opts.file = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--photo':
        opts.photo = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--document':
        opts.document = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--video':
        opts.video = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--compare': {
        if (i + 2 >= argv.length) {
          throw new CliError('--compare requires two image paths: --compare <leftImg> <rightImg>');
        }
        const left = argv[i + 1] ?? '';
        const right = argv[i + 2] ?? '';
        if (!left.trim() || !right.trim() || left.startsWith('--') || right.startsWith('--')) {
          throw new CliError(
            '--compare requires two non-empty image paths: --compare <leftImg> <rightImg>',
          );
        }
        opts.compare = [left, right];
        i += 2;
        break;
      }
      case '--button-text':
        opts.buttonText = requireNext(arg, i);
        i += 1;
        break;
      case '--button-url':
        opts.buttonUrl = requireNext(arg, i);
        i += 1;
        break;
      case '--callback-text':
        opts.callbackText = requireNext(arg, i);
        i += 1;
        break;
      case '--callback-data':
        opts.callbackData = requireNext(arg, i);
        i += 1;
        break;
      case '--buttons-file':
        opts.buttonsFile = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--callback-ack-text':
        opts.callbackAckText = requireNext(arg, i);
        i += 1;
        break;
      case '--env-file':
        opts.envFile = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--state-dir':
        opts.stateDir = requireNext(arg, i, { rejectEmpty: true });
        i += 1;
        break;
      case '--timeout': {
        const raw = requireNext(arg, i);
        const seconds = raw.trim() === '' ? Number.NaN : Number(raw);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new CliError(
            `Invalid --timeout value "${raw}". Must be a positive number of seconds.`,
          );
        }
        opts.timeout = seconds;
        i += 1;
        break;
      }
      case '--debounce': {
        const raw = requireNext(arg, i);
        const ms = raw.trim() === '' ? Number.NaN : Number(raw);
        if (!Number.isFinite(ms) || ms < 0) {
          throw new CliError(
            `Invalid --debounce value "${raw}". Must be a non-negative number of milliseconds.`,
          );
        }
        opts.debounce = ms;
        i += 1;
        break;
      }
      case '--max-wait': {
        const raw = requireNext(arg, i);
        const ms = raw.trim() === '' ? Number.NaN : Number(raw);
        if (!Number.isFinite(ms) || ms < 0) {
          throw new CliError(
            `Invalid --max-wait value "${raw}". Must be a non-negative number of milliseconds.`,
          );
        }
        opts.maxWait = ms;
        i += 1;
        break;
      }
      default:
        throw new CliError(`Unknown argument: ${arg}`);
    }
  }

  if (opts.help || opts.version) {
    return opts;
  }

  const activeModes: string[] = [];
  if (opts.check) activeModes.push('--check');
  if (opts.drain) activeModes.push('--drain');
  if (opts.wait) activeModes.push('--wait');
  if (opts.typing || opts.typingOnce) {
    activeModes.push(opts.typing ? '--typing' : '--typing-once');
  }
  if (opts.stopTyping) activeModes.push('--stop-typing');

  if (activeModes.length > 1) {
    throw new CliError(`Cannot combine modes: ${activeModes.join(', ')}`);
  }

  if (sawAutoTyping && sawNoAutoTyping) {
    throw new CliError('Cannot combine --auto-typing and --no-auto-typing.');
  }

  if (opts.html && opts.markdown) {
    throw new CliError('Cannot combine --html and --markdown.');
  }

  const mediaFlags: string[] = [];
  if (opts.photo) mediaFlags.push('--photo');
  if (opts.document) mediaFlags.push('--document');
  if (opts.video) mediaFlags.push('--video');
  if (opts.compare) mediaFlags.push('--compare');

  if (mediaFlags.length > 1) {
    throw new CliError(`Cannot combine multiple media options: ${mediaFlags.join(', ')}`);
  }

  if (opts.text !== undefined && opts.file !== undefined) {
    throw new CliError('Cannot combine --text and --file.');
  }

  if (
    opts.buttonsFile &&
    (opts.buttonText !== undefined ||
      opts.buttonUrl !== undefined ||
      opts.callbackText !== undefined ||
      opts.callbackData !== undefined)
  ) {
    throw new CliError('Cannot combine --buttons-file with --button-* or --callback-* options.');
  }

  if (Boolean(opts.buttonText) !== Boolean(opts.buttonUrl)) {
    throw new CliError('--button-text and --button-url must be provided together.');
  }

  if (Boolean(opts.callbackText) !== Boolean(opts.callbackData)) {
    throw new CliError('--callback-text and --callback-data must be provided together.');
  }

  const hasSendPayload =
    opts.text !== undefined || opts.file !== undefined || mediaFlags.length > 0;
  if (activeModes.length > 0 && hasSendPayload) {
    throw new CliError(`Cannot combine ${activeModes[0]} with send options.`);
  }

  if (opts.abortIfInbox && activeModes.length > 0) {
    throw new CliError(`Cannot combine --abort-if-inbox with ${activeModes[0]}.`);
  }

  if (opts.keepTyping && activeModes.length > 0) {
    throw new CliError(`Cannot combine --keep-typing with ${activeModes[0]}.`);
  }

  if (activeModes.length === 0 && !hasSendPayload) {
    throw new CliError(
      'Provide a mode (--check, --drain, --wait, --typing, --stop-typing) or content (--text, --file, --photo, --document, --video, --compare). Run with --help for usage.',
    );
  }

  return opts;
}

function normalizeButton(btn: unknown): TelegramInlineKeyboardButton | null {
  if (!btn || typeof btn !== 'object') return null;
  const raw = btn as { text?: unknown; url?: unknown; callback_data?: unknown };
  if (!raw.text) return null;
  if (raw.url) {
    return { text: String(raw.text), url: String(raw.url) };
  }
  if (raw.callback_data) {
    return { text: String(raw.text), callback_data: String(raw.callback_data) };
  }
  return null;
}

/**
 * Build a Telegram `reply_markup` (`{ inline_keyboard }`) from CLI button flags or a JSON file.
 * Supports either a flat array of buttons (1 button per row) or a 2D array of button rows.
 */
export function buildInlineKeyboard({
  buttonsFile,
  buttonText,
  buttonUrl,
  callbackText,
  callbackData,
  cwd = process.cwd(),
}: BuildInlineKeyboardOptions): TelegramInlineKeyboardMarkup | null {
  if (buttonsFile) {
    const absPath = path.resolve(cwd, buttonsFile);
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliError(`Failed to read --buttons-file "${buttonsFile}": ${msg}`);
    }

    if (!Array.isArray(raw) || raw.length === 0) {
      throw new CliError(`--buttons-file "${buttonsFile}" must contain a non-empty JSON array.`);
    }

    const rows: TelegramInlineKeyboardButton[][] = [];
    for (const item of raw) {
      if (Array.isArray(item)) {
        const row = item
          .map(normalizeButton)
          .filter((b): b is TelegramInlineKeyboardButton => b !== null);
        if (row.length > 0) rows.push(row);
      } else {
        const btn = normalizeButton(item);
        if (btn) rows.push([btn]);
      }
    }

    if (rows.length === 0) {
      throw new CliError(
        `--buttons-file "${buttonsFile}" contained no valid buttons (each button requires "text" and either "url" or "callback_data").`,
      );
    }

    return { inline_keyboard: rows };
  }

  const rows: TelegramInlineKeyboardButton[][] = [];
  if (callbackText && callbackData) {
    rows.push([{ text: callbackText, callback_data: callbackData }]);
  }
  if (buttonText && buttonUrl) {
    rows.push([{ text: buttonText, url: buttonUrl }]);
  }

  return rows.length > 0 ? { inline_keyboard: rows } : null;
}

export function loadOffset(stateDir: string): number {
  const offsetPath = path.join(stateDir, 'offset');
  if (!fs.existsSync(offsetPath)) return 0;
  const parsed = Number(fs.readFileSync(offsetPath, 'utf8').trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function saveOffset(stateDir: string, offset: number): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'offset'), `${offset}\n`, 'utf8');
}

const VIDEO_MIME_EXTENSIONS: Record<string, string> = {
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'video/mp4': '.mp4',
};

function resolveVideoFallbackExt(fileName?: string, mimeType?: string): string {
  if (fileName) {
    const ext = path.extname(fileName).toLowerCase();
    if (/^\.[a-z0-9]{1,10}$/i.test(ext)) {
      return ext;
    }
  }
  if (mimeType) {
    const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    const mapped = VIDEO_MIME_EXTENSIONS[normalized];
    if (mapped) {
      return mapped;
    }
  }
  return '.mp4';
}

/**
 * Process a batch of Telegram updates for a target chat ID.
 * Downloads incoming photos/videos/voice notes, transcribes audio, and acknowledges callbacks.
 */
export async function processUpdates({
  updates,
  chatId,
  client,
  inboxDir,
  callbackAckText = DEFAULT_CALLBACK_ACK_TEXT,
  env = process.env,
  transcribeFn = transcribeAudio,
  stderr = process.stderr,
  onOffset,
}: ProcessUpdatesOptions): Promise<ProcessUpdatesResult> {
  const events: IncomingMessage[] = [];
  let nextOffset: number | null = null;

  for (const u of updates) {
    if (typeof u.update_id === 'number') {
      nextOffset = u.update_id + 1;
      if (onOffset) onOffset(nextOffset);
    }

    const cq = u.callback_query;
    if (cq && String(cq.message?.chat?.id) === String(chatId)) {
      try {
        await client.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: callbackAckText,
        });
      } catch {
        // Non-fatal: callback may have expired before ack
      }

      if (cq.message?.message_id !== undefined) {
        try {
          await client.editMessageReplyMarkup({
            chatId,
            messageId: cq.message.message_id,
            replyMarkup: { inline_keyboard: [] },
          });
        } catch {
          // Non-fatal: message markup may already be cleared
        }
      }

      events.push({
        type: 'callback',
        date: new Date().toISOString(),
        from: cq.from?.username || cq.from?.first_name || 'user',
        callbackData: cq.data || '',
        messageId: cq.message?.message_id ?? null,
      });
      continue;
    }

    const msg = u.message;
    if (!msg || String(msg.chat?.id) !== String(chatId)) {
      continue;
    }

    let text = msg.text || msg.caption || '';
    let photoPath = '';
    let voicePath = '';
    let videoPath = '';
    let isVoice = false;
    let transcriptionProvider = '';

    const largestPhoto =
      Array.isArray(msg.photo) && msg.photo.length > 0
        ? msg.photo[msg.photo.length - 1]
        : undefined;

    if (largestPhoto?.file_id) {
      try {
        photoPath = await client.downloadFile({
          fileId: largestPhoto.file_id,
          destDir: inboxDir,
          fileNamePrefix: `tg_${u.update_id}`,
          fallbackExt: '.jpg',
        });
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        stderr?.write(`Warning: failed to download photo for update ${u.update_id}: ${errMsg}\n`);
      }
    } else if (msg.document?.mime_type?.startsWith('image/') && msg.document.file_id) {
      try {
        photoPath = await client.downloadFile({
          fileId: msg.document.file_id,
          destDir: inboxDir,
          fileNamePrefix: `tg_${u.update_id}`,
          fallbackExt: '.jpg',
        });
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        stderr?.write(
          `Warning: failed to download image document for update ${u.update_id}: ${errMsg}\n`,
        );
      }
    }

    const audioObj =
      msg.voice ||
      msg.audio ||
      (msg.document?.mime_type?.startsWith('audio/') ? msg.document : undefined);

    if (audioObj?.file_id) {
      isVoice = true;
      try {
        const fallbackExt = msg.voice ? '.ogg' : '.mp3';
        voicePath = await client.downloadFile({
          fileId: audioObj.file_id,
          destDir: inboxDir,
          fileNamePrefix: `tg_${u.update_id}`,
          fallbackExt,
        });
        const detectedMime =
          audioObj.mime_type ||
          detectAudioMimeType(voicePath, msg.voice ? 'audio/ogg' : 'audio/mpeg');
        const stt = await transcribeFn({
          filePath: voicePath,
          mimeType: detectedMime,
          env,
        });
        if (stt?.transcript) {
          text = text ? `${text}\n${stt.transcript}` : stt.transcript;
          transcriptionProvider = stt.provider || '';
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        stderr?.write(`Warning: failed to download audio for update ${u.update_id}: ${errMsg}\n`);
      }
    }

    const videoObj =
      msg.video ||
      msg.video_note ||
      (msg.document?.mime_type?.startsWith('video/') ? msg.document : undefined);

    if (videoObj?.file_id) {
      const videoFileName = 'file_name' in videoObj ? videoObj.file_name : undefined;
      const videoMimeType = 'mime_type' in videoObj ? videoObj.mime_type : undefined;

      if (
        typeof videoObj.file_size === 'number' &&
        videoObj.file_size > TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES
      ) {
        const sizeMb = (videoObj.file_size / (1024 * 1024)).toFixed(1);
        const meta = videoFileName ? `"${videoFileName}", ${sizeMb} MB` : `${sizeMb} MB`;
        const note = `[Video not downloaded (${meta}): exceeds Telegram Bot API 20 MB download limit]`;
        stderr?.write(
          `Warning: skipped video download for update ${u.update_id} (${meta}): exceeds Telegram Bot API 20 MB download limit\n`,
        );
        text = text ? `${text}\n${note}` : note;
      } else {
        try {
          const fallbackExt = resolveVideoFallbackExt(videoFileName, videoMimeType);
          videoPath = await client.downloadFile({
            fileId: videoObj.file_id,
            destDir: inboxDir,
            fileNamePrefix: `tg_${u.update_id}`,
            fallbackExt,
          });
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (/file is too big/i.test(errMsg)) {
            const note = '[Video not downloaded: exceeds Telegram Bot API 20 MB download limit]';
            stderr?.write(
              `Warning: video too large to download for update ${u.update_id}: ${errMsg}\n`,
            );
            text = text ? `${text}\n${note}` : note;
          } else {
            stderr?.write(
              `Warning: failed to download video for update ${u.update_id}: ${errMsg}\n`,
            );
          }
        }
      }
    }

    if (text || photoPath || voicePath || videoPath) {
      const replyTo = extractReplyContext(msg);
      events.push({
        type: 'message',
        date: new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
        from: msg.from?.username || msg.from?.first_name || 'user',
        ...(typeof msg.message_id === 'number' ? { messageId: msg.message_id } : {}),
        ...(isVoice ? { isVoice: true as const } : {}),
        ...(text ? { text } : {}),
        ...(photoPath ? { photoPath } : {}),
        ...(voicePath ? { voicePath } : {}),
        ...(videoPath ? { videoPath } : {}),
        ...(transcriptionProvider ? { transcriptionProvider } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
    }
  }

  return { events, nextOffset };
}

function redactTokenText(text: string, token?: string): string {
  if (!text || !token) return text;
  return text.split(token).join('[REDACTED]');
}

async function drainRawUpdates(
  client: TelegramClient,
  initialOffset: number,
  allowedUpdates?: string[],
  stderr?: WritableOutput,
  token?: string,
): Promise<{ updates: TelegramUpdate[]; nextOffset: number }> {
  let currentOffset = initialOffset;
  const collected: TelegramUpdate[] = [];

  for (let i = 0; i < MAX_DRAIN_ITERATIONS; i += 1) {
    const signal =
      typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined;
    let updates: TelegramUpdate[];
    try {
      updates = await client.getUpdates({
        offset: currentOffset,
        timeout: 0,
        ...(allowedUpdates ? { allowedUpdates } : {}),
        signal,
      });
    } catch (err: unknown) {
      if (collected.length > 0) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = redactTokenText(rawMsg, token);
        stderr?.write(
          `Warning: drain interrupted after ${collected.length} update(s) (${safeMsg}); returning partial batch.\n`,
        );
        return { updates: collected, nextOffset: currentOffset };
      }
      throw err;
    }
    if (!Array.isArray(updates) || updates.length === 0) {
      break;
    }
    collected.push(...updates);
    const last = updates[updates.length - 1];
    if (last && typeof last.update_id === 'number') {
      currentOffset = last.update_id + 1;
    }
  }

  return { updates: collected, nextOffset: currentOffset };
}

function formatInboxOutput(events: IncomingMessage[], asBatch: boolean): string {
  const payload = asBatch ? coalesceMessages(events) : events;
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Execute the CLI command and return a process exit code.
 */
export async function runCli(
  argv: string[],
  {
    cwd = process.cwd(),
    baseEnv = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl,
    now,
    sleep,
    typingController,
  }: RunCliOptions = {},
): Promise<number> {
  if (argv[0] === 'daemon') {
    return runDaemonCli(argv.slice(1), {
      cwd,
      env: baseEnv,
      stdout: stdout as unknown as NodeJS.WritableStream,
      stderr: stderr as unknown as NodeJS.WritableStream,
    });
  }

  const opts = parseArgs(argv);

  if (opts.help) {
    stdout.write(getHelpText());
    return 0;
  }

  if (opts.version) {
    stdout.write(`${getVersion()}\n`);
    return 0;
  }

  const env = loadEnv({ envFile: opts.envFile, cwd, baseEnv });
  const envPath = resolveEnvPath({ envFile: opts.envFile, cwd });
  const stateDir = path.resolve(cwd, opts.stateDir);
  const inboxDir = path.join(stateDir, 'inbox');
  const typing: TypingController = typingController ?? createTypingController();

  if (opts.stopTyping) {
    const res = await typing.stop(stateDir);
    if (res.stopped) {
      stdout.write(`Stopped typing heartbeat (pid=${res.pid})\n`);
    } else if (res.hadStateFile) {
      stdout.write('Cleared stale typing state (no active worker running)\n');
    } else {
      stdout.write('No active typing heartbeat\n');
    }
    return 0;
  }

  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new CliError('Missing TELEGRAM_BOT_TOKEN in environment or .env file.');
  }

  const client = createTelegramClient({ token, fetchImpl });

  if (opts.typing || opts.typingOnce) {
    const chatId = env.TELEGRAM_CHAT_ID;
    if (!chatId) {
      throw new CliError('Missing TELEGRAM_CHAT_ID. Run --check after sending /start to your bot.');
    }

    if (opts.typingOnce) {
      await client.sendChatAction(chatId, opts.typingAction);
      stdout.write(`Sent chat action=${opts.typingAction} to chat_id=${chatId}\n`);
      return 0;
    }

    const timeoutSec = resolveTypingTimeoutSec(opts.typingTimeoutSec, env.TELEGRAM_TYPING_TIMEOUT);
    const started = await typing.start({
      stateDir,
      botToken: token,
      chatId,
      action: opts.typingAction,
      timeoutSec,
    });
    stdout.write(
      `Started typing heartbeat pid=${started.pid} action=${started.action} ttl=${timeoutSec}s chat_id=${chatId}\n`,
    );
    return 0;
  }

  if (opts.check) {
    const me = await client.getMe();
    stdout.write(`Bot: @${me.username ?? ''} (${me.first_name})\n`);

    let chatId = env.TELEGRAM_CHAT_ID;
    if (chatId) {
      stdout.write(`Configured chat_id: ${chatId}\n`);
      return 0;
    }

    const detected = await client.detectChatId();
    if (detected) {
      chatId = detected.chatId;
      const saved = saveChatId(chatId, { envPath });
      stdout.write(`Detected${saved ? ' & saved' : ''} chat_id: ${chatId} (${detected.from})\n`);
    } else {
      stdout.write(
        `No chat_id yet. Send /start to https://t.me/${me.username ?? ''} and re-run --check.\n`,
      );
    }
    return 0;
  }

  if (opts.drain) {
    if (opts.batch) {
      const chatId = env.TELEGRAM_CHAT_ID;
      if (!chatId) {
        throw new CliError(
          'Missing TELEGRAM_CHAT_ID. Run --check after sending /start to your bot.',
        );
      }

      const initialOffset = loadOffset(stateDir);
      const { updates, nextOffset } = await drainRawUpdates(
        client,
        initialOffset,
        ['message', 'callback_query'],
        stderr,
        token,
      );

      const { events } = await processUpdates({
        updates,
        chatId,
        client,
        inboxDir,
        callbackAckText: opts.callbackAckText,
        env,
        stderr,
        transcribeFn: (args) => transcribeAudio({ ...args, fetchImpl }),
        onOffset: (next) => saveOffset(stateDir, next),
      });

      if (nextOffset > initialOffset) {
        saveOffset(stateDir, nextOffset);
      }

      stdout.write(formatInboxOutput(events, true));
      return 0;
    }

    let currentOffset = loadOffset(stateDir);
    let totalDrained = 0;

    for (let i = 0; i < MAX_DRAIN_ITERATIONS; i += 1) {
      const signal =
        typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined;
      let updates: TelegramUpdate[];
      try {
        updates = await client.getUpdates({ offset: currentOffset, timeout: 0, signal });
      } catch (err: unknown) {
        if (totalDrained > 0) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = redactTokenText(rawMsg, token);
          stderr.write(
            `Warning: drain interrupted after ${totalDrained} update(s) (${safeMsg}); offset=${currentOffset}.\n`,
          );
          break;
        }
        throw err;
      }
      if (!Array.isArray(updates) || updates.length === 0) {
        break;
      }
      totalDrained += updates.length;
      const last = updates[updates.length - 1];
      if (last && typeof last.update_id === 'number') {
        currentOffset = last.update_id + 1;
        saveOffset(stateDir, currentOffset);
      }
    }

    if (totalDrained > 0) {
      stdout.write(`Drained ${totalDrained} updates; offset=${currentOffset}\n`);
    } else {
      stdout.write(`No pending updates; offset=${currentOffset}\n`);
    }
    return 0;
  }

  if (opts.wait) {
    const chatId = env.TELEGRAM_CHAT_ID;
    if (!chatId) {
      throw new CliError('Missing TELEGRAM_CHAT_ID. Run --check after sending /start to your bot.');
    }

    const debounceMs = resolveNonNegativeMs(
      opts.debounce,
      env.TG_WAIT_DEBOUNCE_MS,
      DEFAULT_WAIT_DEBOUNCE_MS,
      'TG_WAIT_DEBOUNCE_MS',
    );
    const maxWaitMs = resolveNonNegativeMs(
      opts.maxWait,
      env.TG_WAIT_MAX_WAIT_MS,
      DEFAULT_WAIT_MAX_WAIT_MS,
      'TG_WAIT_MAX_WAIT_MS',
    );
    const autoTypingEnabled = resolveAutoTyping(opts.autoTyping, env.TELEGRAM_AUTO_TYPING);
    const typingTimeoutSec = autoTypingEnabled
      ? resolveTypingTimeoutSec(opts.typingTimeoutSec, env.TELEGRAM_TYPING_TIMEOUT)
      : undefined;

    // Agent is back to waiting for user input: stop any stale typing indicator.
    await typing.stop(stateDir);

    const clock = now ?? (() => Date.now());
    let offset = loadOffset(stateDir);
    const deadline = opts.timeout !== undefined ? clock() + opts.timeout * 1000 : null;

    while (true) {
      let remainingTimeoutMs: number | undefined;
      if (deadline !== null) {
        const rem = deadline - clock();
        if (rem <= 0) {
          stderr.write(`Timed out after ${opts.timeout}s waiting for updates.\n`);
          return 124;
        }
        remainingTimeoutMs = rem;
      }

      const waitResult = await client.waitForUpdates({
        offset,
        chatId,
        timeoutMs: remainingTimeoutMs,
        debounceMs,
        maxWaitMs,
        allowedUpdates: ['message', 'callback_query'],
        onOffset: (next) => {
          offset = next;
          saveOffset(stateDir, next);
        },
        onError: (err, retryInMs) => {
          stderr.write(
            `Warning: getUpdates failed (${err.message || String(err)}); retrying in ${retryInMs}ms...\n`,
          );
        },
        stderr,
        now,
        sleep,
      });

      if (waitResult.timedOut) {
        if (waitResult.nextOffset > offset) {
          offset = waitResult.nextOffset;
          saveOffset(stateDir, offset);
        }
        stderr.write(`Timed out after ${opts.timeout}s waiting for updates.\n`);
        return 124;
      }

      const { events, nextOffset: processedOffset } = await processUpdates({
        updates: waitResult.updates,
        chatId,
        client,
        inboxDir,
        callbackAckText: opts.callbackAckText,
        env,
        stderr,
        transcribeFn: (args) => transcribeAudio({ ...args, fetchImpl }),
        onOffset: (next) => {
          offset = next;
          saveOffset(stateDir, next);
        },
      });

      const finalOffset = Math.max(offset, processedOffset ?? 0, waitResult.nextOffset);
      if (finalOffset > offset) {
        offset = finalOffset;
        saveOffset(stateDir, offset);
      }

      if (events.length > 0) {
        if (autoTypingEnabled && typingTimeoutSec !== undefined) {
          try {
            await typing.start({
              stateDir,
              botToken: token,
              chatId,
              action: opts.typingAction,
              timeoutSec: typingTimeoutSec,
            });
          } catch (err: unknown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            stderr.write(
              `Warning: failed to start auto-typing heartbeat: ${redactTokenText(errMsg, token)}\n`,
            );
          }
        }
        stdout.write(formatInboxOutput(events, opts.batch));
        return 0;
      }
    }
  }

  // Send modes
  let chatId = env.TELEGRAM_CHAT_ID;
  if (!chatId) {
    const detected = await client.detectChatId();
    if (detected) {
      chatId = detected.chatId;
      saveChatId(chatId, { envPath });
    }
  }
  if (!chatId) {
    throw new CliError('Missing TELEGRAM_CHAT_ID. Send /start to the bot and run --check first.');
  }

  // Pre-send inbox guard: abort and return new messages if user sent anything while we were working
  if (opts.abortIfInbox) {
    const initialOffset = loadOffset(stateDir);
    const { updates, nextOffset } = await drainRawUpdates(
      client,
      initialOffset,
      ['message', 'callback_query'],
      stderr,
      token,
    );

    if (updates.length > 0) {
      const { events } = await processUpdates({
        updates,
        chatId,
        client,
        inboxDir,
        callbackAckText: opts.callbackAckText,
        env,
        stderr,
        transcribeFn: (args) => transcribeAudio({ ...args, fetchImpl }),
        onOffset: (next) => saveOffset(stateDir, next),
      });

      if (nextOffset > initialOffset) {
        saveOffset(stateDir, nextOffset);
      }

      if (events.length > 0) {
        stdout.write(formatInboxOutput(events, opts.batch));
        return EXIT_CODE_NEW_INBOX;
      }
    }
  }

  const text =
    opts.text !== undefined
      ? opts.text
      : opts.file !== undefined
        ? fs.readFileSync(path.resolve(cwd, opts.file), 'utf8')
        : '';

  const parseMode: TelegramParseMode | undefined = opts.html
    ? 'HTML'
    : opts.markdown
      ? 'MarkdownV2'
      : undefined;
  const replyMarkup = buildInlineKeyboard({
    buttonsFile: opts.buttonsFile,
    buttonText: opts.buttonText,
    buttonUrl: opts.buttonUrl,
    callbackText: opts.callbackText,
    callbackData: opts.callbackData,
    cwd,
  });

  const typingTimeoutSec = opts.keepTyping
    ? resolveTypingTimeoutSec(opts.typingTimeoutSec, env.TELEGRAM_TYPING_TIMEOUT)
    : undefined;

  if (!opts.keepTyping) {
    await typing.stop(stateDir);
  }

  let outputLine: string;
  if (opts.compare) {
    const [leftImg, rightImg] = [
      path.resolve(cwd, opts.compare[0]),
      path.resolve(cwd, opts.compare[1]),
    ];
    const { mediaMessages, actionMessage } = await client.sendComparison({
      chatId,
      leftPath: leftImg,
      rightPath: rightImg,
      caption: text || undefined,
      parseMode,
      replyMarkup,
    });
    const firstMsg = Array.isArray(mediaMessages) ? mediaMessages[0] : mediaMessages;
    const firstId = firstMsg?.message_id ?? 0;
    outputLine = actionMessage
      ? `Sent album=${firstId} + action_message_id=${actionMessage.message_id} to chat_id=${chatId}\n`
      : `Sent album=${firstId} to chat_id=${chatId}\n`;
  } else {
    let sent: TelegramSentMessage;
    if (opts.photo) {
      sent = await client.sendPhoto({
        chatId,
        filePath: path.resolve(cwd, opts.photo),
        caption: text || undefined,
        parseMode,
        replyMarkup,
      });
    } else if (opts.document) {
      sent = await client.sendDocument({
        chatId,
        filePath: path.resolve(cwd, opts.document),
        caption: text || undefined,
        parseMode,
        replyMarkup,
      });
    } else if (opts.video) {
      sent = await client.sendVideo({
        chatId,
        filePath: path.resolve(cwd, opts.video),
        caption: text || undefined,
        parseMode,
        replyMarkup,
      });
    } else {
      sent = await client.sendMessage({
        chatId,
        text,
        parseMode,
        replyMarkup,
      });
    }
    outputLine = `Sent message_id=${sent.message_id} to chat_id=${chatId}\n`;
  }

  if (opts.keepTyping && typingTimeoutSec !== undefined) {
    try {
      await typing.start({
        stateDir,
        botToken: token,
        chatId,
        action: opts.typingAction,
        timeoutSec: typingTimeoutSec,
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      stderr.write(
        `Warning: failed to refresh typing heartbeat: ${redactTokenText(errMsg, token)}\n`,
      );
    }
  }

  stdout.write(outputLine);
  return 0;
}
