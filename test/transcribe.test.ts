import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  transcribeAudio,
  transcribeWithGemini,
  transcribeWithOpenAI,
  detectAudioMimeType,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
} from '../src/transcribe.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeTempAudioFile(): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-stt-'));
  const filePath = path.join(dir, 'sample.ogg');
  fs.writeFileSync(filePath, Buffer.from('OggS-fake-audio-payload'));
  return { dir, filePath };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('detectAudioMimeType', () => {
  it('maps supported audio extensions and uses fallback for unknown extensions', () => {
    assert.equal(detectAudioMimeType('voice.oga'), 'audio/ogg');
    assert.equal(detectAudioMimeType('voice.OGG'), 'audio/ogg');
    assert.equal(detectAudioMimeType('clip.mp3'), 'audio/mpeg');
    assert.equal(detectAudioMimeType('memo.m4a'), 'audio/mp4');
    assert.equal(detectAudioMimeType('sound.wav'), 'audio/wav');
    assert.equal(detectAudioMimeType('lossless.flac'), 'audio/flac');
    assert.equal(detectAudioMimeType('rec.webm'), 'audio/webm');
    assert.equal(detectAudioMimeType('unknown.xyz', 'audio/mpeg'), 'audio/mpeg');
    assert.equal(detectAudioMimeType('noext'), 'audio/ogg');
  });
});

describe('transcribeWithGemini', () => {
  it('sends API key via x-goog-api-key header (not query string) and returns trimmed transcript', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      let capturedUrl = '';
      let capturedHeaders: Record<string, string> | undefined;
      let capturedBody:
        | {
            contents: Array<{
              parts: Array<{ inline_data?: { mime_type: string; data: string }; text?: string }>;
            }>;
          }
        | undefined;

      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers as Record<string, string> | undefined;
        capturedBody = JSON.parse(String(init?.body));
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: '  Hello from Gemini  ' }],
              },
            },
          ],
        });
      }) as typeof fetch;

      const res = await transcribeWithGemini({
        filePath,
        mimeType: 'audio/ogg',
        apiKey: 'TEST_GEMINI_KEY',
      });

      assert.equal(
        capturedUrl,
        `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`,
      );
      assert.equal(capturedUrl.includes('key='), false);
      assert.equal(capturedHeaders?.['x-goog-api-key'], 'TEST_GEMINI_KEY');
      assert.equal(capturedBody?.contents[0]?.parts[0]?.inline_data?.mime_type, 'audio/ogg');
      assert.equal(
        capturedBody?.contents[0]?.parts[0]?.inline_data?.data,
        Buffer.from('OggS-fake-audio-payload').toString('base64'),
      );
      assert.deepEqual(res, {
        transcript: 'Hello from Gemini',
        provider: 'gemini',
        model: DEFAULT_GEMINI_MODEL,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('transcribeWithOpenAI', () => {
  it('posts multipart FormData to OpenAI Whisper endpoint and returns transcript', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      let capturedUrl = '';
      let capturedHeaders: Record<string, string> | undefined;
      let capturedForm: FormData | undefined;

      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers as Record<string, string> | undefined;
        capturedForm = init?.body as FormData;
        return jsonResponse({ text: '  Hello from Whisper  ' });
      }) as typeof fetch;

      const res = await transcribeWithOpenAI({
        filePath,
        mimeType: 'audio/ogg',
        apiKey: 'TEST_OPENAI_KEY',
      });

      assert.equal(capturedUrl, 'https://api.openai.com/v1/audio/transcriptions');
      assert.equal(capturedHeaders?.Authorization, 'Bearer TEST_OPENAI_KEY');
      assert.ok(capturedForm instanceof FormData);
      assert.equal(capturedForm.get('model'), DEFAULT_OPENAI_MODEL);
      assert.ok(capturedForm.get('file') instanceof Blob);
      assert.deepEqual(res, {
        transcript: 'Hello from Whisper',
        provider: 'openai',
        model: DEFAULT_OPENAI_MODEL,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('transcribeAudio', () => {
  it('auto mode falls back from Gemini to OpenAI when Gemini fails with HTTP error', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      const calledUrls: string[] = [];
      globalThis.fetch = (async (url: string | URL | Request) => {
        const urlStr = String(url);
        calledUrls.push(urlStr);
        if (urlStr.includes('generativelanguage.googleapis.com')) {
          return jsonResponse({ error: { message: 'Quota exceeded' } }, 429);
        }
        if (urlStr.includes('api.openai.com')) {
          return jsonResponse({ text: 'Fallback Whisper transcript' });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch;

      const res = await transcribeAudio({
        filePath,
        mimeType: 'audio/ogg',
        env: {
          STT_PROVIDER: 'auto',
          GEMINI_API_KEY: 'TEST_GEMINI_KEY',
          STT_GEMINI_MODEL: 'gemini-custom-model',
          OPENAI_API_KEY: 'TEST_OPENAI_KEY',
          STT_OPENAI_MODEL: 'whisper-1',
        },
      });

      assert.equal(calledUrls.length, 2);
      assert.ok(calledUrls[0]?.includes('gemini-custom-model'));
      assert.ok(calledUrls[1]?.includes('api.openai.com'));
      assert.deepEqual(res, {
        transcript: 'Fallback Whisper transcript',
        provider: 'openai',
        model: 'whisper-1',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects STT_PROVIDER=none and never calls fetch', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      let called = false;
      globalThis.fetch = (async () => {
        called = true;
        return jsonResponse({});
      }) as typeof fetch;

      const res = await transcribeAudio({
        filePath,
        env: {
          STT_PROVIDER: 'none',
          GEMINI_API_KEY: 'TEST_GEMINI_KEY',
          OPENAI_API_KEY: 'TEST_OPENAI_KEY',
        },
      });

      assert.equal(called, false);
      assert.deepEqual(res, { transcript: '', provider: 'none' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits prompt for OpenAI Whisper unless explicitly provided by caller', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      const capturedForms: FormData[] = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedForms.push(init?.body as FormData);
        return jsonResponse({ text: 'Whisper output' });
      }) as typeof fetch;

      await transcribeAudio({
        filePath,
        provider: 'openai',
        env: { OPENAI_API_KEY: 'TEST_OPENAI_KEY' },
      });
      assert.equal(capturedForms[0]?.get('prompt'), null);

      await transcribeAudio({
        filePath,
        provider: 'openai',
        prompt: 'Glossary: TypeScript, Vitest',
        env: { OPENAI_API_KEY: 'TEST_OPENAI_KEY' },
      });
      assert.equal(capturedForms[1]?.get('prompt'), 'Glossary: TypeScript, Vitest');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gracefully returns empty transcript when unconfigured or on network errors', async () => {
    const { dir, filePath } = makeTempAudioFile();
    try {
      const unconfigured = await transcribeAudio({ filePath, env: {} });
      assert.deepEqual(unconfigured, { transcript: '', provider: 'none' });

      globalThis.fetch = (async () => {
        throw new Error('ECONNRESET');
      }) as typeof fetch;

      const failed = await transcribeAudio({
        filePath,
        env: {
          STT_PROVIDER: 'auto',
          GEMINI_API_KEY: 'TEST_GEMINI_KEY',
          OPENAI_API_KEY: 'TEST_OPENAI_KEY',
        },
      });
      assert.deepEqual(failed, { transcript: '', provider: 'none' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
