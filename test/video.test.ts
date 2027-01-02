import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES,
  coalesceMessages,
  createTelegramClient,
  extractReplyContext,
  isRelevantUpdate,
} from '../src/telegram.js';
import { processUpdates } from '../src/cli.js';
import type { IncomingMessage, TelegramUpdate } from '../src/types.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-video-'));
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('incoming video support: isRelevantUpdate & extractReplyContext', () => {
  it('recognizes msg.video, msg.video_note, and video/* documents as relevant updates', () => {
    const videoUpdate: TelegramUpdate = {
      update_id: 1,
      message: {
        chat: { id: 42000 },
        video: { file_id: 'vid_1', mime_type: 'video/mp4', duration: 12 },
      },
    };
    const videoNoteUpdate: TelegramUpdate = {
      update_id: 2,
      message: {
        chat: { id: 42000 },
        video_note: { file_id: 'vnote_1', length: 384, duration: 8 },
      },
    };
    const videoDocUpdate: TelegramUpdate = {
      update_id: 3,
      message: {
        chat: { id: 42000 },
        document: { file_id: 'vdoc_1', file_name: 'clip.mp4', mime_type: 'video/mp4' },
      },
    };
    const pdfDocUpdate: TelegramUpdate = {
      update_id: 4,
      message: {
        chat: { id: 42000 },
        document: { file_id: 'pdf_1', file_name: 'spec.pdf', mime_type: 'application/pdf' },
      },
    };
    const wrongChatVideoUpdate: TelegramUpdate = {
      update_id: 5,
      message: {
        chat: { id: 99999 },
        video: { file_id: 'vid_other' },
      },
    };

    assert.equal(isRelevantUpdate(videoUpdate, '42000'), true);
    assert.equal(isRelevantUpdate(videoNoteUpdate, '42000'), true);
    assert.equal(isRelevantUpdate(videoDocUpdate, '42000'), true);
    assert.equal(isRelevantUpdate(pdfDocUpdate, '42000'), false);
    assert.equal(isRelevantUpdate(wrongChatVideoUpdate, '42000'), false);
  });

  it('extractReplyContext maps reply_to_message.video_note to mediaType="video"', () => {
    const ctx = extractReplyContext({
      message_id: 20,
      text: 'Watched it',
      reply_to_message: {
        message_id: 19,
        from: { username: 'alice' },
        video_note: { file_id: 'vnote_19', duration: 6 },
      },
    });

    assert.ok(ctx);
    assert.equal(ctx.messageId, 19);
    assert.equal(ctx.from, 'alice');
    assert.equal(ctx.mediaType, 'video');
  });
});

