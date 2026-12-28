import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, resolveEnvPath, saveChatId } from './env.js';
import { createTelegramClient } from './telegram.js';
import { detectAudioMimeType, transcribeAudio } from './transcribe.js';

const pkgPath = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

export const DEFAULT_STATE_DIR = '.agy-telegram-bridge';
export const DEFAULT_CALLBACK_ACK_TEXT = 'Received ✅';
export const MAX_DRAIN_ITERATIONS = 50;

const FATAL_TELEGRAM_CODES = new Set([401, 404, 409]);

function isFatalTelegramError(err) {
  return (
    FATAL_TELEGRAM_CODES.has(err?.statusCode) ||
    FATAL_TELEGRAM_CODES.has(err?.telegramCode)
  );
}

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export function getHelpText() {
  return `agy-telegram-bridge v${pkg.version}
Zero-dependency two-way Telegram bridge CLI for AI coding agents.

Usage:
  agy-tg --check
  agy-tg --drain
  agy-tg --wait [--timeout <sec>] [--callback-ack-text <text>]
  agy-tg --text <message> [--html | --markdown] [buttons...]
  agy-tg --file <path> [--html | --markdown] [buttons...]
  agy-tg --photo <path> [--text <caption>] [--html | --markdown] [buttons...]
  agy-tg --document <path> [--text <caption>] [--html | --markdown] [buttons...]
  agy-tg --video <path> [--text <caption>] [--html | --markdown] [buttons...]
  agy-tg --compare <leftImg> <rightImg> [--text <caption>] [--html | --markdown] [buttons...]

Modes:
  --check                     Verify bot token and auto-detect TELEGRAM_CHAT_ID
  --drain                     Advance saved offset past pending updates
  --wait                      Long-poll until a reply, photo, voice note, or callback arrives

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

Options:
  --callback-ack-text <text>  Toast text sent on callback_query (default: "${DEFAULT_CALLBACK_ACK_TEXT}")
  --env-file <path>           Path to .env file (default: ./.env)
  --state-dir <path>          Directory for offset and inbox/ (default: ./${DEFAULT_STATE_DIR})
  --timeout <sec>             Max seconds to wait in --wait mode (default: wait indefinitely)
  -h, --help                  Show this help message
  -v, --version               Show version
`;
}

export function getVersion() {
  return pkg.version;
}

