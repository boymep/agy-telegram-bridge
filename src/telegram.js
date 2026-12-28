import fs from 'node:fs';
import path from 'node:path';

export const TELEGRAM_API_BASE = 'https://api.telegram.org';

const SAFE_EXT_PATTERN = /^\.[a-z0-9]{1,10}$/i;

function redactToken(text, token) {
  if (!text || !token) return String(text || '');
  return String(text).split(token).join('[REDACTED]');
}

function createApiError(message, { statusCode, telegramCode, token } = {}) {
  const err = new Error(redactToken(message, token));
  if (statusCode !== undefined) err.statusCode = statusCode;
  if (telegramCode !== undefined) err.telegramCode = telegramCode;
  return err;
}

/**
 * Zero-dependency Telegram Bot API client using Node.js 20+ built-in fetch/FormData/Blob.
 */
export class TelegramClient {
  /**
   * @param {{ token: string, apiBase?: string, fetchImpl?: typeof fetch }} options
   */
  constructor({ token, apiBase = TELEGRAM_API_BASE, fetchImpl } = {}) {
    if (!token || typeof token !== 'string') {
      throw new Error('TelegramClient requires a non-empty bot token.');
    }
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this._fetchImpl = fetchImpl || null;
  }

  /**
   * @private
   */
  async _fetch(url, init) {
    const fn = this._fetchImpl || globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new Error('Global fetch is unavailable. Node.js 20+ is required.');
    }
    try {
      return await fn(url, init);
    } catch (err) {
      const msg = redactToken(err?.message || String(err), this.token);
      const causeMsg = err?.cause
        ? redactToken(err.cause?.message || String(err.cause), this.token)
        : '';
      const wrapped = new Error(causeMsg && !msg.includes(causeMsg) ? `${msg}: ${causeMsg}` : msg);
      if (err?.name && err.name !== 'Error') wrapped.name = err.name;
      if (err?.code) wrapped.code = err.code;
      throw wrapped;
    }
  }

  /**
   * Call a Telegram Bot API JSON method.
   *
   * @param {string} method
   * @param {Record<string, unknown>} [body]
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  async apiRequest(method, body, { signal } = {}) {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    const res = await this._fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      ...(signal ? { signal } : {}),
    });

    let data;
    try {
      data = await res.json();
    } catch {
      throw createApiError(
        `Telegram ${method} failed with HTTP ${res.status} (invalid JSON response)`,
        { statusCode: res.status, token: this.token }
      );
    }

    if (!data?.ok) {
      throw createApiError(`Telegram ${method} failed: ${data?.description || res.status}`, {
        statusCode: res.status,
        telegramCode: typeof data?.error_code === 'number' ? data.error_code : undefined,
        token: this.token,
      });
    }
    return data.result;
  }

  /**
   * Call a Telegram Bot API multipart/form-data method.
   *
   * @param {string} method
   * @param {FormData} formData
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  async apiMultipart(method, formData, { signal } = {}) {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    const res = await this._fetch(url, {
      method: 'POST',
      body: formData,
      ...(signal ? { signal } : {}),
    });

    let data;
    try {
      data = await res.json();
    } catch {
      throw createApiError(
        `Telegram ${method} failed with HTTP ${res.status} (invalid JSON response)`,
        { statusCode: res.status, token: this.token }
      );
    }

    if (!data?.ok) {
      throw createApiError(`Telegram ${method} failed: ${data?.description || res.status}`, {
        statusCode: res.status,
        telegramCode: typeof data?.error_code === 'number' ? data.error_code : undefined,
        token: this.token,
      });
    }
    return data.result;
  }

  getMe() {
    return this.apiRequest('getMe');
  }

  getUpdates({ offset, timeout, allowedUpdates, signal } = {}) {
    const payload = {};
    if (offset !== undefined) payload.offset = offset;
    if (timeout !== undefined) payload.timeout = timeout;
    if (allowedUpdates !== undefined) payload.allowed_updates = allowedUpdates;
    return this.apiRequest(
      'getUpdates',
      Object.keys(payload).length > 0 ? payload : undefined,
      { signal }
    );
  }

  async sendMessage({
    chatId,
    text,
    parseMode,
    disableWebPagePreview = true,
    replyMarkup,
    fallbackOnParseError = true,
  }) {
    const payload = {
      chat_id: chatId,
      text,
      disable_web_page_preview: disableWebPagePreview,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };

    try {
      return await this.apiRequest('sendMessage', payload);
    } catch (err) {
      if (fallbackOnParseError && parseMode && /parse entities/i.test(err.message)) {
        const retryPayload = { ...payload };
        delete retryPayload.parse_mode;
        return this.apiRequest('sendMessage', retryPayload);
      }
      throw err;
    }
  }

  /**
   * @private
   */
  async _sendMedia(
    method,
    field,
    { chatId, filePath, caption, parseMode, replyMarkup, fallbackOnParseError = true }
  ) {
    const absPath = path.resolve(filePath);
    const buf = fs.readFileSync(absPath);
    const fileName = path.basename(absPath);

    const buildForm = (mode) => {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append(field, new Blob([buf]), fileName);
      if (caption) form.append('caption', caption);
      if (mode && caption) form.append('parse_mode', mode);
      if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
      return form;
    };

    try {
      return await this.apiMultipart(method, buildForm(parseMode));
    } catch (err) {
      if (fallbackOnParseError && parseMode && /parse entities/i.test(err.message)) {
        return this.apiMultipart(method, buildForm(undefined));
      }
      throw err;
    }
  }

  sendPhoto(options) {
    return this._sendMedia('sendPhoto', 'photo', options);
  }

  sendDocument(options) {
    return this._sendMedia('sendDocument', 'document', options);
  }

  sendVideo(options) {
    return this._sendMedia('sendVideo', 'video', options);
  }

  /**
   * Send a photo album via `sendMediaGroup`.
   *
   * @param {{
   *   chatId: string | number,
   *   photos: Array<string | { filePath: string, caption?: string, parseMode?: string }>,
   *   fallbackOnParseError?: boolean
   * }} options
   */
  async sendMediaGroup({ chatId, photos, fallbackOnParseError = true }) {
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

    const buildForm = (includeParseMode) => {
      const form = new FormData();
      form.append('chat_id', String(chatId));

      const media = specs.map((spec, idx) => {
        const field = `photo${idx}`;
        form.append(field, new Blob([spec.buf]), spec.fileName);

        const entry = {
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
      return await this.apiMultipart('sendMediaGroup', buildForm(true));
    } catch (err) {
      if (fallbackOnParseError && hasParseMode && /parse entities/i.test(err.message)) {
        return this.apiMultipart('sendMediaGroup', buildForm(false));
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
  }) {
    const mediaMessages = await this.sendMediaGroup({
      chatId,
      photos: [leftPath, rightPath],
    });

    let actionMessage = null;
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

  answerCallbackQuery({ callbackQueryId, text, showAlert } = {}) {
    const payload = { callback_query_id: callbackQueryId };
    if (text !== undefined) payload.text = text;
    if (showAlert !== undefined) payload.show_alert = showAlert;
    return this.apiRequest('answerCallbackQuery', payload);
  }

  editMessageReplyMarkup({ chatId, messageId, replyMarkup } = {}) {
    return this.apiRequest('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup,
    });
  }

  getFile(fileId) {
    return this.apiRequest('getFile', { file_id: fileId });
  }

  /**
   * Resolve a Telegram `file_id` and download its binary payload into `destDir`.
   * Validates remote `file_path`, sanitizes filename/extension, and prevents path traversal.
   *
   * @param {{ fileId: string, destDir: string, fileNamePrefix?: string, fallbackExt?: string }} options
   * @returns {Promise<string>} Absolute path to the downloaded file.
   */
  async downloadFile({ fileId, destDir, fileNamePrefix = 'tg_file', fallbackExt = '.bin' }) {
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

    const safePrefix = path.basename(String(fileNamePrefix || 'tg_file')).replace(
      /[^A-Za-z0-9._-]/g,
      '_'
    );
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
   *
   * @returns {Promise<{ chatId: string, from: string } | null>}
   */
  async detectChatId() {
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
 *
 * @param {{ token: string, apiBase?: string, fetchImpl?: typeof fetch }} options
 * @returns {TelegramClient}
 */
export function createTelegramClient(options) {
  return new TelegramClient(options);
}
