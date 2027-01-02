import fs from 'node:fs';
import path from 'node:path';
import type {
  AnswerCallbackQueryOptions,
  ApiRequestOptions,
  ChatAction,
  CoalescedBatch,
  DetectedChat,
  DownloadFileOptions,
  EditMessageReplyMarkupOptions,
  GetUpdatesOptions,
  IncomingMessage,
  ReplyContext,
  ReplyMediaType,
  SendComparisonOptions,
  SendComparisonResult,
  SendMediaGroupOptions,
  SendMediaOptions,
  SendMessageOptions,
  TelegramApiError,
  TelegramBotUser,
  TelegramClientOptions,
  TelegramFile,
  TelegramMessage,
  TelegramParseMode,
  TelegramSentMessage,
  TelegramUpdate,
  WaitForUpdatesOptions,
  WaitForUpdatesResult,
} from './types.js';

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
export const DEFAULT_WAIT_DEBOUNCE_MS = 2500;
export const DEFAULT_WAIT_MAX_WAIT_MS = 12000;
export const TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export const FATAL_TELEGRAM_CODES = new Set<number>([401, 404, 409]);

const SAFE_EXT_PATTERN = /^\.[a-z0-9]{1,10}$/i;

interface TelegramResponseEnvelope<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

function redactToken(text: unknown, token?: string): string {
  if (!text || !token) return String(text || '');
  return String(text).split(token).join('[REDACTED]');
}

function createApiError(
  message: string,
  {
    statusCode,
    telegramCode,
    token,
  }: { statusCode?: number; telegramCode?: number | undefined; token?: string } = {},
): TelegramApiError {
  const err = new Error(redactToken(message, token)) as TelegramApiError;
  if (statusCode !== undefined) err.statusCode = statusCode;
  if (telegramCode !== undefined) err.telegramCode = telegramCode;
  return err;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Returns true if an error represents a non-retryable Telegram API failure (401, 404, 409).
 */
export function isFatalTelegramError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const apiErr = err as TelegramApiError;
  return (
    (typeof apiErr.statusCode === 'number' && FATAL_TELEGRAM_CODES.has(apiErr.statusCode)) ||
    (typeof apiErr.telegramCode === 'number' && FATAL_TELEGRAM_CODES.has(apiErr.telegramCode))
  );
}

/**
 * Returns true if a Telegram update belongs to `chatId` (when provided) and contains actionable content.
 */
export function isRelevantUpdate(update: TelegramUpdate, chatId?: string | number): boolean {
  if (chatId === undefined) {
    return true;
  }

  const targetChatId = String(chatId);
  const cq = update.callback_query;
  if (cq && String(cq.message?.chat?.id) === targetChatId) {
    return true;
  }

  const msg = update.message;
  if (!msg || String(msg.chat?.id) !== targetChatId) {
    return false;
  }

  return Boolean(
    msg.text ||
    msg.caption ||
    (Array.isArray(msg.photo) && msg.photo.length > 0) ||
    msg.video ||
    msg.video_note ||
    msg.voice ||
    msg.audio ||
    msg.document?.mime_type?.startsWith('image/') ||
    msg.document?.mime_type?.startsWith('audio/') ||
    msg.document?.mime_type?.startsWith('video/'),
  );
}

/**
 * Extract structured reply context from an incoming Telegram message's `reply_to_message` and optional `quote`.
 */