/**
 * Parse CLI arguments into a normalized options object.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    help: false,
    version: false,
    check: false,
    drain: false,
    wait: false,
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
  };

  const requireNext = (flag, idx, { rejectEmpty = false } = {}) => {
    if (idx + 1 >= argv.length) {
      throw new CliError(`Missing value for ${flag}`);
    }
    const val = argv[idx + 1];
    if (rejectEmpty && (!val || !val.trim())) {
      throw new CliError(`Empty value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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
        const left = argv[i + 1];
        const right = argv[i + 2];
        if (
          !left ||
          !left.trim() ||
          !right ||
          !right.trim() ||
          left.startsWith('--') ||
          right.startsWith('--')
        ) {
          throw new CliError('--compare requires two non-empty image paths: --compare <leftImg> <rightImg>');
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
        const seconds = Number(raw);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new CliError(`Invalid --timeout value "${raw}". Must be a positive number of seconds.`);
        }
        opts.timeout = seconds;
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

  const activeModes = [opts.check && '--check', opts.drain && '--drain', opts.wait && '--wait'].filter(Boolean);
  if (activeModes.length > 1) {
    throw new CliError(`Cannot combine modes: ${activeModes.join(', ')}`);
  }

  if (opts.html && opts.markdown) {
    throw new CliError('Cannot combine --html and --markdown.');
  }

  const mediaFlags = [
    opts.photo && '--photo',
    opts.document && '--document',
    opts.video && '--video',
    opts.compare && '--compare',
  ].filter(Boolean);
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

  if (activeModes.length === 0 && !hasSendPayload) {
    throw new CliError(
      'Provide a mode (--check, --drain, --wait) or content (--text, --file, --photo, --document, --video, --compare). Run with --help for usage.'
    );
  }

  return opts;
}

function normalizeButton(btn) {
  if (!btn || typeof btn !== 'object' || !btn.text) return null;
  if (btn.url) {
    return { text: String(btn.text), url: String(btn.url) };
  }
  if (btn.callback_data) {
    return { text: String(btn.text), callback_data: String(btn.callback_data) };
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
}) {
  if (buttonsFile) {
    const absPath = path.resolve(cwd, buttonsFile);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch (err) {
      throw new CliError(`Failed to read --buttons-file "${buttonsFile}": ${err.message}`);
    }

    if (!Array.isArray(raw) || raw.length === 0) {
      throw new CliError(`--buttons-file "${buttonsFile}" must contain a non-empty JSON array.`);
    }

    const rows = [];
    for (const item of raw) {
      if (Array.isArray(item)) {
        const row = item.map(normalizeButton).filter(Boolean);
        if (row.length > 0) rows.push(row);
      } else {
        const btn = normalizeButton(item);
        if (btn) rows.push([btn]);
      }
    }

    if (rows.length === 0) {
      throw new CliError(
        `--buttons-file "${buttonsFile}" contained no valid buttons (each button requires "text" and either "url" or "callback_data").`
      );
    }

    return { inline_keyboard: rows };
  }

  const rows = [];
  if (callbackText && callbackData) {
    rows.push([{ text: callbackText, callback_data: callbackData }]);
  }
  if (buttonText && buttonUrl) {
    rows.push([{ text: buttonText, url: buttonUrl }]);
  }

  return rows.length > 0 ? { inline_keyboard: rows } : null;
}

export function loadOffset(stateDir) {
  const offsetPath = path.join(stateDir, 'offset');
  if (!fs.existsSync(offsetPath)) return 0;
  const parsed = Number(fs.readFileSync(offsetPath, 'utf8').trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function saveOffset(stateDir, offset) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'offset'), `${offset}\n`, 'utf8');
}

/**
 * Process a batch of Telegram updates for a target chat ID.
 * Downloads incoming photos/voice notes, transcribes audio, and acknowledges callbacks.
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
}) {
  const events = [];
  let nextOffset = null;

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

      if (cq.message?.message_id) {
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
    let isVoice = false;
    let transcriptionProvider = '';

    const largestPhoto =
      Array.isArray(msg.photo) && msg.photo.length > 0
        ? msg.photo[msg.photo.length - 1]
        : null;

    if (largestPhoto?.file_id) {
      try {
        photoPath = await client.downloadFile({
          fileId: largestPhoto.file_id,
          destDir: inboxDir,
          fileNamePrefix: `tg_${u.update_id}`,
          fallbackExt: '.jpg',
        });
      } catch (err) {
        stderr?.write(
          `Warning: failed to download photo for update ${u.update_id}: ${err?.message || String(err)}\n`
        );
      }
    } else if (msg.document?.mime_type?.startsWith('image/') && msg.document.file_id) {
      try {
        photoPath = await client.downloadFile({
          fileId: msg.document.file_id,
          destDir: inboxDir,
          fileNamePrefix: `tg_${u.update_id}`,
          fallbackExt: '.jpg',
        });
      } catch (err) {
        stderr?.write(
          `Warning: failed to download image document for update ${u.update_id}: ${err?.message || String(err)}\n`
        );
      }
    }

    const audioObj =
      msg.voice ||
      msg.audio ||
      (msg.document?.mime_type?.startsWith('audio/') ? msg.document : null);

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
          audioObj.mime_type || detectAudioMimeType(voicePath, msg.voice ? 'audio/ogg' : 'audio/mpeg');
        const stt = await transcribeFn({
          filePath: voicePath,
          mimeType: detectedMime,
          env,
        });
        if (stt?.transcript) {
          text = text ? `${text}\n${stt.transcript}` : stt.transcript;
          transcriptionProvider = stt.provider || '';
        }
      } catch (err) {
        stderr?.write(
          `Warning: failed to download audio for update ${u.update_id}: ${err?.message || String(err)}\n`
        );
      }
    }

    if (text || photoPath || voicePath) {
      events.push({
        type: 'message',
        date: new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
        from: msg.from?.username || msg.from?.first_name || 'user',
        ...(isVoice ? { isVoice: true } : {}),
        ...(text ? { text } : {}),
        ...(photoPath ? { photoPath } : {}),
        ...(voicePath ? { voicePath } : {}),
        ...(transcriptionProvider ? { transcriptionProvider } : {}),
      });
    }
  }

  return { events, nextOffset };
}

/**
 * Execute the CLI command and return a process exit code.
 */
