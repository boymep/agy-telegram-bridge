import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_OPENAI_MODEL = 'whisper-1';
export const DEFAULT_TRANSCRIBE_PROMPT =
  'Transcribe this voice message accurately and verbatim without any preamble, explanation, or commentary. Preserve the original spoken language(s).';

const AUDIO_MIME_BY_EXT = {
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

/**
 * Detect an audio MIME type from a file extension, falling back when unknown.
 *
 * @param {string} filePath
 * @param {string} [fallback='audio/ogg']
 * @returns {string}
 */
export function detectAudioMimeType(filePath, fallback = 'audio/ogg') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return AUDIO_MIME_BY_EXT[ext] || fallback || 'audio/ogg';
}

function resolveFetch(fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Global fetch is unavailable. Node.js 20+ is required.');
  }
  return fn;
}

/**
 * Transcribe an audio file via the Google Gemini generateContent API.
 * Sends the API key in the `x-goog-api-key` header rather than the URL query string.
 *
 * @param {{
 *   filePath: string,
 *   mimeType?: string,
 *   apiKey: string,
 *   model?: string,
 *   prompt?: string,
 *   fetchImpl?: typeof fetch
 * }} options
 * @returns {Promise<{ transcript: string, provider: 'gemini', model: string }>}
 */
export async function transcribeWithGemini({
  filePath,
  mimeType,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  prompt = DEFAULT_TRANSCRIBE_PROMPT,
  fetchImpl,
}) {
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY.');
  }

  const resolvedMime = mimeType || detectAudioMimeType(filePath);
  const audioB64 = fs.readFileSync(filePath).toString('base64');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const fn = resolveFetch(fetchImpl);
  const res = await fn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { inline_data: { mime_type: resolvedMime, data: audioB64 } },
            { text: prompt },
          ],
        },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini transcription failed with HTTP ${res.status}`);
  }

  const data = await res.json();
  const transcript = (data?.candidates?.[0]?.content?.parts || [])
    .map((part) => part?.text || '')
    .join('')
    .trim();

  return { transcript, provider: 'gemini', model };
}

/**
 * Transcribe an audio file via the OpenAI Audio Transcriptions (Whisper) API.
 *
 * @param {{
 *   filePath: string,
 *   mimeType?: string,
 *   apiKey: string,
 *   model?: string,
 *   prompt?: string,
 *   fetchImpl?: typeof fetch
 * }} options
 * @returns {Promise<{ transcript: string, provider: 'openai', model: string }>}
 */
export async function transcribeWithOpenAI({
  filePath,
  mimeType,
  apiKey,
  model = DEFAULT_OPENAI_MODEL,
  prompt,
  fetchImpl,
}) {
  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY.');
  }

  const resolvedMime = mimeType || detectAudioMimeType(filePath);
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: resolvedMime }), path.basename(filePath));
  form.append('model', model);
  if (typeof prompt === 'string' && prompt.trim()) {
    form.append('prompt', prompt.trim());
  }

  const fn = resolveFetch(fetchImpl);
  const res = await fn('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  });

  if (!res.ok) {
    throw new Error(`OpenAI transcription failed with HTTP ${res.status}`);
  }

  const data = await res.json();
  const transcript = String(data?.text || '').trim();
  return { transcript, provider: 'openai', model };
}

/**
 * Pluggable, non-throwing voice transcription helper.
 * Supports `STT_PROVIDER=auto|gemini|openai|none`.
 * Returns `{ transcript: '', provider: 'none' }` when unconfigured or on failure.
 *
 * @param {{
 *   filePath: string,
 *   mimeType?: string,
 *   env?: Record<string, string | undefined>,
 *   provider?: string,
 *   geminiModel?: string,
 *   openaiModel?: string,
 *   prompt?: string,
 *   fetchImpl?: typeof fetch
 * }} options
 * @returns {Promise<{ transcript: string, provider: 'gemini' | 'openai' | 'none', model?: string }>}
 */
export async function transcribeAudio({
  filePath,
  mimeType,
  env = process.env,
  provider,
  geminiModel,
  openaiModel,
  prompt,
  fetchImpl,
}) {
  const mode = String(provider || env.STT_PROVIDER || 'auto').trim().toLowerCase();
  if (mode === 'none' || mode === 'off' || mode === 'disabled') {
    return { transcript: '', provider: 'none' };
  }

  const resolvedMime = mimeType || detectAudioMimeType(filePath);
  const gModel = geminiModel || env.STT_GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const oModel = openaiModel || env.STT_OPENAI_MODEL || DEFAULT_OPENAI_MODEL;
  const explicitPrompt = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : undefined;

  const tryGemini = async () => {
    if (!env.GEMINI_API_KEY) return null;
    try {
      const result = await transcribeWithGemini({
        filePath,
        mimeType: resolvedMime,
        apiKey: env.GEMINI_API_KEY,
        model: gModel,
        prompt: explicitPrompt || DEFAULT_TRANSCRIBE_PROMPT,
        fetchImpl,
      });
      return result.transcript ? result : null;
    } catch {
      return null;
    }
  };

  const tryOpenAI = async () => {
    if (!env.OPENAI_API_KEY) return null;
    try {
      const result = await transcribeWithOpenAI({
        filePath,
        mimeType: resolvedMime,
        apiKey: env.OPENAI_API_KEY,
        model: oModel,
        prompt: explicitPrompt,
        fetchImpl,
      });
      return result.transcript ? result : null;
    } catch {
      return null;
    }
  };

  if (mode === 'gemini') {
    return (await tryGemini()) || { transcript: '', provider: 'none' };
  }

  if (mode === 'openai') {
    return (await tryOpenAI()) || { transcript: '', provider: 'none' };
  }

  if (mode === 'auto') {
    const geminiResult = await tryGemini();
    if (geminiResult) return geminiResult;

    const openaiResult = await tryOpenAI();
    if (openaiResult) return openaiResult;
  }

  return { transcript: '', provider: 'none' };
}