export function extractReplyContext(msg: TelegramMessage): ReplyContext | undefined {
  const reply = msg.reply_to_message;
  if (!reply || typeof reply.message_id !== 'number') {
    return undefined;
  }

  const context: ReplyContext = {
    messageId: reply.message_id,
  };

  const from = reply.from?.username || reply.from?.first_name;
  if (from) {
    context.from = from;
  }

  if (typeof reply.date === 'number' && Number.isFinite(reply.date)) {
    context.date = new Date(reply.date * 1000).toISOString();
  }

  const text = reply.text || reply.caption;
  if (text) {
    context.text = text;
  }

  let mediaType: ReplyMediaType | undefined;
  if (Array.isArray(reply.photo) && reply.photo.length > 0) {
    mediaType = 'photo';
  } else if (reply.video || reply.video_note) {
    mediaType = 'video';
  } else if (reply.animation) {
    mediaType = 'animation';
  } else if (reply.voice) {
    mediaType = 'voice';
  } else if (reply.audio) {
    mediaType = 'audio';
  } else if (reply.document) {
    mediaType = 'document';
  }
  if (mediaType) {
    context.mediaType = mediaType;
  }

  const fileName =
    reply.document?.file_name ||
    reply.video?.file_name ||
    reply.audio?.file_name ||
    reply.animation?.file_name;
  if (fileName) {
    context.fileName = fileName;
  }

  const quote = msg.quote?.text;
  if (quote) {
    context.quote = quote;
  }

  return context;
}

function formatReplyTag(replyTo: ReplyContext): string {
  const rawSnippet = replyTo.quote || replyTo.text;
  const normalized = rawSnippet ? rawSnippet.replace(/\s+/g, ' ').trim() : '';
  const snippet = normalized.length > 60 ? `${normalized.slice(0, 60)}...` : normalized;

  const target = replyTo.fileName
    ? `#${replyTo.messageId} ${replyTo.fileName}`
    : !snippet && replyTo.mediaType
      ? `#${replyTo.messageId} ${replyTo.mediaType}`
      : `#${replyTo.messageId}`;

  return snippet ? `[reply to ${target}: "${snippet}"]` : `[reply to ${target}]`;
}

/**
 * Coalesce a chronological list of processed incoming events into a single summary batch.
 */
export function coalesceMessages(messages: IncomingMessage[]): CoalescedBatch {
  const list = Array.isArray(messages) ? [...messages] : [];
  if (list.length === 0) {
    return {
      count: 0,
      from: '',
      startedAt: null,
      endedAt: null,
      combinedText: '',
      photoPaths: [],
      voicePaths: [],
      videoPaths: [],
      callbackData: [],
      messages: [],
    };
  }

  let primaryFrom = '';
  const texts: string[] = [];
  const photoPaths: string[] = [];
  const voicePaths: string[] = [];
  const videoPaths: string[] = [];
  const callbackData: string[] = [];

  for (const item of list) {
    if (!primaryFrom && item.from) {
      primaryFrom = item.from;
    }

    if (item.type === 'callback') {
      if (item.callbackData) {
        callbackData.push(item.callbackData);
      }
      continue;
    }

    const hasText = typeof item.text === 'string' && item.text.trim().length > 0;
    if (hasText && item.text !== undefined) {
      texts.push(item.replyTo ? `${formatReplyTag(item.replyTo)} ${item.text}` : item.text);
    } else if (item.replyTo) {
      texts.push(formatReplyTag(item.replyTo));
    }
    if (item.photoPath) {
      photoPaths.push(item.photoPath);
    }
    if (item.voicePath) {
      voicePaths.push(item.voicePath);
    }
    if (item.videoPath) {
      videoPaths.push(item.videoPath);
    }
  }

  const first = list[0];
  const last = list[list.length - 1];

  return {
    count: list.length,
    from: primaryFrom || 'user',
    startedAt: first?.date ?? null,
    endedAt: last?.date ?? null,
    combinedText: texts.join('\n'),
    photoPaths,
    voicePaths,
    videoPaths,
    callbackData,
    messages: list,
  };
}

/**
 * Zero-dependency Telegram Bot API client using Node.js 20+ built-in fetch/FormData/Blob.
 */
export class TelegramClient {
  readonly token: string;
  readonly apiBase: string;
  private readonly _fetchImpl: typeof fetch | null;

  constructor(options: TelegramClientOptions) {
    const {
      token,
      apiBase = TELEGRAM_API_BASE,
      fetchImpl,
    } = options || ({} as TelegramClientOptions);
    if (!token || typeof token !== 'string') {
      throw new Error('TelegramClient requires a non-empty bot token.');
    }
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this._fetchImpl = fetchImpl || null;
  }