describe('incoming video support: processUpdates', () => {
  it('downloads msg.video, msg.video_note, and video/* documents into inboxDir and preserves caption', async () => {
    const dir = makeTempDir();
    try {
      const inboxDir = path.join(dir, 'inbox');
      const requestedFileIds: string[] = [];

      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const strUrl = String(url);
        if (strUrl.endsWith('/getFile')) {
          const body = JSON.parse(String(init?.body)) as { file_id?: string };
          if (body.file_id) requestedFileIds.push(body.file_id);
          if (body.file_id === 'vid_101') {
            return jsonResponse({
              ok: true,
              result: { file_id: 'vid_101', file_path: 'videos/file_101.mp4' },
            });
          }
          if (body.file_id === 'vnote_102') {
            return jsonResponse({
              ok: true,
              result: { file_id: 'vnote_102', file_path: 'video_notes/file_102' },
            });
          }
          if (body.file_id === 'vdoc_103') {
            return jsonResponse({
              ok: true,
              result: { file_id: 'vdoc_103', file_path: 'documents/file_103' },
            });
          }
        }
        if (strUrl.includes('/file/botTEST_TOKEN/videos/file_101.mp4')) {
          return new Response('fake-mp4-bytes', { status: 200 });
        }
        if (strUrl.includes('/file/botTEST_TOKEN/video_notes/file_102')) {
          return new Response('fake-videonote-bytes', { status: 200 });
        }
        if (strUrl.includes('/file/botTEST_TOKEN/documents/file_103')) {
          return new Response('fake-mov-bytes', { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${strUrl}`);
      }) as typeof fetch;

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const updates: TelegramUpdate[] = [
        {
          update_id: 101,
          message: {
            message_id: 1,
            date: 1700000101,
            chat: { id: 42000 },
            from: { username: 'developer' },
            caption: 'Repro screen recording',
            video: {
              file_id: 'vid_101',
              file_name: 'repro.mp4',
              mime_type: 'video/mp4',
              file_size: 1024 * 1024,
            },
          },
        },
        {
          update_id: 102,
          message: {
            message_id: 2,
            date: 1700000102,
            chat: { id: 42000 },
            from: { username: 'developer' },
            video_note: {
              file_id: 'vnote_102',
              length: 384,
              duration: 5,
              file_size: 512 * 1024,
            },
          },
        },
        {
          update_id: 103,
          message: {
            message_id: 3,
            date: 1700000103,
            chat: { id: 42000 },
            from: { username: 'developer' },
            caption: 'Uncompressed clip',
            document: {
              file_id: 'vdoc_103',
              mime_type: 'video/quicktime',
              file_size: 2 * 1024 * 1024,
            },
          },
        },
      ];

      const { events, nextOffset } = await processUpdates({
        updates,
        chatId: '42000',
        client,
        inboxDir,
      });

      assert.equal(nextOffset, 104);
      assert.deepEqual(requestedFileIds, ['vid_101', 'vnote_102', 'vdoc_103']);
      assert.equal(events.length, 3);

      const ev0 = events[0];
      assert.ok(ev0 && ev0.type === 'message');
      assert.equal(ev0.text, 'Repro screen recording');
      assert.equal(ev0.videoPath, path.join(inboxDir, 'tg_101.mp4'));
      assert.equal(fs.readFileSync(ev0.videoPath ?? '', 'utf8'), 'fake-mp4-bytes');

      const ev1 = events[1];
      assert.ok(ev1 && ev1.type === 'message');
      assert.equal(ev1.text, undefined);
      assert.equal(ev1.videoPath, path.join(inboxDir, 'tg_102.mp4'));
      assert.equal(fs.readFileSync(ev1.videoPath ?? '', 'utf8'), 'fake-videonote-bytes');

      const ev2 = events[2];
      assert.ok(ev2 && ev2.type === 'message');
      assert.equal(ev2.text, 'Uncompressed clip');
      assert.equal(ev2.videoPath, path.join(inboxDir, 'tg_103.mov'));
      assert.equal(fs.readFileSync(ev2.videoPath ?? '', 'utf8'), 'fake-mov-bytes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips download when file_size exceeds 20 MB limit, emits clear note, preserves caption, and warns stderr', async () => {
    const dir = makeTempDir();
    try {
      const inboxDir = path.join(dir, 'inbox');
      let fetchCalls = 0;

      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error('fetch should not be called for oversized video');
      }) as typeof fetch;

      const stderrChunks: string[] = [];
      const stderr = {
        write(chunk: string): boolean {
          stderrChunks.push(chunk);
          return true;
        },
      };

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const oversizedBytes = TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES + 5 * 1024 * 1024;
      const updates: TelegramUpdate[] = [
        {
          update_id: 201,
          message: {
            message_id: 11,
            date: 1700000201,
            chat: { id: 42000 },
            from: { username: 'developer' },
            caption: 'Full walkthrough',
            video: {
              file_id: 'big_vid_1',
              file_name: 'walkthrough.mp4',
              mime_type: 'video/mp4',
              file_size: oversizedBytes,
            },
          },
        },
        {
          update_id: 202,
          message: {
            message_id: 12,
            date: 1700000202,
            chat: { id: 42000 },
            from: { username: 'developer' },
            video_note: {
              file_id: 'big_vnote_2',
              file_size: TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES + 1024 * 1024,
            },
          },
        },
      ];

      const { events } = await processUpdates({
        updates,
        chatId: '42000',
        client,
        inboxDir,
        stderr,
      });

      assert.equal(fetchCalls, 0);
      assert.equal(events.length, 2);

      const ev0 = events[0];
      assert.ok(ev0 && ev0.type === 'message');
      assert.equal(ev0.videoPath, undefined);
      assert.equal(
        ev0.text,
        'Full walkthrough\n[Video not downloaded ("walkthrough.mp4", 25.0 MB): exceeds Telegram Bot API 20 MB download limit]',
      );

      const ev1 = events[1];
      assert.ok(ev1 && ev1.type === 'message');
      assert.equal(ev1.videoPath, undefined);
      assert.equal(
        ev1.text,
        '[Video not downloaded (21.0 MB): exceeds Telegram Bot API 20 MB download limit]',
      );

      const stderrText = stderrChunks.join('');
      assert.match(stderrText, /update 201.*walkthrough\.mp4.*25\.0 MB.*20 MB/i);
      assert.match(stderrText, /update 202.*21\.0 MB.*20 MB/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles Telegram getFile "file is too big" error gracefully and preserves event', async () => {
    const dir = makeTempDir();
    try {
      const inboxDir = path.join(dir, 'inbox');

      globalThis.fetch = (async () =>
        jsonResponse(
          {
            ok: false,
            error_code: 400,
            description: 'Bad Request: file is too big',
          },
          400,
        )) as typeof fetch;

      const stderrChunks: string[] = [];
      const stderr = {
        write(chunk: string): boolean {
          stderrChunks.push(chunk);
          return true;
        },
      };

      const client = createTelegramClient({ token: 'TEST_TOKEN' });
      const updates: TelegramUpdate[] = [
        {
          update_id: 301,
          message: {
            message_id: 21,
            date: 1700000301,
            chat: { id: 42000 },
            from: { username: 'developer' },
            video: {
              file_id: 'borderline_vid',
              mime_type: 'video/mp4',
            },
          },
        },
      ];

      const { events } = await processUpdates({
        updates,
        chatId: '42000',
        client,
        inboxDir,
        stderr,
      });

      assert.equal(events.length, 1);
      const ev0 = events[0];
      assert.ok(ev0 && ev0.type === 'message');
      assert.equal(ev0.videoPath, undefined);
      assert.equal(
        ev0.text,
        '[Video not downloaded: exceeds Telegram Bot API 20 MB download limit]',
      );
      assert.match(stderrChunks.join(''), /file is too big/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('incoming video support: coalesceMessages', () => {
  it('collects videoPaths alongside photoPaths, voicePaths, and combinedText', () => {
    const events: IncomingMessage[] = [
      {
        type: 'message',
        date: '2026-01-15T10:00:00.000Z',
        from: 'maintainer',
        text: 'Before screenshot',
        photoPath: '/tmp/inbox/tg_1.jpg',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:01.000Z',
        from: 'maintainer',
        text: 'Clip 1',
        videoPath: '/tmp/inbox/tg_2.mp4',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:02.000Z',
        from: 'maintainer',
        videoPath: '/tmp/inbox/tg_3.mov',
      },
      {
        type: 'message',
        date: '2026-01-15T10:00:03.000Z',
        from: 'maintainer',
        text: 'Done',
      },
    ];

    const batch = coalesceMessages(events);
    assert.equal(batch.count, 4);
    assert.equal(batch.combinedText, 'Before screenshot\nClip 1\nDone');
    assert.deepEqual(batch.photoPaths, ['/tmp/inbox/tg_1.jpg']);
    assert.deepEqual(batch.voicePaths, []);
    assert.deepEqual(batch.videoPaths, ['/tmp/inbox/tg_2.mp4', '/tmp/inbox/tg_3.mov']);
  });
});
