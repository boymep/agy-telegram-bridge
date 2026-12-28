import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTelegramClient } from '../src/telegram.js';
import { processUpdates, runCli, loadOffset } from '../src/cli.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-api-'));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TelegramClient', () => {
  it('sendMessage posts JSON payload and retries without parse_mode on entity parse errors', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });

      if (calls.length === 1) {
        return jsonResponse({ ok: false, description: "Bad Request: can't parse entities" }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: 101 } });
    };

    const client = createTelegramClient({ token: 'TEST_TOKEN' });
    const result = await client.sendMessage({
      chatId: '42000',
      text: '<b>Broken HTML',
      parseMode: 'HTML',
    });

    assert.equal(result.message_id, 101);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://api.telegram.org/botTEST_TOKEN/sendMessage');
    assert.equal(calls[0].body.parse_mode, 'HTML');
    assert.equal(calls[1].body.parse_mode, undefined);
    assert.equal(calls[1].body.text, '<b>Broken HTML');
  });

  it('sendPhoto uploads multipart FormData with caption and reply_markup', async () => {
    const dir = makeTempDir();
    try {
      const imgPath = path.join(dir, 'sample.jpg');
      fs.writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      let capturedUrl = '';
      let capturedForm = null;
      globalThis.fetch = async (url, init) => {
        capturedUrl = url;
        capturedForm = init.body;
        return jsonResponse({ ok: true, result: { message_id: 202 } });
      };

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
      assert.deepEqual(JSON.parse(capturedForm.get('reply_markup')), {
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

      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url, body: init.body });
        if (url.endsWith('/sendMediaGroup')) {
          return jsonResponse({
            ok: true,
            result: [{ message_id: 301 }, { message_id: 302 }],
          });
        }
        if (url.endsWith('/sendMessage')) {
          return jsonResponse({
            ok: true,
            result: { message_id: 303 },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const res = await client.sendComparison({
        chatId: '42000',
        leftPath: leftImg,
        rightPath: rightImg,
        caption: 'Before vs After',
        replyMarkup: { inline_keyboard: [[{ text: 'Keep After', callback_data: 'keep:after' }]] },
      });

      assert.equal(calls.length, 2);
      assert.ok(calls[0].url.endsWith('/sendMediaGroup'));
      const form = calls[0].body;
      assert.ok(form instanceof FormData);
      const media = JSON.parse(form.get('media'));
      assert.deepEqual(media, [
        { type: 'photo', media: 'attach://photo0' },
        { type: 'photo', media: 'attach://photo1' },
      ]);
      assert.ok(form.get('photo0') instanceof Blob);
      assert.ok(form.get('photo1') instanceof Blob);

      assert.ok(calls[1].url.endsWith('/sendMessage'));
      const msgBody = JSON.parse(calls[1].body);
      assert.equal(msgBody.text, 'Before vs After');
      assert.equal(res.mediaMessages[0].message_id, 301);
      assert.equal(res.actionMessage.message_id, 303);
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
      const apiCalls = [];
      globalThis.fetch = async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : undefined;
        apiCalls.push({ url, body });

        if (url.endsWith('/getFile')) {
          if (body.file_id === 'photo_big') {
            return jsonResponse({ ok: true, result: { file_path: 'photos/pic.jpg' } });
          }
          if (body.file_id === 'voice_note_1') {
            return jsonResponse({ ok: true, result: { file_path: 'voice/note.ogg' } });
          }
        }
        if (url.endsWith('/file/botTEST_TOKEN/photos/pic.jpg')) {
          return new Response(Buffer.from('fake-jpeg-data'), { status: 200 });
        }
        if (url.endsWith('/file/botTEST_TOKEN/voice/note.ogg')) {
          return new Response(Buffer.from('fake-ogg-data'), { status: 200 });
        }
        if (url.endsWith('/answerCallbackQuery') || url.endsWith('/editMessageReplyMarkup')) {
          return jsonResponse({ ok: true, result: true });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      };

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const updates = [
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

      const trackedOffsets = [];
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

      // 1. Text message
      assert.equal(events[0].type, 'message');
      assert.equal(events[0].text, 'Looks good, ship it');
      assert.equal(events[0].from, 'developer');

      // 2. Photo message
      assert.equal(events[1].type, 'message');
      assert.equal(events[1].text, 'Screenshot attached');
      assert.equal(events[1].photoPath, path.join(inboxDir, 'tg_12.jpg'));
      assert.equal(fs.readFileSync(events[1].photoPath, 'utf8'), 'fake-jpeg-data');

      // 3. Voice note
      assert.equal(events[2].type, 'message');
      assert.equal(events[2].isVoice, true);
      assert.equal(events[2].text, 'Please update the README too');
      assert.equal(events[2].transcriptionProvider, 'gemini');
      assert.equal(events[2].voicePath, path.join(inboxDir, 'tg_13.ogg'));
      assert.equal(fs.readFileSync(events[2].voicePath, 'utf8'), 'fake-ogg-data');

      // 4. Callback query ack + inline markup cleared
      assert.equal(events[3].type, 'callback');
      assert.equal(events[3].callbackData, 'approve:build-7');
      assert.equal(events[3].messageId, 555);

      const ackCall = apiCalls.find((c) => c.url.endsWith('/answerCallbackQuery'));
      assert.deepEqual(ackCall.body, {
        callback_query_id: 'cbq_123',
        text: 'Received ✅',
      });

      const editMarkupCall = apiCalls.find((c) => c.url.endsWith('/editMessageReplyMarkup'));
      assert.deepEqual(editMarkupCall.body, {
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
      globalThis.fetch = async () => jsonResponse({ ok: false, description: 'File too big', error_code: 400 }, 400);
      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const stderrChunks = [];
      const stderr = { write: (s) => stderrChunks.push(s) };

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
});

describe('TelegramClient security & resilience', () => {
  it('redacts bot token from fetch network errors and exposes statusCode/telegramCode on API errors', async () => {
    const secretToken = 'SECRET_BOT_TOKEN_XYZ';
    globalThis.fetch = async (url) => {
      const cause = new Error(`connect failed to ${url}`);
      const err = new Error(`fetch failed for ${url}`, { cause });
      throw err;
    };

    const client = createTelegramClient({ token: secretToken });
    await assert.rejects(
      () => client.getMe(),
      (err) => {
        assert.equal(err.message.includes(secretToken), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    globalThis.fetch = async () =>
      jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);

    await assert.rejects(
      () => client.getMe(),
      (err) => {
        assert.equal(err.statusCode, 401);
        assert.equal(err.telegramCode, 401);
        return true;
      }
    );
  });

  it('guards downloadFile against path traversal and sanitizes extensions', async () => {
    const dir = makeTempDir();
    try {
      const client = createTelegramClient({ token: 'TEST_TOKEN' });

      for (const badPath of ['../etc/passwd', '/etc/passwd', 'photos/../../escape.jpg']) {
        globalThis.fetch = async () => jsonResponse({ ok: true, result: { file_path: badPath } });
        await assert.rejects(
          () => client.downloadFile({ fileId: 'f1', destDir: dir, fileNamePrefix: 'tg_1' }),
          /Unsafe Telegram file_path/
        );
      }

      // Unsafe extension falls back to safe fallbackExt, and prefix traversal is stripped via basename
      globalThis.fetch = async (url) => {
        if (url.endsWith('/getFile')) {
          return jsonResponse({ ok: true, result: { file_path: 'photos/file.bad$ext!' } });
        }
        return new Response(Buffer.from('ok-data'), { status: 200 });
      };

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

      const mediaPayloads = [];
      globalThis.fetch = async (url, init) => {
        const media = JSON.parse(init.body.get('media'));
        mediaPayloads.push(media);
        if (mediaPayloads.length === 1) {
          return jsonResponse({ ok: false, description: "Bad Request: can't parse entities" }, 400);
        }
        return jsonResponse({ ok: true, result: [{ message_id: 700 }] });
      };

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const res = await client.sendMediaGroup({
        chatId: '42000',
        photos: [{ filePath: img, caption: '<b>Unclosed', parseMode: 'HTML' }],
      });

      assert.equal(res[0].message_id, 700);
      assert.equal(mediaPayloads.length, 2);
      assert.equal(mediaPayloads[0][0].parse_mode, 'HTML');
      assert.equal(mediaPayloads[1][0].parse_mode, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runCli --drain and --wait resilience', () => {
  it('--drain loops getUpdates across multiple batches until empty and persists offset', async () => {
    const dir = makeTempDir();
    try {
      const batches = [
        [{ update_id: 100 }, { update_id: 101 }],
        [{ update_id: 102 }],
        [],
      ];
      const requestedOffsets = [];
      const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        requestedOffsets.push(body.offset);
        return jsonResponse({ ok: true, result: batches.shift() || [] });
      };

      const stdoutChunks = [];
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

  it('--wait fails fast on fatal Telegram 401 error without retrying', async () => {
    const dir = makeTempDir();
    try {
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        return jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      };

      await assert.rejects(
        () =>
          runCli(['--wait', '--timeout', '5', '--state-dir', 'state'], {
            cwd: dir,
            baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
            fetchImpl,
          }),
        (err) => err.statusCode === 401
      );
      assert.equal(calls, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait passes AbortSignal to getUpdates and returns exit code 124 on timeout', async () => {
    const dir = makeTempDir();
    try {
      let receivedSignal = null;
      const fetchImpl = async (url, init) => {
        receivedSignal = init.signal;
        await new Promise((r) => setTimeout(r, 60));
        return jsonResponse({ ok: true, result: [] });
      };

      const stderrChunks = [];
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
});