export async function runCli(
  argv,
  {
    cwd = process.cwd(),
    baseEnv = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl,
  } = {}
) {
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

  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new CliError('Missing TELEGRAM_BOT_TOKEN in environment or .env file.');
  }

  const client = createTelegramClient({ token, fetchImpl });

  if (opts.check) {
    const me = await client.getMe();
    stdout.write(`Bot: @${me.username} (${me.first_name})\n`);

    let chatId = env.TELEGRAM_CHAT_ID;
    if (chatId) {
      stdout.write(`Configured chat_id: ${chatId}\n`);
      return 0;
    }

    const detected = await client.detectChatId();
    if (detected) {
      chatId = detected.chatId;
      const saved = saveChatId(chatId, { envPath });
      stdout.write(
        `Detected${saved ? ' & saved' : ''} chat_id: ${chatId} (${detected.from})\n`
      );
    } else {
      stdout.write(
        `No chat_id yet. Send /start to https://t.me/${me.username} and re-run --check.\n`
      );
    }
    return 0;
  }

  if (opts.drain) {
    let currentOffset = loadOffset(stateDir);
    let totalDrained = 0;

    for (let i = 0; i < MAX_DRAIN_ITERATIONS; i += 1) {
      const updates = await client.getUpdates({ offset: currentOffset, timeout: 0 });
      if (!Array.isArray(updates) || updates.length === 0) {
        break;
      }
      totalDrained += updates.length;
      currentOffset = updates[updates.length - 1].update_id + 1;
      saveOffset(stateDir, currentOffset);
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

    let offset = loadOffset(stateDir);
    const deadline = opts.timeout ? Date.now() + opts.timeout * 1000 : null;
    let consecutiveErrors = 0;

    while (true) {
      if (deadline !== null && Date.now() >= deadline) {
        stderr.write(`Timed out after ${opts.timeout}s waiting for updates.\n`);
        return 124;
      }

      const pollTimeout =
        deadline !== null
          ? Math.max(1, Math.min(50, Math.ceil((deadline - Date.now()) / 1000)))
          : 50;

      try {
        const signal =
          typeof AbortSignal?.timeout === 'function'
            ? AbortSignal.timeout((pollTimeout + 15) * 1000)
            : undefined;

        const updates = await client.getUpdates({
          offset,
          timeout: pollTimeout,
          allowedUpdates: ['message', 'callback_query'],
          signal,
        });
        consecutiveErrors = 0;

        const { events, nextOffset } = await processUpdates({
          updates,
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

        if (nextOffset !== null) {
          offset = nextOffset;
        }

        if (events.length > 0) {
          stdout.write(`${JSON.stringify(events, null, 2)}\n`);
          return 0;
        }
      } catch (err) {
        if (isFatalTelegramError(err)) {
          throw err;
        }

        consecutiveErrors += 1;
        const backoffMs = Math.min(15000, 1000 * 2 ** (consecutiveErrors - 1));
        const remaining = deadline !== null ? deadline - Date.now() : backoffMs;
        if (remaining <= 0) {
          stderr.write(`Timed out after ${opts.timeout}s waiting for updates.\n`);
          return 124;
        }

        stderr.write(
          `Warning: getUpdates failed (${err?.message || String(err)}); retrying in ${Math.min(
            backoffMs,
            remaining
          )}ms...\n`
        );
        await new Promise((resolve) => setTimeout(resolve, Math.min(backoffMs, remaining)));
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

  const text =
    opts.text !== undefined
      ? opts.text
      : opts.file !== undefined
        ? fs.readFileSync(path.resolve(cwd, opts.file), 'utf8')
        : '';

  const parseMode = opts.html ? 'HTML' : opts.markdown ? 'MarkdownV2' : undefined;
  const replyMarkup = buildInlineKeyboard({
    buttonsFile: opts.buttonsFile,
    buttonText: opts.buttonText,
    buttonUrl: opts.buttonUrl,
    callbackText: opts.callbackText,
    callbackData: opts.callbackData,
    cwd,
  });

  if (opts.compare) {
    const [leftImg, rightImg] = opts.compare.map((p) => path.resolve(cwd, p));
    const { mediaMessages, actionMessage } = await client.sendComparison({
      chatId,
      leftPath: leftImg,
      rightPath: rightImg,
      caption: text || undefined,
      parseMode,
      replyMarkup,
    });
    const firstMsg = Array.isArray(mediaMessages) ? mediaMessages[0] : mediaMessages;
    if (actionMessage) {
      stdout.write(
        `Sent album=${firstMsg.message_id} + action_message_id=${actionMessage.message_id} to chat_id=${chatId}\n`
      );
    } else {
      stdout.write(`Sent album=${firstMsg.message_id} to chat_id=${chatId}\n`);
    }
    return 0;
  }

  let sent;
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

  stdout.write(`Sent message_id=${sent.message_id} to chat_id=${chatId}\n`);
  return 0;
}
