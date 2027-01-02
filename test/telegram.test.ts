import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  coalesceMessages,
  createTelegramClient,
  extractReplyContext,
  waitForUpdates,
} from '../src/telegram.js';
import { CliError, EXIT_CODE_NEW_INBOX, loadOffset, processUpdates, runCli } from '../src/cli.js';
import type {
  CoalescedBatch,
  IncomingMessage,
  TelegramApiError,
  TelegramUpdate,
} from '../src/types.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-api-'));
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TelegramClient', () => {
  it('sendChatAction posts chat_id and action (defaulting to typing) and forwards AbortSignal', async () => {
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      signal: AbortSignal | null | undefined;
    }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        signal: init?.signal,
      });
      return jsonResponse({ ok: true, result: true });
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN' });
    const ac = new AbortController();
    assert.equal(await client.sendChatAction('42000'), true);
    assert.equal(
      await client.sendChatAction(42000, 'upload_document', { signal: ac.signal }),
      true,
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://api.telegram.org/botTEST_TOKEN/sendChatAction');
    assert.deepEqual(calls[0]?.body, { chat_id: '42000', action: 'typing' });
    assert.deepEqual(calls[1]?.body, { chat_id: 42000, action: 'upload_document' });
    assert.equal(calls[1]?.signal, ac.signal);
  });

  it('sendMessage posts JSON payload and retries without parse_mode on entity parse errors', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });

      if (calls.length === 1) {
        return jsonResponse({ ok: false, description: "Bad Request: can't parse entities" }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: 101 } });
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN' });
    const result = await client.sendMessage({
      chatId: '42000',
      text: '<b>Broken HTML',
      parseMode: 'HTML',
    });

    assert.equal(result.message_id, 101);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://api.telegram.org/botTEST_TOKEN/sendMessage');
    assert.equal(calls[0]?.body.parse_mode, 'HTML');
    assert.equal(calls[1]?.body.parse_mode, undefined);
    assert.equal(calls[1]?.body.text, '<b>Broken HTML');
  });

  it('sendPhoto uploads multipart FormData with caption and reply_markup', async () => {
    const dir = makeTempDir();
    try {
      const imgPath = path.join(dir, 'sample.jpg');
      fs.writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      let capturedUrl = '';
      let capturedForm: FormData | undefined;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedForm = init?.body as FormData;
        return jsonResponse({ ok: true, result: { message_id: 202 } });
      }) as typeof fetch;

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const result = await client.sendPhoto({
        chatId: '42000',
        filePath: imgPath,
        caption: 'Build preview',
        parseMode: 'HTML',
        replyMarkup: { inline_keyboard: [[{ text: 'Approve', callback_data: 'ok' }]] },
      });

      assert.equal(result.message_id, 202);
      assert.equal(capturedUrl, 'https://api.telegram.org/botTEST_TOKEN/sendPhoto');
      assert.ok(capturedForm instanceof FormData);
      assert.equal(capturedForm.get('chat_id'), '42000');
      assert.equal(capturedForm.get('caption'), 'Build preview');
      assert.equal(capturedForm.get('parse_mode'), 'HTML');
      assert.ok(capturedForm.get('photo') instanceof Blob);
      assert.deepEqual(JSON.parse(String(capturedForm.get('reply_markup'))), {
        inline_keyboard: [[{ text: 'Approve', callback_data: 'ok' }]],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sendComparison sends a 2-photo sendMediaGroup followed by an action message', async () => {
    const dir = makeTempDir();
    try {
      const leftImg = path.join(dir, 'before.png');
      const rightImg = path.join(dir, 'after.png');
      fs.writeFileSync(leftImg, Buffer.from('left-bytes'));
      fs.writeFileSync(rightImg, Buffer.from('right-bytes'));

      const calls: Array<{ url: string; body: BodyInit | null | undefined }> = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        calls.push({ url: urlStr, body: init?.body });
        if (urlStr.endsWith('/sendMediaGroup')) {
          return jsonResponse({
            ok: true,
            result: [{ message_id: 301 }, { message_id: 302 }],
          });
        }
        if (urlStr.endsWith('/sendMessage')) {
          return jsonResponse({
            ok: true,
            result: { message_id: 303 },
          });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch;

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const res = await client.sendComparison({
        chatId: '42000',
        leftPath: leftImg,
        rightPath: rightImg,
        caption: 'Before vs After',
        replyMarkup: { inline_keyboard: [[{ text: 'Keep After', callback_data: 'keep:after' }]] },
      });

      assert.equal(calls.length, 2);
      assert.ok(calls[0]?.url.endsWith('/sendMediaGroup'));
      const form = calls[0]?.body;
      assert.ok(form instanceof FormData);
      const media = JSON.parse(String(form.get('media')));
      assert.deepEqual(media, [
        { type: 'photo', media: 'attach://photo0' },
        { type: 'photo', media: 'attach://photo1' },
      ]);
      assert.ok(form.get('photo0') instanceof Blob);
      assert.ok(form.get('photo1') instanceof Blob);

      assert.ok(calls[1]?.url.endsWith('/sendMessage'));
      const msgBody = JSON.parse(String(calls[1]?.body)) as { text: string };
      assert.equal(msgBody.text, 'Before vs After');
      assert.equal(res.mediaMessages[0]?.message_id, 301);
      assert.equal(res.actionMessage?.message_id, 303);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('processUpdates (getUpdates handling)', () => {
  it('handles text, photo download, voice download + transcription, and callback ack + markup clear', async () => {
    const dir = makeTempDir();
    const inboxDir = path.join(dir, 'inbox');
    try {
      const apiCalls: Array<{ url: string; body: Record<string, unknown> | undefined }> = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        apiCalls.push({ url: urlStr, body });

        if (urlStr.endsWith('/getFile')) {
          if (body?.file_id === 'photo_big') {
            return jsonResponse({ ok: true, result: { file_path: 'photos/pic.jpg' } });
          }
          if (body?.file_id === 'voice_note_1') {
            return jsonResponse({ ok: true, result: { file_path: 'voice/note.ogg' } });
          }
        }
        if (urlStr.endsWith('/file/botTEST_TOKEN/photos/pic.jpg')) {
          return new Response(Buffer.from('fake-jpeg-data'), { status: 200 });
        }
        if (urlStr.endsWith('/file/botTEST_TOKEN/voice/note.ogg')) {
          return new Response(Buffer.from('fake-ogg-data'), { status: 200 });
        }
        if (urlStr.endsWith('/answerCallbackQuery') || urlStr.endsWith('/editMessageReplyMarkup')) {
          return jsonResponse({ ok: true, result: true });
        }
        throw new Error(`Unexpected fetch URL: ${urlStr}`);
      }) as typeof fetch;

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const updates: TelegramUpdate[] = [
        // Ignored message from another chat
        {
          update_id: 10,
          message: {
            date: 1700000000,
            chat: { id: 99999 },
            from: { username: 'stranger' },
            text: 'should be ignored',
          },
        },
        // Plain text message
        {
          update_id: 11,
          message: {
            date: 1700000010,
            chat: { id: 42000 },
            from: { username: 'developer' },
            text: 'Looks good, ship it',
          },
        },
        // Photo message (picks largest size)
        {
          update_id: 12,
          message: {
            date: 1700000020,
            chat: { id: 42000 },
            from: { first_name: 'Dev' },
            caption: 'Screenshot attached',
            photo: [
              { file_id: 'photo_small', width: 90 },
              { file_id: 'photo_big', width: 1280 },
            ],
          },
        },
        // Voice message with transcription
        {
          update_id: 13,
          message: {
            date: 1700000030,
            chat: { id: 42000 },
            from: { username: 'developer' },
            voice: { file_id: 'voice_note_1', mime_type: 'audio/ogg' },
          },
        },
        // Callback query
        {
          update_id: 14,
          callback_query: {
            id: 'cbq_123',
            from: { username: 'developer' },
            data: 'approve:build-7',
            message: {
              message_id: 555,
              chat: { id: 42000 },
            },
          },
        },
      ];

      const trackedOffsets: number[] = [];
      const { events, nextOffset } = await processUpdates({
        updates,
        chatId: '42000',
        client,
        inboxDir,
        callbackAckText: 'Received ✅',
        onOffset: (n) => trackedOffsets.push(n),
        transcribeFn: async ({ filePath, mimeType }) => {
          assert.equal(mimeType, 'audio/ogg');
          assert.ok(fs.existsSync(filePath));
          return { transcript: 'Please update the README too', provider: 'gemini' };
        },
      });

      assert.equal(nextOffset, 15);
      assert.deepEqual(trackedOffsets, [11, 12, 13, 14, 15]);
      assert.equal(events.length, 4);

      const ev0 = events[0];
      assert.ok(ev0 && ev0.type === 'message');
      assert.equal(ev0.text, 'Looks good, ship it');
      assert.equal(ev0.from, 'developer');

      const ev1 = events[1];
      assert.ok(ev1 && ev1.type === 'message');
      assert.equal(ev1.text, 'Screenshot attached');
      assert.equal(ev1.photoPath, path.join(inboxDir, 'tg_12.jpg'));
      assert.equal(fs.readFileSync(ev1.photoPath ?? '', 'utf8'), 'fake-jpeg-data');

      const ev2 = events[2];
      assert.ok(ev2 && ev2.type === 'message');
      assert.equal(ev2.isVoice, true);
      assert.equal(ev2.text, 'Please update the README too');
      assert.equal(ev2.transcriptionProvider, 'gemini');
      assert.equal(ev2.voicePath, path.join(inboxDir, 'tg_13.ogg'));
      assert.equal(fs.readFileSync(ev2.voicePath ?? '', 'utf8'), 'fake-ogg-data');

      const ev3 = events[3];
      assert.ok(ev3 && ev3.type === 'callback');
      assert.equal(ev3.callbackData, 'approve:build-7');
      assert.equal(ev3.messageId, 555);

      const ackCall = apiCalls.find((c) => c.url.endsWith('/answerCallbackQuery'));
      assert.deepEqual(ackCall?.body, {
        callback_query_id: 'cbq_123',
        text: 'Received ✅',
      });

      const editMarkupCall = apiCalls.find((c) => c.url.endsWith('/editMessageReplyMarkup'));
      assert.deepEqual(editMarkupCall?.body, {
        chat_id: '42000',
        message_id: 555,
        reply_markup: { inline_keyboard: [] },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs concise warnings to stderr when photo or audio downloads fail', async () => {
    const dir = makeTempDir();
    try {
      globalThis.fetch = (async () =>
        jsonResponse(
          { ok: false, description: 'File too big', error_code: 400 },
          400,
        )) as typeof fetch;
      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const stderrChunks: string[] = [];
      const stderr = { write: (s: string) => stderrChunks.push(s) };

      await processUpdates({
        updates: [
          {
            update_id: 21,
            message: {
              date: 1700000100,
              chat: { id: 42000 },
              photo: [{ file_id: 'big_photo' }],
            },
          },
          {
            update_id: 22,
            message: {
              date: 1700000101,
              chat: { id: 42000 },
              voice: { file_id: 'big_voice' },
            },
          },
        ],
        chatId: '42000',
        client,
        inboxDir: path.join(dir, 'inbox'),
        stderr,
      });

      const errOutput = stderrChunks.join('');
      assert.match(errOutput, /failed to download photo for update 21/);
      assert.match(errOutput, /failed to download audio for update 22/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts messageId and replyTo context for text, document/video caption, and quoted replies', async () => {
    const dir = makeTempDir();
    try {
      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const updates: TelegramUpdate[] = [
        // Reply to a plain text message
        {
          update_id: 31,
          message: {
            message_id: 701,
            date: 1700000200,
            chat: { id: 42000 },
            from: { username: 'developer' },
            text: 'Agreed, let us ship this',
            reply_to_message: {
              message_id: 680,
              date: 1700000100,
              from: { username: 'bot_helper', first_name: 'Helper' },
              text: 'Ready to deploy build #42 to production?',
            },
          },
        },
        // Reply to a document (video file) with caption and file_name
        {
          update_id: 32,
          message: {
            message_id: 702,
            date: 1700000210,
            chat: { id: 42000 },
            from: { username: 'developer' },
            text: 'Trim the last 3 seconds',
            reply_to_message: {
              message_id: 684,
              date: 1700000150,
              from: { first_name: 'RenderBot' },
              caption: 'Exported cut v2',
              document: {
                file_id: 'doc_video_105',
                file_name: 'reel_105.mp4',
                mime_type: 'video/mp4',
              },
            },
          },
        },
        // Reply with a highlighted Telegram partial quote
        {
          update_id: 33,
          message: {
            message_id: 703,
            date: 1700000220,
            chat: { id: 42000 },
            from: { username: 'developer' },
            text: 'Use 3000ms here instead',
            reply_to_message: {
              message_id: 690,
              date: 1700000180,
              from: { username: 'bot_helper' },
              text: 'Default debounce is 2500ms and max-wait is 12000ms.',
            },
            quote: {
              text: 'debounce is 2500ms',
            },
          },
        },
      ];

      const { events } = await processUpdates({
        updates,
        chatId: '42000',
        client,
        inboxDir: path.join(dir, 'inbox'),
      });

      assert.equal(events.length, 3);

      const ev0 = events[0];
      assert.ok(ev0 && ev0.type === 'message');
      assert.equal(ev0.messageId, 701);
      assert.deepEqual(ev0.replyTo, {
        messageId: 680,
        from: 'bot_helper',
        date: new Date(1700000100 * 1000).toISOString(),
        text: 'Ready to deploy build #42 to production?',
      });

      const ev1 = events[1];
      assert.ok(ev1 && ev1.type === 'message');
      assert.equal(ev1.messageId, 702);
      assert.deepEqual(ev1.replyTo, {
        messageId: 684,
        from: 'RenderBot',
        date: new Date(1700000150 * 1000).toISOString(),
        text: 'Exported cut v2',
        mediaType: 'document',
        fileName: 'reel_105.mp4',
      });

      const ev2 = events[2];
      assert.ok(ev2 && ev2.type === 'message');
      assert.equal(ev2.messageId, 703);
      assert.deepEqual(ev2.replyTo, {
        messageId: 690,
        from: 'bot_helper',
        date: new Date(1700000180 * 1000).toISOString(),
        text: 'Default debounce is 2500ms and max-wait is 12000ms.',
        quote: 'debounce is 2500ms',
      });

      // Verify extractReplyContext covers video, photo, voice, audio, animation, and non-reply messages
      assert.equal(extractReplyContext({ message_id: 1, text: 'no reply' }), undefined);
      assert.deepEqual(
        extractReplyContext({
          reply_to_message: {
            message_id: 10,
            video: { file_id: 'v1', file_name: 'demo.mp4', mime_type: 'video/mp4' },
          },
        }),
        { messageId: 10, mediaType: 'video', fileName: 'demo.mp4' },
      );
      assert.deepEqual(
        extractReplyContext({
          reply_to_message: {
            message_id: 11,
            animation: { file_id: 'a1', file_name: 'loop.gif' },
            document: { file_id: 'a1', file_name: 'loop.gif' },
          },
        }),
        { messageId: 11, mediaType: 'animation', fileName: 'loop.gif' },
      );
      assert.deepEqual(
        extractReplyContext({
          reply_to_message: {
            message_id: 12,
            photo: [{ file_id: 'p1' }],
          },
        }),
        { messageId: 12, mediaType: 'photo' },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('TelegramClient security & resilience', () => {
  it('redacts bot token from fetch network errors and exposes statusCode/telegramCode on API errors', async () => {
    const secretToken = 'SECRET_BOT_TOKEN_XYZ';
    globalThis.fetch = (async (url: string | URL | Request) => {
      const cause = new Error(`connect failed to ${String(url)}`);
      const err = new Error(`fetch failed for ${String(url)}`, { cause });
      throw err;
    }) as typeof fetch;

    const client = createTelegramClient({ token: secretToken });
    await assert.rejects(
      () => client.getMe(),
      (err: Error) => {
        assert.equal(err.message.includes(secretToken), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    globalThis.fetch = (async () =>
      jsonResponse(
        { ok: false, error_code: 401, description: 'Unauthorized' },
        401,
      )) as typeof fetch;

    await assert.rejects(
      () => client.getMe(),
      (err: TelegramApiError) => {
        assert.equal(err.statusCode, 401);
        assert.equal(err.telegramCode, 401);
        return true;
      },
    );
  });

  it('guards downloadFile against path traversal and sanitizes extensions', async () => {
    const dir = makeTempDir();
    try {
      const client = createTelegramClient({ token: 'TEST_TOKEN' });

      for (const badPath of ['../etc/passwd', '/etc/passwd', 'photos/../../escape.jpg']) {
        globalThis.fetch = (async () =>
          jsonResponse({ ok: true, result: { file_path: badPath } })) as typeof fetch;
        await assert.rejects(
          () => client.downloadFile({ fileId: 'f1', destDir: dir, fileNamePrefix: 'tg_1' }),
          /Unsafe Telegram file_path/,
        );
      }

      // Unsafe extension falls back to safe fallbackExt, and prefix traversal is stripped via basename
      globalThis.fetch = (async (url: string | URL | Request) => {
        if (String(url).endsWith('/getFile')) {
          return jsonResponse({ ok: true, result: { file_path: 'photos/file.bad$ext!' } });
        }
        return new Response(Buffer.from('ok-data'), { status: 200 });
      }) as typeof fetch;

      const saved = await client.downloadFile({
        fileId: 'f2',
        destDir: dir,
        fileNamePrefix: '../../evil_prefix',
        fallbackExt: '.jpg',
      });

      assert.equal(path.dirname(saved), path.resolve(dir));
      assert.equal(path.basename(saved), 'evil_prefix.jpg');
      assert.equal(fs.readFileSync(saved, 'utf8'), 'ok-data');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sendMediaGroup retries without parse_mode on entity parse errors', async () => {
    const dir = makeTempDir();
    try {
      const img = path.join(dir, 'one.png');
      fs.writeFileSync(img, Buffer.from('png-bytes'));

      const mediaPayloads: Array<Array<{ parse_mode?: string }>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const form = init?.body as FormData;
        const media = JSON.parse(String(form.get('media'))) as Array<{ parse_mode?: string }>;
        mediaPayloads.push(media);
        if (mediaPayloads.length === 1) {
          return jsonResponse({ ok: false, description: "Bad Request: can't parse entities" }, 400);
        }
        return jsonResponse({ ok: true, result: [{ message_id: 700 }] });
      }) as typeof fetch;

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const res = await client.sendMediaGroup({
        chatId: '42000',
        photos: [{ filePath: img, caption: '<b>Unclosed', parseMode: 'HTML' }],
      });

      assert.equal(res[0]?.message_id, 700);
      assert.equal(mediaPayloads.length, 2);
      assert.equal(mediaPayloads[0]?.[0]?.parse_mode, 'HTML');
      assert.equal(mediaPayloads[1]?.[0]?.parse_mode, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('coalesceMessages', () => {
  it('returns an empty CoalescedBatch for an empty array', () => {
    assert.deepEqual(coalesceMessages([]), {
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
    });
  });

  it('coalesces mixed text, photo, voice, and callback events in chronological order', () => {
    const events: IncomingMessage[] = [
      {
        type: 'message',
        date: '2026-01-15T10:00:00.000Z',
        from: 'maintainer',
        text: 'First thought',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:01.000Z',
        from: 'maintainer',
        text: 'Also check this screenshot',
        photoPath: '/tmp/inbox/tg_2.jpg',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:02.000Z',
        from: 'maintainer',
        isVoice: true,
        text: 'And rename the button',
        voicePath: '/tmp/inbox/tg_3.ogg',
        transcriptionProvider: 'gemini',
      },
      {
        type: 'callback',
        date: '2026-01-15T10:00:03.000Z',
        from: 'maintainer',
        callbackData: 'ui:revise',
        messageId: 400,
      },
    ];

    const batch = coalesceMessages(events);
    assert.equal(batch.count, 4);
    assert.equal(batch.from, 'maintainer');
    assert.equal(batch.startedAt, '2026-01-15T10:00:00.000Z');
    assert.equal(batch.endedAt, '2026-01-15T10:00:03.000Z');
    assert.equal(
      batch.combinedText,
      'First thought\nAlso check this screenshot\nAnd rename the button',
    );
    assert.deepEqual(batch.photoPaths, ['/tmp/inbox/tg_2.jpg']);
    assert.deepEqual(batch.voicePaths, ['/tmp/inbox/tg_3.ogg']);
    assert.deepEqual(batch.callbackData, ['ui:revise']);
    assert.deepEqual(batch.messages, events);
  });

  it('prefixes compact reply annotations in combinedText while preserving replyTo and keeping non-reply lines unchanged', () => {
    const longOriginal =
      'This is a very long previous message that definitely exceeds sixty characters in total length.';
    const events: IncomingMessage[] = [
      {
        type: 'message',
        date: '2026-01-15T10:00:00.000Z',
        from: 'maintainer',
        messageId: 700,
        text: 'Normal follow-up without reply',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:01.000Z',
        from: 'maintainer',
        messageId: 701,
        text: 'Use this cut',
        replyTo: {
          messageId: 684,
          mediaType: 'document',
          fileName: 'reel_105.mp4',
        },
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:02.000Z',
        from: 'maintainer',
        messageId: 702,
        text: 'Please shorten it',
        replyTo: {
          messageId: 685,
          text: longOriginal,
        },
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:03.000Z',
        from: 'maintainer',
        messageId: 703,
        text: 'Change to 3000ms',
        replyTo: {
          messageId: 690,
          text: 'Default debounce is 2500ms and max-wait is 12000ms.',
          quote: 'debounce is 2500ms',
        },
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:04.000Z',
        from: 'maintainer',
        messageId: 704,
        photoPath: '/tmp/inbox/tg_704.jpg',
        replyTo: {
          messageId: 691,
          mediaType: 'photo',
        },
      },
    ];

    const batch = coalesceMessages(events);
    assert.equal(batch.count, 5);
    assert.deepEqual(batch.messages, events);
    assert.deepEqual(batch.photoPaths, ['/tmp/inbox/tg_704.jpg']);
    assert.equal(
      batch.combinedText,
      [
        'Normal follow-up without reply',
        '[reply to #684 reel_105.mp4] Use this cut',
        `[reply to #685: "${longOriginal.slice(0, 60)}..."] Please shorten it`,
        '[reply to #690: "debounce is 2500ms"] Change to 3000ms',
        '[reply to #691 photo]',
      ].join('\n'),
    );
  });
});

describe('waitForUpdates (sliding debounce & burst coalescing)', () => {
  it('coalesces a multi-message burst using sliding debounce and advances offset without duplicates', async () => {
    let clock = 1000;
    const sleepCalls: number[] = [];
    const pollLog: Array<{ offset: number | undefined; timeout: number | undefined; t: number }> =
      [];

    // Schedule:
    // t=1000: msg 1 arrives (update_id 10) -> starts debounce window (first=1000, last=1000)
    // t=2000 (poll timeout=1): msg 2 arrives (update_id 11) -> resets last=2000
    // t=3000 (poll timeout=1): stranger msg (update_id 12, chat 99999) -> advances offset, does NOT reset last
    // t=3000 (poll timeout=1): msg 3 arrives after +500ms (t=3500, update_id 13) -> resets last=3500
    // Subsequent polls empty until debounceMs=2500 elapses from t=3500 (at t=6000)
    let callIdx = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { offset?: number; timeout?: number };
      pollLog.push({ offset: body.offset, timeout: body.timeout, t: clock });
      callIdx += 1;

      if (callIdx === 1) {
        return jsonResponse({
          ok: true,
          result: [{ update_id: 10, message: { date: 1000, chat: { id: 42000 }, text: 'Part 1' } }],
        });
      }
      if (callIdx === 2) {
        clock += 1000;
        return jsonResponse({
          ok: true,
          result: [{ update_id: 11, message: { date: 1001, chat: { id: 42000 }, text: 'Part 2' } }],
        });
      }
      if (callIdx === 3) {
        clock += 1000;
        return jsonResponse({
          ok: true,
          result: [
            { update_id: 12, message: { date: 1002, chat: { id: 99999 }, text: 'Stranger' } },
          ],
        });
      }
      if (callIdx === 4) {
        clock += 500;
        return jsonResponse({
          ok: true,
          result: [{ update_id: 13, message: { date: 1003, chat: { id: 42000 }, text: 'Part 3' } }],
        });
      }

      if (body.timeout === 1) {
        clock += 1000;
      }
      return jsonResponse({ ok: true, result: [] });
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl });
    const result = await waitForUpdates(client, {
      offset: 10,
      chatId: '42000',
      debounceMs: 2500,
      maxWaitMs: 12000,
      now: () => clock,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clock += ms;
      },
    });

    assert.equal(result.timedOut, false);
    assert.equal(result.nextOffset, 14);
    assert.deepEqual(
      result.updates.map((u) => u.update_id),
      [10, 11, 13],
    );
    assert.equal(clock, 6000);
    // Verify timeout=1 used when rem >= 1000 and timeout=0 + 250ms sleep used for remaining 500ms
    assert.ok(pollLog.some((p) => p.timeout === 1));
    assert.ok(pollLog.some((p) => p.timeout === 0));
    assert.deepEqual(sleepCalls, [250, 250]);
    // Verify offsets strictly increased across polls
    assert.equal(pollLog[0]?.offset, 10);
    assert.equal(pollLog[1]?.offset, 11);
    assert.equal(pollLog[2]?.offset, 12);
    assert.equal(pollLog[3]?.offset, 13);
    assert.equal(pollLog[4]?.offset, 14);
  });

  it('enforces maxWaitMs hard cap from the first message even when messages keep arriving', async () => {
    let clock = 0;
    let nextId = 1;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { timeout?: number };
      if (nextId > 1 && body.timeout === 1) {
        clock += 1000;
      }
      const id = nextId;
      nextId += 1;
      return jsonResponse({
        ok: true,
        result: [{ update_id: id, message: { date: id, chat: { id: 42000 }, text: `Msg ${id}` } }],
      });
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl });
    const result = await client.waitForUpdates({
      offset: 1,
      chatId: '42000',
      debounceMs: 2500,
      maxWaitMs: 3000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.timedOut, false);
    assert.equal(clock, 3000);
    assert.deepEqual(
      result.updates.map((u) => u.update_id),
      [1, 2, 3, 4],
    );
    assert.equal(result.nextOffset, 5);
  });

  it('exits immediately on the first batch when debounceMs is 0', async () => {
    let polls = 0;
    const fetchImpl = (async () => {
      polls += 1;
      return jsonResponse({
        ok: true,
        result: [
          { update_id: 50, message: { date: 1000, chat: { id: 42000 }, text: 'Immediate' } },
        ],
      });
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl });
    const result = await client.waitForUpdates({
      offset: 50,
      chatId: '42000',
      debounceMs: 0,
      maxWaitMs: 12000,
    });

    assert.equal(polls, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.updates.length, 1);
    assert.equal(result.nextOffset, 51);
  });

  it('fails fast on fatal 409 conflict error during the debounce window', async () => {
    let clock = 0;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          ok: true,
          result: [{ update_id: 70, message: { date: 1000, chat: { id: 42000 }, text: 'First' } }],
        });
      }
      return jsonResponse({ ok: false, error_code: 409, description: 'Conflict' }, 409);
    }) as typeof fetch;

    const client = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl });
    await assert.rejects(
      () =>
        client.waitForUpdates({
          offset: 70,
          chatId: '42000',
          debounceMs: 2500,
          maxWaitMs: 12000,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        }),
      (err: TelegramApiError) => err.statusCode === 409,
    );
    assert.equal(calls, 2);
  });

  it('returns already-confirmed updates instead of throwing on late Phase 2 409 after a follow-up poll succeeded', async () => {
    let clock = 0;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          ok: true,
          result: [{ update_id: 80, message: { date: 1000, chat: { id: 42000 }, text: 'First' } }],
        });
      }
      if (calls === 2) {
        clock += 500;
        return jsonResponse({
          ok: true,
          result: [{ update_id: 81, message: { date: 1001, chat: { id: 42000 }, text: 'Second' } }],
        });
      }
      return jsonResponse({ ok: false, error_code: 409, description: 'Conflict' }, 409);
    }) as typeof fetch;

    const stderrChunks: string[] = [];
    const trackedOffsets: number[] = [];
    const client = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl });
    const result = await client.waitForUpdates({
      offset: 80,
      chatId: '42000',
      debounceMs: 2500,
      maxWaitMs: 12000,
      stderr: { write: (s) => stderrChunks.push(s) },
      onOffset: (next) => trackedOffsets.push(next),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(calls, 3);
    assert.equal(result.timedOut, false);
    assert.equal(result.nextOffset, 82);
    assert.deepEqual(
      result.updates.map((u) => u.update_id),
      [80, 81],
    );
    assert.deepEqual(trackedOffsets, [82]);
    assert.match(stderrChunks.join(''), /Warning: getUpdates failed during debounce/);
  });

  it('skips backoff sleep when backoff exceeds remaining Phase 1 deadline or Phase 2 debounce window', async () => {
    // Phase 1: remaining is 500ms, first transient backoff is 1000ms -> should time out immediately with 0 sleeps
    let phase1Clock = 0;
    const phase1Sleeps: number[] = [];
    const phase1Fetch = (async () => {
      phase1Clock += 100;
      throw new Error('temporary network blip');
    }) as typeof fetch;

    const client1 = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl: phase1Fetch });
    const res1 = await client1.waitForUpdates({
      offset: 1,
      chatId: '42000',
      timeoutMs: 600,
      now: () => phase1Clock,
      sleep: async (ms) => {
        phase1Sleeps.push(ms);
        phase1Clock += ms;
      },
    });

    assert.equal(res1.timedOut, true);
    assert.deepEqual(phase1Sleeps, []);

    // Phase 2: remaining debounce is 800ms, first transient backoff is 1000ms -> should return collected immediately with 0 sleeps
    let phase2Clock = 0;
    let phase2Calls = 0;
    const phase2Sleeps: number[] = [];
    const phase2Fetch = (async () => {
      phase2Calls += 1;
      if (phase2Calls === 1) {
        return jsonResponse({
          ok: true,
          result: [{ update_id: 90, message: { date: 1000, chat: { id: 42000 }, text: 'Hi' } }],
        });
      }
      phase2Clock += 1700;
      throw new Error('temporary network blip');
    }) as typeof fetch;

    const client2 = createTelegramClient({ token: 'TEST_TOKEN', fetchImpl: phase2Fetch });
    const res2 = await client2.waitForUpdates({
      offset: 90,
      chatId: '42000',
      debounceMs: 2500,
      maxWaitMs: 12000,
      now: () => phase2Clock,
      sleep: async (ms) => {
        phase2Sleeps.push(ms);
        phase2Clock += ms;
      },
    });

    assert.equal(res2.timedOut, false);
    assert.deepEqual(
      res2.updates.map((u) => u.update_id),
      [90],
    );
    assert.deepEqual(phase2Sleeps, []);
  });
});

describe('runCli --drain, --wait, --batch, and --abort-if-inbox', () => {
  it('--drain loops getUpdates across multiple batches until empty and persists offset', async () => {
    const dir = makeTempDir();
    try {
      const batches: TelegramUpdate[][] = [
        [{ update_id: 100 }, { update_id: 101 }],
        [{ update_id: 102 }],
        [],
      ];
      const requestedOffsets: Array<number | undefined> = [];
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { offset?: number };
        requestedOffsets.push(body.offset);
        return jsonResponse({ ok: true, result: batches.shift() || [] });
      }) as typeof fetch;

      const stdoutChunks: string[] = [];
      const exitCode = await runCli(['--drain', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN' },
        stdout: { write: (s) => stdoutChunks.push(s) },
        stderr: { write: () => {} },
        fetchImpl,
      });

      assert.equal(exitCode, 0);
      assert.deepEqual(requestedOffsets, [0, 102, 103]);
      assert.equal(loadOffset(path.join(dir, 'state')), 103);
      assert.match(stdoutChunks.join(''), /Drained 3 updates; offset=103/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--drain --batch outputs CoalescedBatch JSON for pending updates', async () => {
    const dir = makeTempDir();
    try {
      const batches: TelegramUpdate[][] = [
        [
          {
            update_id: 200,
            message: {
              date: 1700000000,
              chat: { id: 42000 },
              from: { username: 'dev' },
              text: 'Alpha',
            },
          },
          {
            update_id: 201,
            message: {
              date: 1700000002,
              chat: { id: 42000 },
              from: { username: 'dev' },
              text: 'Beta',
            },
          },
        ],
        [],
      ];
      const fetchImpl = (async () =>
        jsonResponse({ ok: true, result: batches.shift() || [] })) as typeof fetch;

      const stdoutChunks: string[] = [];
      const exitCode = await runCli(['--drain', '--batch', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: (s) => stdoutChunks.push(s) },
        stderr: { write: () => {} },
        fetchImpl,
      });

      assert.equal(exitCode, 0);
      assert.equal(loadOffset(path.join(dir, 'state')), 202);
      const parsed = JSON.parse(stdoutChunks.join('')) as CoalescedBatch;
      assert.equal(parsed.count, 2);
      assert.equal(parsed.from, 'dev');
      assert.equal(parsed.combinedText, 'Alpha\nBeta');
      assert.equal(parsed.messages.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait outputs raw JSON array by default and CoalescedBatch with --batch', async () => {
    const dir = makeTempDir();
    try {
      const makeBurstFetch = (startId: number) => {
        let clock = 0;
        let call = 0;
        const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { timeout?: number };
          call += 1;
          if (call === 1) {
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: startId,
                  message: {
                    date: 1700000010,
                    chat: { id: 42000 },
                    from: { username: 'alice' },
                    text: 'One',
                  },
                },
              ],
            });
          }
          if (call === 2) {
            clock += 500;
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: startId + 1,
                  message: {
                    date: 1700000011,
                    chat: { id: 42000 },
                    from: { username: 'alice' },
                    text: 'Two',
                  },
                },
              ],
            });
          }
          if (body.timeout === 1) clock += 1000;
          return jsonResponse({ ok: true, result: [] });
        }) as typeof fetch;

        return {
          fetchImpl,
          now: () => clock,
          sleep: async (ms: number) => {
            clock += ms;
          },
        };
      };

      // Default mode (array output) using TG_WAIT_DEBOUNCE_MS / TG_WAIT_MAX_WAIT_MS env vars
      const run1 = makeBurstFetch(300);
      const out1: string[] = [];
      const code1 = await runCli(['--wait', '--state-dir', 'state1'], {
        cwd: dir,
        baseEnv: {
          TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
          TELEGRAM_CHAT_ID: '42000',
          TG_WAIT_DEBOUNCE_MS: '1500',
          TG_WAIT_MAX_WAIT_MS: '8000',
        },
        stdout: { write: (s) => out1.push(s) },
        stderr: { write: () => {} },
        fetchImpl: run1.fetchImpl,
        now: run1.now,
        sleep: run1.sleep,
      });

      assert.equal(code1, 0);
      const arr = JSON.parse(out1.join('')) as IncomingMessage[];
      assert.ok(Array.isArray(arr));
      assert.equal(arr.length, 2);
      assert.equal(arr[0]?.type === 'message' ? arr[0].text : '', 'One');
      assert.equal(arr[1]?.type === 'message' ? arr[1].text : '', 'Two');
      assert.equal(loadOffset(path.join(dir, 'state1')), 302);

      // Batch mode (--batch) using CLI --debounce and --max-wait overrides
      const run2 = makeBurstFetch(400);
      const out2: string[] = [];
      const code2 = await runCli(
        ['--wait', '--debounce', '1500', '--max-wait', '8000', '--batch', '--state-dir', 'state2'],
        {
          cwd: dir,
          baseEnv: {
            TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
            TELEGRAM_CHAT_ID: '42000',
          },
          stdout: { write: (s) => out2.push(s) },
          stderr: { write: () => {} },
          fetchImpl: run2.fetchImpl,
          now: run2.now,
          sleep: run2.sleep,
        },
      );

      assert.equal(code2, 0);
      const batch = JSON.parse(out2.join('')) as CoalescedBatch;
      assert.equal(batch.count, 2);
      assert.equal(batch.from, 'alice');
      assert.equal(batch.combinedText, 'One\nTwo');
      assert.equal(batch.messages.length, 2);
      assert.equal(loadOffset(path.join(dir, 'state2')), 402);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait rejects invalid TG_WAIT_DEBOUNCE_MS env var', async () => {
    const dir = makeTempDir();
    try {
      await assert.rejects(
        () =>
          runCli(['--wait', '--state-dir', 'state'], {
            cwd: dir,
            baseEnv: {
              TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
              TELEGRAM_CHAT_ID: '42000',
              TG_WAIT_DEBOUNCE_MS: '-50',
            },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
          }),
        CliError,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait fails fast on fatal Telegram 401 error without retrying', async () => {
    const dir = makeTempDir();
    try {
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        return jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      }) as typeof fetch;

      await assert.rejects(
        () =>
          runCli(['--wait', '--timeout', '5', '--state-dir', 'state'], {
            cwd: dir,
            baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
            fetchImpl,
          }),
        (err: TelegramApiError) => err.statusCode === 401,
      );
      assert.equal(calls, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait passes AbortSignal to getUpdates and returns exit code 124 on timeout', async () => {
    const dir = makeTempDir();
    try {
      let receivedSignal: AbortSignal | null | undefined;
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal;
        await new Promise((r) => setTimeout(r, 60));
        return jsonResponse({ ok: true, result: [] });
      }) as typeof fetch;

      const stderrChunks: string[] = [];
      const exitCode = await runCli(['--wait', '--timeout', '0.05', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: () => {} },
        stderr: { write: (s) => stderrChunks.push(s) },
        fetchImpl,
      });

      assert.ok(receivedSignal instanceof AbortSignal);
      assert.equal(exitCode, 124);
      assert.match(stderrChunks.join(''), /Timed out/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--abort-if-inbox aborts outbound send, transcribes pending voice, outputs JSON, and exits with code 2', async () => {
    const dir = makeTempDir();
    try {
      let sendCalled = false;
      let getUpdatesCalls = 0;

      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/sendMessage')) {
          sendCalled = true;
          return jsonResponse({ ok: true, result: { message_id: 999 } });
        }
        if (urlStr.endsWith('/getUpdates')) {
          getUpdatesCalls += 1;
          if (getUpdatesCalls === 1) {
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 500,
                  message: {
                    date: 1700000100,
                    chat: { id: 42000 },
                    from: { username: 'maintainer' },
                    text: 'Wait, hold on!',
                  },
                },
                {
                  update_id: 501,
                  message: {
                    date: 1700000101,
                    chat: { id: 42000 },
                    from: { username: 'maintainer' },
                    voice: { file_id: 'voice_urgent', mime_type: 'audio/ogg' },
                  },
                },
              ],
            });
          }
          return jsonResponse({ ok: true, result: [] });
        }
        if (urlStr.endsWith('/getFile')) {
          return jsonResponse({ ok: true, result: { file_path: 'voice/urgent.ogg' } });
        }
        if (urlStr.endsWith('/file/botTEST_TOKEN/voice/urgent.ogg')) {
          return new Response(Buffer.from('voice-bytes'), { status: 200 });
        }
        if (urlStr.includes('generativelanguage.googleapis.com')) {
          assert.ok(init?.headers);
          return jsonResponse({
            candidates: [{ content: { parts: [{ text: 'Change the port to 8080 first' }] } }],
          });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch;

      const stdoutChunks: string[] = [];
      const exitCode = await runCli(
        ['--text', 'Deploying now!', '--abort-if-inbox', '--batch', '--state-dir', 'state'],
        {
          cwd: dir,
          baseEnv: {
            TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
            TELEGRAM_CHAT_ID: '42000',
            GEMINI_API_KEY: 'TEST_GEMINI_KEY',
          },
          stdout: { write: (s) => stdoutChunks.push(s) },
          stderr: { write: () => {} },
          fetchImpl,
        },
      );

      assert.equal(exitCode, EXIT_CODE_NEW_INBOX);
      assert.equal(exitCode, 2);
      assert.equal(sendCalled, false);
      assert.equal(loadOffset(path.join(dir, 'state')), 502);

      const batch = JSON.parse(stdoutChunks.join('')) as CoalescedBatch;
      assert.equal(batch.count, 2);
      assert.equal(batch.combinedText, 'Wait, hold on!\nChange the port to 8080 first');
      assert.equal(batch.voicePaths.length, 1);
      assert.ok(fs.existsSync(batch.voicePaths[0] ?? ''));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--abort-if-inbox prints raw JSON array (without --batch) and exits with code 2 on new inbox', async () => {
    const dir = makeTempDir();
    try {
      let sendCalled = false;
      let getUpdatesCalls = 0;

      const fetchImpl = (async (url: string | URL | Request) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/sendMessage')) {
          sendCalled = true;
          return jsonResponse({ ok: true, result: { message_id: 999 } });
        }
        if (urlStr.endsWith('/getUpdates')) {
          getUpdatesCalls += 1;
          if (getUpdatesCalls === 1) {
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 600,
                  message: {
                    date: 1700000200,
                    chat: { id: 42000 },
                    from: { username: 'maintainer' },
                    text: 'Stop!',
                  },
                },
              ],
            });
          }
          return jsonResponse({ ok: true, result: [] });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch;

      const stdoutChunks: string[] = [];
      const exitCode = await runCli(
        ['--text', 'Done!', '--abort-if-inbox', '--state-dir', 'state'],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: (s) => stdoutChunks.push(s) },
          stderr: { write: () => {} },
          fetchImpl,
        },
      );

      assert.equal(exitCode, EXIT_CODE_NEW_INBOX);
      assert.equal(sendCalled, false);
      const events = JSON.parse(stdoutChunks.join('')) as IncomingMessage[];
      assert.ok(Array.isArray(events));
      assert.equal(events.length, 1);
      assert.equal(events[0]?.type === 'message' ? events[0].text : '', 'Stop!');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--abort-if-inbox proceeds and sends normally (exit 0) when inbox has no new messages for target chat', async () => {
    const dir = makeTempDir();
    try {
      let sentText = '';
      let getUpdatesCalls = 0;

      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/getUpdates')) {
          getUpdatesCalls += 1;
          if (getUpdatesCalls === 1) {
            // Only an unrelated chat update -> should be skipped and NOT abort send
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 700,
                  message: {
                    date: 1700000300,
                    chat: { id: 99999 },
                    from: { username: 'stranger' },
                    text: 'Ignore me',
                  },
                },
              ],
            });
          }
          return jsonResponse({ ok: true, result: [] });
        }
        if (urlStr.endsWith('/sendMessage')) {
          const body = JSON.parse(String(init?.body)) as { text: string };
          sentText = body.text;
          return jsonResponse({ ok: true, result: { message_id: 888 } });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch;

      const stdoutChunks: string[] = [];
      const exitCode = await runCli(
        ['--text', 'All clear!', '--abort-if-inbox', '--state-dir', 'state'],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: (s) => stdoutChunks.push(s) },
          stderr: { write: () => {} },
          fetchImpl,
        },
      );

      assert.equal(exitCode, 0);
      assert.equal(sentText, 'All clear!');
      assert.equal(loadOffset(path.join(dir, 'state')), 701);
      assert.match(stdoutChunks.join(''), /Sent message_id=888 to chat_id=42000/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--drain --batch recovers partial drain when poll 2 fails, passes AbortSignal, and redacts token in warning', async () => {
    const dir = makeTempDir();
    try {
      const secretToken = 'SECRET_DRAIN_TOKEN_999';
      let calls = 0;
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        signals.push(init?.signal);
        if (calls === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 800,
                message: {
                  date: 1700000400,
                  chat: { id: 42000 },
                  from: { username: 'dev' },
                  text: 'Confirmed message',
                },
              },
            ],
          });
        }
        throw new Error(`socket hang up for ${String(url)}`);
      }) as typeof fetch;

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const exitCode = await runCli(['--drain', '--batch', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: secretToken, TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: (s) => stdoutChunks.push(s) },
        stderr: { write: (s) => stderrChunks.push(s) },
        fetchImpl,
      });

      assert.equal(exitCode, 0);
      assert.equal(calls, 2);
      assert.ok(signals[0] instanceof AbortSignal);
      assert.ok(signals[1] instanceof AbortSignal);
      assert.equal(loadOffset(path.join(dir, 'state')), 801);

      const batch = JSON.parse(stdoutChunks.join('')) as CoalescedBatch;
      assert.equal(batch.count, 1);
      assert.equal(batch.combinedText, 'Confirmed message');

      const stderrOutput = stderrChunks.join('');
      assert.match(stderrOutput, /Warning: drain interrupted after 1 update/);
      assert.equal(stderrOutput.includes(secretToken), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait persists offset immediately when skipping irrelevant updates via onOffset', async () => {
    const dir = makeTempDir();
    try {
      let clock = 0;
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        if (calls === 1) {
          clock += 500;
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 900,
                message: {
                  date: 1700000500,
                  chat: { id: 99999 },
                  from: { username: 'stranger' },
                  text: 'Other chat',
                },
              },
            ],
          });
        }
        // Fail with 401 on poll 2 after poll 1 skipped the irrelevant update;
        // persisted offset must already be 901 even though waitForUpdates threw!
        return jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      }) as typeof fetch;

      await assert.rejects(
        () =>
          runCli(['--wait', '--timeout', '5', '--state-dir', 'state'], {
            cwd: dir,
            baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
            fetchImpl,
            now: () => clock,
          }),
        (err: TelegramApiError) => err.statusCode === 401,
      );

      assert.equal(loadOffset(path.join(dir, 'state')), 901);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