  private async _fetch(url: string, init?: RequestInit): Promise<Response> {
    const fn = this._fetchImpl || globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new Error('Global fetch is unavailable. Node.js 20+ is required.');
    }
    try {
      return await fn(url, init);
    } catch (err: unknown) {
      const errorObj = err as {
        message?: unknown;
        cause?: { message?: unknown };
        name?: string;
        code?: string;
      };
      const msg = redactToken(errorObj?.message || String(err), this.token);
      const causeMsg = errorObj?.cause
        ? redactToken(errorObj.cause?.message || String(errorObj.cause), this.token)
        : '';
      const wrapped = new Error(
        causeMsg && !msg.includes(causeMsg) ? `${msg}: ${causeMsg}` : msg,
      ) as TelegramApiError;
      if (errorObj?.name && errorObj.name !== 'Error') wrapped.name = errorObj.name;
      if (errorObj?.code) wrapped.code = errorObj.code;
      throw wrapped;
    }
  }

  /**
   * Call a Telegram Bot API JSON method.
   */
  async apiRequest<T = unknown>(
    method: string,
    body?: Record<string, unknown>,
    { signal }: ApiRequestOptions = {},
  ): Promise<T> {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    const init: RequestInit = {
      method: body ? 'POST' : 'GET',
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
      ...(signal ? { signal } : {}),
    };
    const res = await this._fetch(url, init);

    let data: TelegramResponseEnvelope<T>;
    try {
      data = (await res.json()) as TelegramResponseEnvelope<T>;
    } catch {
      throw createApiError(
        `Telegram ${method} failed with HTTP ${res.status} (invalid JSON response)`,
        { statusCode: res.status, token: this.token },
      );
    }

    if (!data?.ok) {
      throw createApiError(`Telegram ${method} failed: ${data?.description || res.status}`, {
        statusCode: res.status,
        telegramCode: typeof data?.error_code === 'number' ? data.error_code : undefined,
        token: this.token,
      });
    }
    return data.result as T;
  }

  /**
   * Call a Telegram Bot API multipart/form-data method.
   */
  async apiMultipart<T = unknown>(
    method: string,
    formData: FormData,
    { signal }: ApiRequestOptions = {},
  ): Promise<T> {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    const init: RequestInit = {
      method: 'POST',
      body: formData,
      ...(signal ? { signal } : {}),
    };
    const res = await this._fetch(url, init);

    let data: TelegramResponseEnvelope<T>;
    try {
      data = (await res.json()) as TelegramResponseEnvelope<T>;
    } catch {
      throw createApiError(
        `Telegram ${method} failed with HTTP ${res.status} (invalid JSON response)`,
        { statusCode: res.status, token: this.token },
      );
    }

    if (!data?.ok) {
      throw createApiError(`Telegram ${method} failed: ${data?.description || res.status}`, {
        statusCode: res.status,
        telegramCode: typeof data?.error_code === 'number' ? data.error_code : undefined,
        token: this.token,
      });
    }
    return data.result as T;
  }

  getMe(): Promise<TelegramBotUser> {
    return this.apiRequest<TelegramBotUser>('getMe');
  }

  getUpdates({ offset, timeout, allowedUpdates, signal }: GetUpdatesOptions = {}): Promise<
    TelegramUpdate[]
  > {
    const payload: Record<string, unknown> = {};
    if (offset !== undefined) payload.offset = offset;
    if (timeout !== undefined) payload.timeout = timeout;
    if (allowedUpdates !== undefined) payload.allowed_updates = allowedUpdates;
    return this.apiRequest<TelegramUpdate[]>(
      'getUpdates',
      Object.keys(payload).length > 0 ? payload : undefined,
      { signal },
    );
  }

  /**
   * Long-poll for incoming Telegram updates with an optional sliding debounce window
   * to coalesce rapid multi-message bursts before returning.
   */
  async waitForUpdates({
    offset = 0,
    chatId,
    timeoutMs,
    debounceMs = DEFAULT_WAIT_DEBOUNCE_MS,
    maxWaitMs = DEFAULT_WAIT_MAX_WAIT_MS,
    allowedUpdates = ['message', 'callback_query'],
    pollTimeoutSec = 50,
    onOffset,
    onError,
    stderr = process.stderr,
    now = () => Date.now(),
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: WaitForUpdatesOptions = {}): Promise<WaitForUpdatesResult> {
    if (!Number.isFinite(debounceMs) || debounceMs < 0) {
      throw new Error(`Invalid debounceMs (${debounceMs}): must be a non-negative finite number.`);
    }
    if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) {
      throw new Error(`Invalid maxWaitMs (${maxWaitMs}): must be a non-negative finite number.`);
    }
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new Error(`Invalid timeoutMs (${timeoutMs}): must be a positive finite number.`);
    }

    let currentOffset = offset;
    const deadline = timeoutMs !== undefined ? now() + timeoutMs : null;
    let consecutiveErrors = 0;
    const collected: TelegramUpdate[] = [];

    // Phase 1: Long-poll until at least one relevant update arrives
    while (collected.length === 0) {
      if (deadline !== null && now() >= deadline) {
        return { updates: [], nextOffset: currentOffset, timedOut: true };
      }

      const pollTimeout =
        deadline !== null
          ? Math.max(1, Math.min(pollTimeoutSec, Math.ceil((deadline - now()) / 1000)))
          : pollTimeoutSec;

      try {
        const signal =
          typeof AbortSignal?.timeout === 'function'
            ? AbortSignal.timeout((pollTimeout + 15) * 1000)
            : undefined;

        const updates = await this.getUpdates({
          offset: currentOffset,
          timeout: pollTimeout,
          allowedUpdates,
          signal,
        });
        consecutiveErrors = 0;

        const batch = Array.isArray(updates) ? updates : [];
        if (batch.length === 0) {
          continue;
        }

        const last = batch[batch.length - 1];
        if (last && typeof last.update_id === 'number') {
          currentOffset = last.update_id + 1;
        }

        const relevant = batch.filter((u) => isRelevantUpdate(u, chatId));
        if (relevant.length === 0) {
          onOffset?.(currentOffset);
          continue;
        }

        collected.push(...relevant);
      } catch (err: unknown) {
        if (isFatalTelegramError(err)) {
          throw err;
        }

        consecutiveErrors += 1;
        const backoffMs = Math.min(15000, 1000 * 2 ** (consecutiveErrors - 1));
        const remaining = deadline !== null ? deadline - now() : Number.POSITIVE_INFINITY;
        if (remaining <= 0 || backoffMs >= remaining) {
          return { updates: [], nextOffset: currentOffset, timedOut: true };
        }

        onError?.(err instanceof Error ? err : new Error(String(err)), backoffMs);
        await sleep(backoffMs);
      }
    }

    // Phase 2: Sliding debounce window after the first relevant message arrives
    if (debounceMs > 0 && maxWaitMs > 0) {
      const firstReceivedAt = now();
      let lastReceivedAt = firstReceivedAt;
      let debounceErrors = 0;
      let hasConfirmedPriorBatch = false;

      while (true) {
        const currentNow = now();
        const sinceLast = currentNow - lastReceivedAt;
        const sinceFirst = currentNow - firstReceivedAt;
        if (sinceLast >= debounceMs || sinceFirst >= maxWaitMs) {
          break;
        }

        let rem = Math.min(debounceMs - sinceLast, maxWaitMs - sinceFirst);
        if (deadline !== null) {
          const untilDeadline = deadline - currentNow;
          if (untilDeadline <= 0) {
            break;
          }
          rem = Math.min(rem, untilDeadline);
        }

        const pollTimeout = rem >= 1000 ? 1 : 0;
        const beforePoll = now();

        try {
          const signal =
            typeof AbortSignal?.timeout === 'function'
              ? AbortSignal.timeout((pollTimeout + 15) * 1000)
              : undefined;

          const updates = await this.getUpdates({
            offset: currentOffset,
            timeout: pollTimeout,
            allowedUpdates,
            signal,
          });
          hasConfirmedPriorBatch = true;
          debounceErrors = 0;

          const batch = Array.isArray(updates) ? updates : [];
          if (batch.length > 0) {
            const last = batch[batch.length - 1];
            if (last && typeof last.update_id === 'number') {
              currentOffset = last.update_id + 1;
            }

            const relevant = batch.filter((u) => isRelevantUpdate(u, chatId));
            if (relevant.length > 0) {
              collected.push(...relevant);
              lastReceivedAt = now();
            }
            continue;
          }

          const afterPoll = now();
          const remainingAfterPoll = Math.min(
            debounceMs - (afterPoll - lastReceivedAt),
            maxWaitMs - (afterPoll - firstReceivedAt),
            deadline !== null ? deadline - afterPoll : Number.POSITIVE_INFINITY,
          );
          if (remainingAfterPoll <= 0) {
            break;
          }

          if (pollTimeout === 0 || afterPoll - beforePoll <= 0) {
            await sleep(Math.min(250, remainingAfterPoll));
          }
        } catch (err: unknown) {
          if (isFatalTelegramError(err)) {
            if (hasConfirmedPriorBatch) {
              const safeMsg = redactToken(getErrorMessage(err), this.token);
              stderr?.write(
                `Warning: getUpdates failed during debounce (${safeMsg}); returning ${collected.length} already-confirmed update(s).\n`,
              );
              if (currentOffset > offset) {
                onOffset?.(currentOffset);
              }
              return { updates: collected, nextOffset: currentOffset, timedOut: false };
            }
            throw err;
          }

          debounceErrors += 1;
          const backoffMs = Math.min(15000, 1000 * 2 ** (debounceErrors - 1));
          const afterErr = now();
          const remainingAfterErr = Math.min(
            debounceMs - (afterErr - lastReceivedAt),
            maxWaitMs - (afterErr - firstReceivedAt),
            deadline !== null ? deadline - afterErr : Number.POSITIVE_INFINITY,
          );
          if (remainingAfterErr <= 0 || backoffMs >= remainingAfterErr) {
            break;
          }

          onError?.(err instanceof Error ? err : new Error(String(err)), backoffMs);
          await sleep(backoffMs);
        }
      }
    }

    onOffset?.(currentOffset);
    return { updates: collected, nextOffset: currentOffset, timedOut: false };
  }

  sendChatAction(
    chatId: string | number,
    action: ChatAction = 'typing',
    options: ApiRequestOptions = {},
  ): Promise<boolean> {
    return this.apiRequest<boolean>(
      'sendChatAction',
      {
        chat_id: chatId,
        action,
      },
      options,
    );
  }

  async sendMessage({
    chatId,
    text,
    parseMode,
    disableWebPagePreview = true,
    replyMarkup,
    fallbackOnParseError = true,
  }: SendMessageOptions): Promise<TelegramSentMessage> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: disableWebPagePreview,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };

    try {
      return await this.apiRequest<TelegramSentMessage>('sendMessage', payload);
    } catch (err: unknown) {
      if (fallbackOnParseError && parseMode && /parse entities/i.test(getErrorMessage(err))) {
        const retryPayload = { ...payload };
        delete retryPayload.parse_mode;
        return this.apiRequest<TelegramSentMessage>('sendMessage', retryPayload);
      }
      throw err;
    }
  }

  private async _sendMedia(
    method: 'sendPhoto' | 'sendDocument' | 'sendVideo',
    field: 'photo' | 'document' | 'video',
    {
      chatId,
      filePath,
      caption,
      parseMode,
      replyMarkup,
      fallbackOnParseError = true,
    }: SendMediaOptions,
  ): Promise<TelegramSentMessage> {
    const absPath = path.resolve(filePath);
    const buf = fs.readFileSync(absPath);
    const fileName = path.basename(absPath);

    const buildForm = (mode?: TelegramParseMode): FormData => {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append(field, new Blob([buf]), fileName);
      if (caption) form.append('caption', caption);
      if (mode && caption) form.append('parse_mode', mode);
      if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
      return form;
    };

    try {
      return await this.apiMultipart<TelegramSentMessage>(method, buildForm(parseMode));
    } catch (err: unknown) {
      if (fallbackOnParseError && parseMode && /parse entities/i.test(getErrorMessage(err))) {
        return this.apiMultipart<TelegramSentMessage>(method, buildForm(undefined));
      }
      throw err;
    }
  }

  sendPhoto(options: SendMediaOptions): Promise<TelegramSentMessage> {
    return this._sendMedia('sendPhoto', 'photo', options);
  }

  sendDocument(options: SendMediaOptions): Promise<TelegramSentMessage> {
    return this._sendMedia('sendDocument', 'document', options);
  }

  sendVideo(options: SendMediaOptions): Promise<TelegramSentMessage> {
    return this._sendMedia('sendVideo', 'video', options);
  }

  /**
   * Send a photo album via `sendMediaGroup`.
   */
  async sendMediaGroup({
    chatId,
    photos,
    fallbackOnParseError = true,
  }: SendMediaGroupOptions): Promise<TelegramSentMessage[]> {
    if (!Array.isArray(photos) || photos.length === 0) {
      throw new Error('sendMediaGroup requires at least one photo.');
    }

    const specs = photos.map((item) => {
      const spec = typeof item === 'string' ? { filePath: item } : item;
      const absPath = path.resolve(spec.filePath);
      return {
        ...spec,
        fileName: path.basename(absPath),
        buf: fs.readFileSync(absPath),
      };
    });

    const hasParseMode = specs.some((spec) => Boolean(spec.caption && spec.parseMode));

    const buildForm = (includeParseMode: boolean): FormData => {
      const form = new FormData();
      form.append('chat_id', String(chatId));

      const media = specs.map((spec, idx) => {
        const field = `photo${idx}`;
        form.append(field, new Blob([spec.buf]), spec.fileName);

        const entry: Record<string, string> = {
          type: 'photo',
          media: `attach://${field}`,
        };
        if (spec.caption) entry.caption = spec.caption;
        if (includeParseMode && spec.parseMode && spec.caption) {
          entry.parse_mode = spec.parseMode;
        }
        return entry;
      });

      form.append('media', JSON.stringify(media));
      return form;
    };

    try {
      return await this.apiMultipart<TelegramSentMessage[]>('sendMediaGroup', buildForm(true));
    } catch (err: unknown) {
      if (fallbackOnParseError && hasParseMode && /parse entities/i.test(getErrorMessage(err))) {
        return this.apiMultipart<TelegramSentMessage[]>('sendMediaGroup', buildForm(false));
      }
      throw err;
    }
  }

  /**
   * Send two photos side-by-side in a media group, followed by an optional caption/action message.
   */
  async sendComparison({
    chatId,
    leftPath,
    rightPath,
    caption,
    parseMode,
    replyMarkup,
    defaultCaption = 'Comparison',
  }: SendComparisonOptions): Promise<SendComparisonResult> {
    const mediaMessages = await this.sendMediaGroup({
      chatId,
      photos: [leftPath, rightPath],
    });

    let actionMessage: TelegramSentMessage | null = null;
    if (caption || replyMarkup) {
      actionMessage = await this.sendMessage({
        chatId,
        text: caption || defaultCaption,
        parseMode,
        replyMarkup,
      });
    }

    return { mediaMessages, actionMessage };
  }

  answerCallbackQuery({
    callbackQueryId,
    text,
    showAlert,
  }: AnswerCallbackQueryOptions): Promise<boolean> {
    const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text !== undefined) payload.text = text;
    if (showAlert !== undefined) payload.show_alert = showAlert;
    return this.apiRequest<boolean>('answerCallbackQuery', payload);
  }

  editMessageReplyMarkup({
    chatId,
    messageId,
    replyMarkup,
  }: EditMessageReplyMarkupOptions): Promise<unknown> {
    return this.apiRequest('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup,
    });
  }

  getFile(fileId: string): Promise<TelegramFile> {
    return this.apiRequest<TelegramFile>('getFile', { file_id: fileId });
  }

  /**
   * Resolve a Telegram `file_id` and download its binary payload into `destDir`.
   * Validates remote `file_path`, sanitizes filename/extension, and prevents path traversal.
   */
  async downloadFile({
    fileId,
    destDir,
    fileNamePrefix = 'tg_file',
    fallbackExt = '.bin',
  }: DownloadFileOptions): Promise<string> {
    const fileInfo = await this.getFile(fileId);
    const remotePath = fileInfo?.file_path;
    if (typeof remotePath !== 'string' || !remotePath) {
      throw new Error(`Telegram getFile returned no file_path for file_id=${fileId}`);
    }

    if (
      remotePath.startsWith('/') ||
      remotePath.startsWith('\\') ||
      remotePath.includes('\0') ||
      remotePath.split(/[\\/]/).includes('..')
    ) {
      throw new Error(`Unsafe Telegram file_path rejected: ${remotePath}`);
    }

    const safePrefix = path
      .basename(String(fileNamePrefix || 'tg_file'))
      .replace(/[^A-Za-z0-9._-]/g, '_');
    if (!safePrefix || safePrefix === '.' || safePrefix === '..') {
      throw new Error(`Unsafe fileNamePrefix rejected: ${fileNamePrefix}`);
    }

    const rawExt = path.extname(remotePath);
    const safeFallback = SAFE_EXT_PATTERN.test(fallbackExt) ? fallbackExt.toLowerCase() : '.bin';
    const ext = SAFE_EXT_PATTERN.test(rawExt) ? rawExt.toLowerCase() : safeFallback;

    const resolvedDestDir = path.resolve(destDir);
    const destPath = path.resolve(resolvedDestDir, `${safePrefix}${ext}`);
    if (!destPath.startsWith(resolvedDestDir + path.sep)) {
      throw new Error(`Download path escapes destination directory: ${destPath}`);
    }

    fs.mkdirSync(resolvedDestDir, { recursive: true });

    const downloadUrl = `${this.apiBase}/file/bot${this.token}/${remotePath}`;
    const res = await this._fetch(downloadUrl);
    if (!res.ok) {
      throw createApiError(`Telegram file download failed: HTTP ${res.status}`, {
        statusCode: res.status,
        token: this.token,
      });
    }

    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return destPath;
  }

  /**
   * Inspect recent bot updates to find the most recent chat ID.
   */
  async detectChatId(): Promise<DetectedChat | null> {
    const updates = await this.getUpdates();
    for (const u of [...updates].reverse()) {
      const msg = u.message || u.edited_message || u.channel_post || u.callback_query?.message;
      if (msg?.chat?.id !== undefined && msg?.chat?.id !== null) {
        const from =
          u.callback_query?.from?.username ||
          msg.from?.username ||
          msg.chat?.username ||
          msg.chat?.first_name ||
          'user';
        return { chatId: String(msg.chat.id), from };
      }
    }
    return null;
  }
}

/**
 * Factory helper for creating a TelegramClient instance.
 */
export function createTelegramClient(options: TelegramClientOptions): TelegramClient {
  return new TelegramClient(options);
}

/**
 * Standalone helper wrapping `client.waitForUpdates(options)`.
 */
export function waitForUpdates(
  client: TelegramClient,
  options?: WaitForUpdatesOptions,
): Promise<WaitForUpdatesResult> {
  return client.waitForUpdates(options);
}
