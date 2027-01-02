import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DEBOUNCE_MS = 5000;
export const DEFAULT_MAX_WAIT_MS = 20000;
export const DEFAULT_PRINT_TIMEOUT = '300s';
export const DEFAULT_TYPING_INTERVAL_MS = 4200;
export const DAEMON_VALID_MODES = ['auto', 'accept-edits', 'plan'] as const;
export const DEFAULT_BACKOFF_MS = [3000, 10000, 30000] as const;

const BACKOFF_RESET_MS = 30_000;
const FAST_EMPTY_DELAY_MS = 1_000;
const MAX_WAIT_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_LOG_CAPTURE_BYTES = 64 * 1024;
const FALLBACK_NOTIFY_TIMEOUT_MS = 20_000;
const TYPING_ONCE_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 3_000;
const HARD_TIMEOUT_BUFFER_MS = 30_000;
const HARD_KILL_GRACE_MS = 5_000;

const VALID_MODE_SET: ReadonlySet<string> = new Set(DAEMON_VALID_MODES);
const BOT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

export type DaemonMode = (typeof DAEMON_VALID_MODES)[number];

export interface DaemonBotConfigRaw {
  id: string;
  enabled?: boolean;
  notifyScript?: string;
  envFile?: string;
  stateDir?: string;
  cwd: string;
  conversationId: string;
  mode?: DaemonMode | string;
  dangerouslySkipPermissions?: boolean;
  printTimeout?: string | number;
  debounceMs?: number;
  maxWaitMs?: number;
  typingIntervalMs?: number;
  extraInstruction?: string;
}

export interface DaemonConfigFile {
  bots: DaemonBotConfigRaw[];
  logsDir?: string;
  stateDir?: string;
  nodeBin?: string;
  agyBin?: string;
}

export interface ResolvedDaemonBotConfig {
  id: string;
  enabled: boolean;
  notifyScript?: string;
  envFile?: string;
  stateDir?: string;
  cwd: string;
  conversationId: string;
  mode: DaemonMode;
  dangerouslySkipPermissions: boolean;
  printTimeout: string;
  printTimeoutMs: number;
  debounceMs: number;
  maxWaitMs: number;
  typingIntervalMs: number;
  extraInstruction: string;
}

export interface ResolvedDaemonConfig {
  configPath: string;
  logsDir: string;
  stateDir: string;
  nodeBin: string;
  agyBin: string;
  bridgeBinPath: string;
  bots: ResolvedDaemonBotConfig[];
}

export interface DaemonIncomingAttachment {
  type?: string;
  path?: string;
  filePath?: string;
}

export interface DaemonIncomingReplyTo {
  messageId?: number | string | null;
  from?: string;
  mediaType?: string;
  fileName?: string;
  quote?: string;
  text?: string;
}

export interface DaemonIncomingEvent {
  type?: string;
  date?: string;
  timestamp?: string | number;
  from?: string;
  sender?: string;
  messageId?: number | string | null;
  replyTo?: DaemonIncomingReplyTo | null;
  callbackData?: string | number | boolean | null;
  text?: string;
  caption?: string;
  isVoice?: boolean;
  transcriptionProvider?: string;
  transcript?: string;
  photoPath?: string;
  photoPaths?: string[];
  voicePath?: string;
  voicePaths?: string[];
  audioPath?: string;
  videoPath?: string;
  videoPaths?: string[];
  documentPath?: string;
  animationPath?: string;
  filePath?: string;
  transcriptPath?: string;
  attachments?: Array<string | DaemonIncomingAttachment>;
  [key: string]: unknown;
}

export type DaemonBotRunStatus = 'idle' | 'running' | 'ok' | 'timeout' | 'error' | 'interrupted';

export interface DaemonBotStatus {
  id: string;
  enabled: boolean;
  conversationId: string;
  waitPid: number | null;
  agyPid: number | null;
  processing: boolean;
  queueLength: number;
  lastEventAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: DaemonBotRunStatus;
  lastRunDurationMs: number | null;
  lastError: string | null;
}

export interface DaemonStatusSnapshot {
  pid: number;
  startedAt: string;
  updatedAt: string;
  configPath: string;
  shuttingDown: boolean;
  bots: Record<string, DaemonBotStatus>;
}

export interface LoadDaemonConfigOptions {
  configPath: string;
  logsDir?: string;
  stateDir?: string;
  nodeBin?: string;
  agyBin?: string;
  bridgeBinPath?: string;
  env?: NodeJS.ProcessEnv;
  skipBinaryCheck?: boolean;
}

export interface RunDaemonOptions {
  configPath: string;
  dryRun?: boolean;
  logsDir?: string;
  stateDir?: string;
  nodeBin?: string;
  agyBin?: string;
  bridgeBinPath?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  signal?: AbortSignal;
  registerSignalHandlers?: boolean;
}

export interface BotQueueWorkerOptions<T> {
  processBatch: (items: T[]) => Promise<void>;
  isShuttingDown?: () => boolean;
  onStateChange?: () => void;
  onError?: (err: unknown) => void;
}

export class DaemonConfigError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(`Daemon config validation failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    this.name = 'DaemonConfigError';
    this.errors = errors;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Redact Telegram bot tokens from strings before logging or writing to disk.
 */
export function redactDaemonSecrets(text: string): string {
  if (!text) return '';
  return String(text)
    .replace(/\bbot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[REDACTED_TOKEN]');
}

/**
 * Redact secrets and keep at most `maxChars` trailing characters.
 */
export function truncateTail(text: string, maxChars = 4000): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) return '';
  const safe = redactDaemonSecrets(text || '').trim();
  if (safe.length <= limit) return safe;
  return `...[truncated ${safe.length - limit} chars]...\n${safe.slice(-limit)}`;
}

/**
 * Append a chunk to a rolling buffer capped at `maxBytes` UTF-8 bytes from the tail.
 */
export function appendTail(
  current: string,
  chunk: string,
  maxBytes = MAX_LOG_CAPTURE_BYTES,
): string {
  if (maxBytes <= 0) return '';
  const combined = current + chunk;
  const buf = Buffer.from(combined, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return combined;
  }
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

/**
 * Parse a duration value (number in seconds, or string with optional `ms|s|m|h` unit) into milliseconds.
 * Accepts `0` / `0s` as `0`. Throws a descriptive Error on invalid input.
 */
export function parseDurationMs(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Invalid duration (${value}): expected a finite non-negative number.`);
    }
    return Math.round(value * 1000);
  }

  if (typeof value !== 'string') {
    throw new Error(`Invalid duration (${String(value)}): expected a string or number.`);
  }

  const str = value.trim();
  if (!str) {
    throw new Error('Invalid duration: value must not be empty.');
  }
  if (str === '0' || str === '0s') {
    return 0;
  }

  const match = str.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i);
  if (!match) {
    throw new Error(
      `Invalid duration "${value}": expected a non-negative number with optional unit (ms, s, m, h).`,
    );
  }

  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`Invalid duration "${value}": amount must be finite and non-negative.`);
  }

  if (unit === 'ms') return Math.round(amount);
  if (unit === 's') return Math.round(amount * 1000);
  if (unit === 'm') return Math.round(amount * 60_000);
  if (unit === 'h') return Math.round(amount * 3_600_000);

  throw new Error(`Invalid duration unit in "${value}".`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeParsedPayload(parsed: unknown): DaemonIncomingEvent[] | null {
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is DaemonIncomingEvent => isPlainObject(item));
  }
  if (isPlainObject(parsed)) {
    if (Array.isArray(parsed.messages)) {
      return parsed.messages.filter((item): item is DaemonIncomingEvent => isPlainObject(item));
    }
    if (
      parsed.type !== undefined ||
      parsed.text !== undefined ||
      parsed.callbackData !== undefined
    ) {
      return [parsed as DaemonIncomingEvent];
    }
  }
  return null;
}

/**
 * Scan arbitrary text and extract top-level balanced `[...]` JSON array substrings.
 */
export function extractBalancedJsonArrays(text: string): string[] {
  const candidates: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '[') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '[' || ch === '{') {
        depth += 1;
      } else if (ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0 && ch === ']') {
          candidates.push(text.slice(start, i + 1));
          start = i;
          break;
        }
        if (depth <= 0) break;
      }
    }
  }
  return candidates;
}

/**
 * Noise-tolerant `--wait` stdout parser returning both parse status and extracted events.
 */
export function parseWaitEventsDetailed(stdout: string): {
  ok: boolean;
  events: DaemonIncomingEvent[];
} {
  const trimmed = (stdout || '').trim();
  if (!trimmed) {
    return { ok: true, events: [] };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const normalized = normalizeParsedPayload(parsed);
    if (normalized !== null) {
      return { ok: true, events: normalized };
    }
  } catch {
    // Fall through to noise-tolerant JSON array extraction
  }

  const candidates = extractBalancedJsonArrays(trimmed);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      const normalized = normalizeParsedPayload(parsed);
      if (normalized !== null) {
        return { ok: true, events: normalized };
      }
    } catch {
      // Keep scanning other candidates
    }
  }

  return { ok: false, events: [] };
}

/**
 * Noise-tolerant parser for `--wait` stdout JSON payloads.
 * Accepts empty output (`[]`), a JSON array, `{ messages: [...] }`, a single event object,
 * or noisy stdout containing balanced JSON arrays (scanned from last to first).
 */
export function parseWaitEvents(stdout: string): DaemonIncomingEvent[] {
  return parseWaitEventsDetailed(stdout).events;
}

function collectAttachments(event: DaemonIncomingEvent): string[] {
  const items: string[] = [];
  const singleFields: ReadonlyArray<readonly [string, unknown]> = [
    ['photo', event.photoPath],
    ['voice', event.voicePath],
    ['audio', event.audioPath],
    ['document', event.documentPath],
    ['video', event.videoPath],
    ['animation', event.animationPath],
    ['file', event.filePath],
    ['transcriptFile', event.transcriptPath],
  ];

  for (const [label, value] of singleFields) {
    if (typeof value === 'string' && value.trim()) {
      items.push(`${label}: ${value.trim()}`);
    }
  }

  const arrayFields: ReadonlyArray<readonly [string, unknown]> = [
    ['photo', event.photoPaths],
    ['voice', event.voicePaths],
    ['video', event.videoPaths],
  ];
  for (const [label, list] of arrayFields) {
    if (Array.isArray(list)) {
      for (const value of list) {
        if (typeof value === 'string' && value.trim()) {
          items.push(`${label}: ${value.trim()}`);
        }
      }
    }
  }

  if (Array.isArray(event.attachments)) {
    for (const att of event.attachments) {
      if (typeof att === 'string' && att.trim()) {
        items.push(`attachment: ${att.trim()}`);
      } else if (isPlainObject(att)) {
        const rawPath = typeof att.path === 'string' ? att.path : att.filePath;
        if (typeof rawPath === 'string' && rawPath.trim()) {
          const attType =
            typeof att.type === 'string' && att.type.trim() ? att.type.trim() : 'attachment';
          items.push(`${attType}: ${rawPath.trim()}`);
        }
      }
    }
  }

  return Array.from(new Set(items));
}

function formatReplySnippet(replyTo: DaemonIncomingReplyTo | null | undefined): string | null {
  if (!replyTo || typeof replyTo !== 'object') return null;
  const parts: string[] = [];
  if (replyTo.messageId !== undefined && replyTo.messageId !== null) {
    parts.push(`#${String(replyTo.messageId)}`);
  }
  if (typeof replyTo.from === 'string' && replyTo.from.trim()) {
    parts.push(`from ${replyTo.from.trim()}`);
  }
  if (typeof replyTo.mediaType === 'string' && replyTo.mediaType.trim()) {
    parts.push(`[${replyTo.mediaType.trim()}]`);
  }
  if (typeof replyTo.fileName === 'string' && replyTo.fileName.trim()) {
    parts.push(`file "${replyTo.fileName.trim()}"`);
  }

  const snippetSource = replyTo.quote || replyTo.text || '';
  const compact = String(snippetSource).replace(/\s+/g, ' ').trim();
  if (compact) {
    const clipped = compact.length > 280 ? `${compact.slice(0, 280)}…` : compact;
    parts.push(`"${clipped}"`);
  }

  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * Format a batch of incoming Telegram events into a structured prompt for `agy`.
 */
export function buildDaemonPrompt(
  bot: Pick<ResolvedDaemonBotConfig, 'id' | 'extraInstruction'>,
  events: DaemonIncomingEvent[],
): string {
  const lines: string[] = [`[Telegram -> ${bot.id}] Incoming events: ${events.length}`];

  events.forEach((event, idx) => {
    const type =
      typeof event.type === 'string' && event.type.trim() ? event.type.trim() : 'message';
    const rawTs = event.date ?? event.timestamp;
    const ts =
      rawTs !== undefined && rawTs !== null && String(rawTs).trim()
        ? String(rawTs).trim()
        : 'unknown-time';
    const rawSender = event.from ?? event.sender;
    const sender =
      typeof rawSender === 'string' && rawSender.trim() ? rawSender.trim() : 'unknown-sender';
    const msgId =
      event.messageId !== undefined && event.messageId !== null
        ? ` | messageId=${String(event.messageId)}`
        : '';

    lines.push('');
    lines.push(`### Event ${idx + 1} (${type})`);
    lines.push(`Time: ${ts} | From: ${sender}${msgId}`);

    const replySnippet = formatReplySnippet(event.replyTo);
    if (replySnippet) {
      lines.push(`Reply to message: ${replySnippet}`);
    }

    if (event.callbackData !== undefined && event.callbackData !== null) {
      lines.push(`Callback data: ${String(event.callbackData)}`);
    }

    const text =
      typeof event.text === 'string' && event.text.length > 0
        ? event.text
        : typeof event.caption === 'string' && event.caption.length > 0
          ? event.caption
          : '';
    if (text) {
      const voiceTag = event.isVoice
        ? event.transcriptionProvider
          ? ` (voice transcript via ${event.transcriptionProvider})`
          : ' (voice)'
        : '';
      lines.push(`Text${voiceTag}:`);
      lines.push(text);
    }

    if (
      typeof event.transcript === 'string' &&
      event.transcript.trim() &&
      event.transcript.trim() !== text.trim()
    ) {
      lines.push(`Transcript: ${event.transcript.trim()}`);
    }

    const attachments = collectAttachments(event);
    if (attachments.length > 0) {
      lines.push('Attachments (downloaded locally):');
      for (const att of attachments) {
        lines.push(`- ${att}`);
      }
    }
  });

  if (bot.extraInstruction.trim()) {
    lines.push('');
    lines.push('Instructions:');
    lines.push(bot.extraInstruction.trim());
  }

  return lines.join('\n');
}

/**
 * Drain and flatten all queued event batches into a single batch.
 */
export function coalesceQueuedBatches<T>(queue: T[][]): T[] {
  return queue.splice(0).flat();
}

/**
 * FIFO single-worker queue drainer that coalesces batches accumulated during an active run,
 * prevents concurrent runs for the same bot, and halts cleanly when shutting down.
 */
export class BotQueueWorker<T> {
  private readonly queue: T[][] = [];
  private readonly processBatch: (items: T[]) => Promise<void>;
  private readonly isShuttingDown: () => boolean;
  private readonly onStateChange: (() => void) | undefined;
  private readonly onError: ((err: unknown) => void) | undefined;
  private processing = false;
  private activeDrain: Promise<void> | null = null;

  constructor(options: BotQueueWorkerOptions<T>) {
    this.processBatch = options.processBatch;
    this.isShuttingDown = options.isShuttingDown ?? (() => false);
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  get isProcessing(): boolean {
    return this.processing;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  enqueue(batch: T[]): Promise<void> {
    if (batch.length > 0) {
      this.queue.push(batch);
      this.onStateChange?.();
    }
    return this.drain();
  }

  drain(): Promise<void> {
    if (this.activeDrain) {
      return this.activeDrain;
    }
    if (this.processing || this.queue.length === 0 || this.isShuttingDown()) {
      return Promise.resolve();
    }

    this.processing = true;
    this.onStateChange?.();

    const run = (async () => {
      try {
        while (this.queue.length > 0 && !this.isShuttingDown()) {
          const nextBatch = coalesceQueuedBatches(this.queue);
          this.onStateChange?.();
          if (nextBatch.length === 0) continue;
          try {
            await this.processBatch(nextBatch);
          } catch (err) {
            this.onError?.(err);
          }
        }
      } finally {
        this.processing = false;
        this.activeDrain = null;
        this.onStateChange?.();
      }
    })();

    this.activeDrain = run;
    return run;
  }

  clear(): void {
    this.queue.length = 0;
    this.onStateChange?.();
  }
}

/**
 * Resolve `bin/agy-telegram-bridge.mjs` relative to this module
 * (works from `dist/daemon.js`, `src/daemon.ts`, and `dist-test/src/daemon.js`).
 */
export function resolveBridgeBinPath(fromUrl: string = import.meta.url): string {
  const currentDir = path.dirname(fileURLToPath(fromUrl));
  const candidates = [
    path.resolve(currentDir, '../bin/agy-telegram-bridge.mjs'),
    path.resolve(currentDir, '../../bin/agy-telegram-bridge.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? path.resolve(currentDir, '../bin/agy-telegram-bridge.mjs');
}

/**
 * Construct a child process environment with a clean, deduplicated PATH
 * prepending `dirname(agyBin)`, `dirname(nodeBin)`, `/opt/homebrew/bin`, and `/usr/local/bin`.
 */
export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  nodeBin: string,
  agyBin: string,
): NodeJS.ProcessEnv {
  const delimiter = path.delimiter;
  const existingEntries = (baseEnv.PATH ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const agyDir = path.dirname(agyBin);
  const nodeDir = path.dirname(nodeBin);
  const preferredEntries = [
    agyDir,
    nodeDir,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...existingEntries,
    '/usr/bin',
    '/bin',
  ];

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const entry of preferredEntries) {
    if (!entry || entry === '.' || seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }

  return {
    ...baseEnv,
    PATH: deduped.join(delimiter),
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableInPath(binaryName: string, env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolve the `agy` CLI binary path from explicit override, `AGY_BIN`, PATH, or common Homebrew locations.
 */
export function resolveAgyBin(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const direct = explicit?.trim() || env.AGY_BIN?.trim();
  if (direct) {
    if (direct.includes(path.sep) || direct.startsWith('.')) {
      return path.resolve(direct);
    }
    return findExecutableInPath(direct, env) ?? direct;
  }

  const fromPath = findExecutableInPath('agy', env);
  if (fromPath) {
    return fromPath;
  }

  for (const fallback of ['/opt/homebrew/bin/agy', '/usr/local/bin/agy']) {
    if (isExecutableFile(fallback)) {
      return fallback;
    }
  }

  return '/opt/homebrew/bin/agy';
}

function resolveBinaryInput(rawValue: string, baseDir: string, env: NodeJS.ProcessEnv): string {
  const trimmed = rawValue.trim();
  if (trimmed.includes(path.sep) || trimmed.startsWith('.')) {
    return path.resolve(baseDir, trimmed);
  }
  return findExecutableInPath(trimmed, env) ?? trimmed;
}

/**
 * Load and validate a daemon `bots.json` config file (either an array or `{ bots: [...] }`).
 * Resolves all relative paths against `dirname(configPath)`.
 */
export function loadAndValidateDaemonConfig(
  options: LoadDaemonConfigOptions,
): ResolvedDaemonConfig {
  const env = options.env ?? process.env;
  const configPath = path.resolve(options.configPath);
  const configDir = path.dirname(configPath);
  const bridgeBinPath = options.bridgeBinPath
    ? path.resolve(options.bridgeBinPath)
    : resolveBridgeBinPath();

  const errors: string[] = [];

  if (!fs.existsSync(configPath)) {
    throw new DaemonConfigError([`Config file not found: ${configPath}`]);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new DaemonConfigError([`Invalid JSON in ${configPath}: ${message}`]);
  }

  const configObj = isPlainObject(raw) ? raw : null;
  const rawList = Array.isArray(raw)
    ? raw
    : configObj && Array.isArray(configObj.bots)
      ? configObj.bots
      : null;

  if (!rawList) {
    throw new DaemonConfigError([
      `Config must be a JSON array of bots (or { "bots": [...] }): ${configPath}`,
    ]);
  }

  let fileLogsDir: string | undefined;
  let fileStateDir: string | undefined;
  let fileNodeBin: string | undefined;
  let fileAgyBin: string | undefined;

  if (configObj) {
    if (configObj.logsDir !== undefined) {
      if (typeof configObj.logsDir !== 'string' || !configObj.logsDir.trim()) {
        errors.push('logsDir must be a non-empty string');
      } else {
        fileLogsDir = path.resolve(configDir, configObj.logsDir.trim());
      }
    }
    if (configObj.stateDir !== undefined) {
      if (typeof configObj.stateDir !== 'string' || !configObj.stateDir.trim()) {
        errors.push('stateDir must be a non-empty string');
      } else {
        fileStateDir = path.resolve(configDir, configObj.stateDir.trim());
      }
    }
    if (configObj.nodeBin !== undefined) {
      if (typeof configObj.nodeBin !== 'string' || !configObj.nodeBin.trim()) {
        errors.push('nodeBin must be a non-empty string');
      } else {
        fileNodeBin = resolveBinaryInput(configObj.nodeBin, configDir, env);
      }
    }
    if (configObj.agyBin !== undefined) {
      if (typeof configObj.agyBin !== 'string' || !configObj.agyBin.trim()) {
        errors.push('agyBin must be a non-empty string');
      } else {
        fileAgyBin = resolveBinaryInput(configObj.agyBin, configDir, env);
      }
    }
  }

  const logsDir = options.logsDir
    ? path.resolve(options.logsDir)
    : (fileLogsDir ?? path.join(configDir, 'logs'));
  const stateDir = options.stateDir
    ? path.resolve(options.stateDir)
    : (fileStateDir ?? path.join(configDir, 'state'));
  const nodeBin = options.nodeBin
    ? resolveBinaryInput(options.nodeBin, process.cwd(), env)
    : (fileNodeBin ??
      (env.NODE_BIN?.trim()
        ? resolveBinaryInput(env.NODE_BIN, process.cwd(), env)
        : process.execPath));
  const agyBin = options.agyBin
    ? resolveBinaryInput(options.agyBin, process.cwd(), env)
    : (fileAgyBin ?? resolveAgyBin(undefined, env));

  if (!options.skipBinaryCheck) {
    if (!isExecutableFile(nodeBin)) {
      errors.push(`Node binary is missing or not executable: ${nodeBin}`);
    }
    if (!isExecutableFile(agyBin)) {
      errors.push(`Antigravity CLI binary is missing or not executable: ${agyBin}`);
    }
  }

  const seenIds = new Set<string>();
  const bots: ResolvedDaemonBotConfig[] = [];

  rawList.forEach((item, index) => {
    const prefix = `bots[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be an object`);
      return;
    }

    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || !BOT_ID_PATTERN.test(id)) {
      errors.push(`${prefix}.id must match /^[a-zA-Z0-9._-]+$/`);
    } else if (seenIds.has(id)) {
      errors.push(`Duplicate bot id: ${id}`);
    } else {
      seenIds.add(id);
    }

    let enabled = true;
    if (item.enabled !== undefined) {
      if (typeof item.enabled !== 'boolean') {
        errors.push(`${prefix}.enabled must be a boolean`);
      } else {
        enabled = item.enabled;
      }
    }

    let notifyScript: string | undefined;
    if (item.notifyScript !== undefined) {
      if (typeof item.notifyScript !== 'string' || !item.notifyScript.trim()) {
        errors.push(`${prefix}.notifyScript must be a non-empty string`);
      } else {
        notifyScript = path.resolve(configDir, item.notifyScript.trim());
      }
    }

    let envFile: string | undefined;
    if (item.envFile !== undefined) {
      if (typeof item.envFile !== 'string' || !item.envFile.trim()) {
        errors.push(`${prefix}.envFile must be a non-empty string`);
      } else {
        envFile = path.resolve(configDir, item.envFile.trim());
      }
    }

    if (!notifyScript && !envFile) {
      errors.push(`${prefix} must specify at least one of notifyScript or envFile`);
    }

    let botStateDir: string | undefined;
    if (item.stateDir !== undefined) {
      if (typeof item.stateDir !== 'string' || !item.stateDir.trim()) {
        errors.push(`${prefix}.stateDir must be a non-empty string`);
      } else {
        botStateDir = path.resolve(configDir, item.stateDir.trim());
      }
    } else if (envFile && id) {
      botStateDir = path.join(stateDir, 'bots', id);
    }

    const cwd =
      typeof item.cwd === 'string' && item.cwd.trim()
        ? path.resolve(configDir, item.cwd.trim())
        : '';
    if (!cwd) {
      errors.push(`${prefix}.cwd is required`);
    }

    const conversationId =
      typeof item.conversationId === 'string' ? item.conversationId.trim() : '';
    if (!conversationId) {
      errors.push(`${prefix}.conversationId is required`);
    }

    let mode: DaemonMode = 'auto';
    if (item.mode !== undefined) {
      if (typeof item.mode !== 'string' || !VALID_MODE_SET.has(item.mode.trim())) {
        errors.push(`${prefix}.mode must be one of: ${DAEMON_VALID_MODES.join(', ')}`);
      } else {
        mode = item.mode.trim() as DaemonMode;
      }
    }

    let dangerouslySkipPermissions = false;
    if (item.dangerouslySkipPermissions !== undefined) {
      if (typeof item.dangerouslySkipPermissions !== 'boolean') {
        errors.push(`${prefix}.dangerouslySkipPermissions must be a boolean`);
      } else {
        dangerouslySkipPermissions = item.dangerouslySkipPermissions;
      }
    }

    let printTimeout = DEFAULT_PRINT_TIMEOUT;
    let printTimeoutMs = parseDurationMs(DEFAULT_PRINT_TIMEOUT);
    if (item.printTimeout !== undefined) {
      if (typeof item.printTimeout !== 'string' && typeof item.printTimeout !== 'number') {
        errors.push(`${prefix}.printTimeout must be a duration string or number of seconds`);
      } else {
        try {
          printTimeoutMs = parseDurationMs(item.printTimeout);
          printTimeout =
            typeof item.printTimeout === 'number'
              ? `${item.printTimeout}s`
              : item.printTimeout.trim();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${prefix}.printTimeout is invalid: ${message}`);
        }
      }
    }

    let debounceMs = DEFAULT_DEBOUNCE_MS;
    if (item.debounceMs !== undefined) {
      if (
        typeof item.debounceMs !== 'number' ||
        !Number.isInteger(item.debounceMs) ||
        item.debounceMs < 0
      ) {
        errors.push(`${prefix}.debounceMs must be an integer >= 0`);
      } else {
        debounceMs = item.debounceMs;
      }
    }

    let maxWaitMs = DEFAULT_MAX_WAIT_MS;
    if (item.maxWaitMs !== undefined) {
      if (typeof item.maxWaitMs !== 'number' || !Number.isInteger(item.maxWaitMs)) {
        errors.push(`${prefix}.maxWaitMs must be an integer >= debounceMs (${debounceMs})`);
      } else {
        maxWaitMs = item.maxWaitMs;
      }
    }
    if (maxWaitMs < debounceMs) {
      errors.push(`${prefix}.maxWaitMs (${maxWaitMs}) must be >= debounceMs (${debounceMs})`);
    }

    let typingIntervalMs = DEFAULT_TYPING_INTERVAL_MS;
    if (item.typingIntervalMs !== undefined) {
      if (
        typeof item.typingIntervalMs !== 'number' ||
        !Number.isInteger(item.typingIntervalMs) ||
        item.typingIntervalMs < 1000
      ) {
        errors.push(`${prefix}.typingIntervalMs must be an integer >= 1000`);
      } else {
        typingIntervalMs = item.typingIntervalMs;
      }
    }

    let extraInstruction = '';
    if (item.extraInstruction !== undefined) {
      if (typeof item.extraInstruction !== 'string') {
        errors.push(`${prefix}.extraInstruction must be a string`);
      } else {
        extraInstruction = item.extraInstruction.trim();
      }
    }

    if (enabled) {
      if (notifyScript) {
        try {
          if (!fs.statSync(notifyScript).isFile()) {
            errors.push(`${prefix}.notifyScript is not a file: ${notifyScript}`);
          }
        } catch {
          errors.push(`${prefix}.notifyScript does not exist: ${notifyScript}`);
        }
      }
      if (envFile) {
        try {
          if (!fs.statSync(envFile).isFile()) {
            errors.push(`${prefix}.envFile is not a file: ${envFile}`);
          }
        } catch {
          errors.push(`${prefix}.envFile does not exist: ${envFile}`);
        }
      }
      if (cwd) {
        try {
          if (!fs.statSync(cwd).isDirectory()) {
            errors.push(`${prefix}.cwd is not a directory: ${cwd}`);
          }
        } catch {
          errors.push(`${prefix}.cwd does not exist: ${cwd}`);
        }
      }
    }

    const resolvedBot: ResolvedDaemonBotConfig = {
      id,
      enabled,
      ...(notifyScript !== undefined ? { notifyScript } : {}),
      ...(envFile !== undefined ? { envFile } : {}),
      ...(botStateDir !== undefined ? { stateDir: botStateDir } : {}),
      cwd,
      conversationId,
      mode,
      dangerouslySkipPermissions,
      printTimeout,
      printTimeoutMs,
      debounceMs,
      maxWaitMs,
      typingIntervalMs,
      extraInstruction,
    };

    bots.push(resolvedBot);
  });

  if (bots.filter((b) => b.enabled).length === 0) {
    errors.push('No enabled bots found in config');
  }

  if (errors.length > 0) {
    throw new DaemonConfigError(errors);
  }

  return {
    configPath,
    logsDir,
    stateDir,
    nodeBin,
    agyBin,
    bridgeBinPath,
    bots,
  };
}

/**
 * Build the `node` argv list to invoke the Telegram bridge for a specific bot.
 */
export function buildBridgeCommandArgs(
  bot: Pick<ResolvedDaemonBotConfig, 'notifyScript' | 'envFile' | 'stateDir'>,
  bridgeBinPath: string,
  args: string[],
): string[] {
  if (bot.notifyScript) {
    return [bot.notifyScript, ...args];
  }
  const prefix = [bridgeBinPath];
  if (bot.envFile) {
    prefix.push('--env-file', bot.envFile);
  }
  if (bot.stateDir) {
    prefix.push('--state-dir', bot.stateDir);
  }
  return [...prefix, ...args];
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function killChildSafely(child: ChildProcess | null, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    // Process may have exited already
  }
}

interface BotRuntimeState {
  bot: ResolvedDaemonBotConfig;
  waitChild: ChildProcess | null;
  waitPid: number | null;
  agyChild: ChildProcess | null;
  agyPid: number | null;
  stopTyping: (() => void) | null;
  worker: BotQueueWorker<DaemonIncomingEvent>;
  lastEventAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: DaemonBotRunStatus;
  lastRunDurationMs: number | null;
  lastError: string | null;
  backoffIndex: number;
}

interface WaitProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  spawnError: Error | null;
  durationMs: number;
}

interface AgyProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: Error | null;
}

/**
 * Run the multi-bot Telegram daemon (or validate config when `dryRun: true`).
 * Returns `0` on clean exit/dry-run validation, or `1` on config errors.
 */
export async function runDaemon(options: RunDaemonOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;

  let config: ResolvedDaemonConfig;
  try {
    const loadOpts: LoadDaemonConfigOptions = {
      configPath: options.configPath,
      env,
      ...(options.logsDir !== undefined ? { logsDir: options.logsDir } : {}),
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      ...(options.nodeBin !== undefined ? { nodeBin: options.nodeBin } : {}),
      ...(options.agyBin !== undefined ? { agyBin: options.agyBin } : {}),
      ...(options.bridgeBinPath !== undefined ? { bridgeBinPath: options.bridgeBinPath } : {}),
    };
    config = loadAndValidateDaemonConfig(loadOpts);
  } catch (err) {
    const errList =
      err instanceof DaemonConfigError
        ? err.errors
        : [err instanceof Error ? err.message : String(err)];

    if (options.dryRun) {
      stderr.write('Dry-run validation FAILED:\n');
      for (const message of errList) {
        stderr.write(`  - ${redactDaemonSecrets(message)}\n`);
      }
      return 1;
    }

    for (const message of errList) {
      stderr.write(
        `[${nowIso()}] [ERROR] Config validation error: ${redactDaemonSecrets(message)}\n`,
      );
    }
    return 1;
  }

  if (options.dryRun) {
    const enabledBots = config.bots.filter((b) => b.enabled);
    stdout.write(
      [
        'Dry-run validation OK:',
        `  config: ${config.configPath}`,
        `  node:   ${config.nodeBin}`,
        `  agy:    ${config.agyBin}`,
        `  logs:   ${config.logsDir}`,
        `  state:  ${config.stateDir}`,
        `  bots:   ${config.bots.length} total, ${enabledBots.length} enabled`,
        ...enabledBots.map((b) => {
          const transport = b.notifyScript
            ? `script=${b.notifyScript}`
            : `envFile=${b.envFile ?? ''}`;
          return `    - ${b.id}: ${transport}, cwd=${b.cwd}, conversation=${b.conversationId}, mode=${b.mode}, timeout=${b.printTimeout}, debounce=${b.debounceMs}ms, maxWait=${b.maxWaitMs}ms`;
        }),
        '',
      ].join('\n'),
    );
    return 0;
  }

  const daemonLogPath = path.join(config.logsDir, 'daemon.log');
  const statusFilePath = path.join(config.stateDir, 'status.json');
  const childProcessEnv = buildChildEnv(env, config.nodeBin, config.agyBin);
  const startedAt = nowIso();
  const shutdownController = new AbortController();
  const activeChildren = new Set<ChildProcess>();

  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  function ensureRuntimeDirs(): void {
    fs.mkdirSync(config.logsDir, { recursive: true });
    fs.mkdirSync(config.stateDir, { recursive: true });
    for (const bot of config.bots) {
      if (bot.enabled && bot.stateDir) {
        fs.mkdirSync(bot.stateDir, { recursive: true });
      }
    }
  }

  function logLine(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    const line = `[${nowIso()}] [${level}] ${redactDaemonSecrets(message)}\n`;
    try {
      fs.appendFileSync(daemonLogPath, line, 'utf8');
    } catch {
      // Ignore disk logging failure if stdout/stderr is still available
    }
    if (level === 'ERROR' || level === 'WARN') {
      stderr.write(line);
    } else {
      stdout.write(line);
    }
  }

  function logBotError(botId: string, details: string): void {
    const errPath = path.join(config.logsDir, `${botId}.err.log`);
    const block = `\n=== [${nowIso()}] bot=${botId} ===\n${redactDaemonSecrets(details).trim()}\n`;
    try {
      fs.appendFileSync(errPath, block, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine('ERROR', `Failed to write ${errPath}: ${msg}`);
    }
  }

  function trackChild(child: ChildProcess): void {
    activeChildren.add(child);
    const untrack = () => {
      activeChildren.delete(child);
    };
    child.once('close', untrack);
    child.once('error', untrack);
  }

  const botStates: BotRuntimeState[] = [];

  function writeStatus(): void {
    const botsSnapshot: Record<string, DaemonBotStatus> = {};
    for (const s of botStates) {
      botsSnapshot[s.bot.id] = {
        id: s.bot.id,
        enabled: s.bot.enabled,
        conversationId: s.bot.conversationId,
        waitPid: s.waitPid,
        agyPid: s.agyPid,
        processing: s.worker.isProcessing,
        queueLength: s.worker.queueLength,
        lastEventAt: s.lastEventAt,
        lastRunAt: s.lastRunAt,
        lastRunStatus: s.lastRunStatus,
        lastRunDurationMs: s.lastRunDurationMs,
        lastError: s.lastError,
      };
    }

    const snapshot: DaemonStatusSnapshot = {
      pid: process.pid,
      startedAt,
      updatedAt: nowIso(),
      configPath: config.configPath,
      shuttingDown,
      bots: botsSnapshot,
    };

    const tmpPath = `${statusFilePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, statusFilePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine('WARN', `Failed to update status.json: ${msg}`);
    }
  }

  async function sendFallbackNotice(
    bot: ResolvedDaemonBotConfig,
    reasonLabel: string,
  ): Promise<void> {
    if (shuttingDown) return;
    const notice = `⚠️ Failed to process message (${reasonLabel}). Details saved to logs/${bot.id}.err.log — please try again.`;
    const bridgeArgs = buildBridgeCommandArgs(bot, config.bridgeBinPath, ['--text', notice]);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      let stderrBuf = '';
      const child = spawn(config.nodeBin, bridgeArgs, {
        cwd: bot.cwd,
        env: childProcessEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      trackChild(child);

      const timer = setTimeout(() => {
        killChildSafely(child, 'SIGTERM');
        logLine('WARN', `[${bot.id}] Fallback notice timed out`);
        done();
      }, FALLBACK_NOTIFY_TIMEOUT_MS);

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf = appendTail(stderrBuf, chunk.toString('utf8'), 4096);
      });

      child.on('error', (err) => {
        logLine('WARN', `[${bot.id}] Fallback notice spawn error: ${err.message}`);
        done();
      });

      child.on('close', (code) => {
        if (code !== 0) {
          logLine(
            'WARN',
            `[${bot.id}] Fallback notice exited with code ${String(code)}: ${truncateTail(stderrBuf, 400)}`,
          );
        }
        done();
      });
    });
  }

  function startTypingLoop(state: BotRuntimeState): () => void {
    const { bot } = state;
    const typingArgs = buildBridgeCommandArgs(bot, config.bridgeBinPath, ['--typing-once']);
    let stopped = false;
    let inflight: ChildProcess | null = null;
    let inflightKillTimer: NodeJS.Timeout | null = null;

    const pulse = () => {
      if (stopped || shuttingDown) return;
      if (inflight && inflight.exitCode === null && inflight.signalCode === null) return;

      const child = spawn(config.nodeBin, typingArgs, {
        cwd: bot.cwd,
        env: childProcessEnv,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      trackChild(child);
      inflight = child;

      const killTimer = setTimeout(() => {
        killChildSafely(child, 'SIGTERM');
      }, TYPING_ONCE_TIMEOUT_MS);
      inflightKillTimer = killTimer;

      const clearInflight = () => {
        clearTimeout(killTimer);
        if (inflightKillTimer === killTimer) inflightKillTimer = null;
        if (inflight === child) inflight = null;
      };

      child.once('close', clearInflight);
      child.once('error', clearInflight);
    };

    pulse();
    const interval = setInterval(pulse, bot.typingIntervalMs);

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      if (inflightKillTimer) {
        clearTimeout(inflightKillTimer);
        inflightKillTimer = null;
      }
      if (inflight) {
        killChildSafely(inflight, 'SIGTERM');
        inflight = null;
      }
      if (state.stopTyping === stop) {
        state.stopTyping = null;
      }
    };

    state.stopTyping = stop;
    return stop;
  }

  async function runAgyBatch(state: BotRuntimeState, events: DaemonIncomingEvent[]): Promise<void> {
    const { bot } = state;
    const prompt = buildDaemonPrompt(bot, events);
    const args = [
      '--resume',
      bot.conversationId,
      '--mode',
      bot.mode,
      ...(bot.dangerouslySkipPermissions ? ['--dangerously-skip-permissions'] : []),
      '--print-timeout',
      bot.printTimeout,
      '-p',
      prompt,
    ];

    const startMs = Date.now();
    state.lastRunAt = nowIso();
    state.lastRunStatus = 'running';
    state.lastError = null;
    writeStatus();

    const hardTimeoutMs = bot.printTimeoutMs > 0 ? bot.printTimeoutMs + HARD_TIMEOUT_BUFFER_MS : 0;

    logLine(
      'INFO',
      `[${bot.id}] Dispatching ${events.length} event(s) to agy --resume ${bot.conversationId}`,
    );

    const stopTyping = startTypingLoop(state);
    let result: AgyProcessResult;
    try {
      result = await new Promise<AgyProcessResult>((resolve) => {
        let outBuf = '';
        let errBuf = '';
        let timedOut = false;
        let spawnError: Error | null = null;
        let hardTimer: NodeJS.Timeout | null = null;
        let killTimer: NodeJS.Timeout | null = null;

        const child = spawn(config.agyBin, args, {
          cwd: bot.cwd,
          env: childProcessEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        trackChild(child);

        state.agyChild = child;
        state.agyPid = child.pid ?? null;
        writeStatus();

        if (hardTimeoutMs > 0) {
          hardTimer = setTimeout(() => {
            timedOut = true;
            killChildSafely(child, 'SIGTERM');
            killTimer = setTimeout(() => killChildSafely(child, 'SIGKILL'), HARD_KILL_GRACE_MS);
          }, hardTimeoutMs);
        }

        child.stdout.on('data', (chunk: Buffer) => {
          outBuf = appendTail(outBuf, chunk.toString('utf8'), MAX_LOG_CAPTURE_BYTES);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          errBuf = appendTail(errBuf, chunk.toString('utf8'), MAX_LOG_CAPTURE_BYTES);
        });

        child.on('error', (err) => {
          spawnError = err;
        });

        child.on('close', (code, signal) => {
          if (hardTimer) clearTimeout(hardTimer);
          if (killTimer) clearTimeout(killTimer);
          state.agyChild = null;
          state.agyPid = null;
          resolve({ code, signal, stdout: outBuf, stderr: errBuf, timedOut, spawnError });
        });
      });
    } finally {
      stopTyping();
    }

    const durationMs = Date.now() - startMs;
    state.lastRunDurationMs = durationMs;

    if (shuttingDown && (result.signal === 'SIGTERM' || result.signal === 'SIGKILL')) {
      state.lastRunStatus = 'interrupted';
      writeStatus();
      return;
    }

    const failed =
      Boolean(result.spawnError) || result.timedOut || result.code !== 0 || Boolean(result.signal);

    if (!failed) {
      state.lastRunStatus = 'ok';
      state.lastError = null;
      logLine('INFO', `[${bot.id}] agy completed cleanly in ${durationMs}ms`);
      writeStatus();
      return;
    }

    const reasonLabel = result.timedOut
      ? `timeout > ${bot.printTimeout}`
      : result.spawnError
        ? `spawn error: ${result.spawnError.message}`
        : result.signal
          ? `signal ${result.signal}`
          : `exit code ${String(result.code)}`;

    state.lastRunStatus = result.timedOut ? 'timeout' : 'error';
    state.lastError = reasonLabel;
    writeStatus();

    const errDetails = [
      `conversationId: ${bot.conversationId}`,
      `durationMs: ${durationMs}`,
      `exitCode: ${String(result.code)}`,
      `signal: ${result.signal ?? 'none'}`,
      `timedOut: ${String(result.timedOut)}`,
      result.spawnError ? `spawnError: ${result.spawnError.message}` : null,
      '--- stderr (tail) ---',
      truncateTail(result.stderr, 4000) || '(empty)',
      '--- stdout (tail) ---',
      truncateTail(result.stdout, 2000) || '(empty)',
    ]
      .filter((line): line is string => line !== null)
      .join('\n');

    logBotError(bot.id, errDetails);
    logLine('ERROR', `[${bot.id}] agy failed (${reasonLabel}) in ${durationMs}ms`);

    if (!shuttingDown) {
      await sendFallbackNotice(bot, reasonLabel);
    }
  }

  for (const bot of config.bots) {
    const state: BotRuntimeState = {
      bot,
      waitChild: null,
      waitPid: null,
      agyChild: null,
      agyPid: null,
      stopTyping: null,
      worker: null as unknown as BotQueueWorker<DaemonIncomingEvent>,
      lastEventAt: null,
      lastRunAt: null,
      lastRunStatus: 'idle',
      lastRunDurationMs: null,
      lastError: null,
      backoffIndex: 0,
    };

    state.worker = new BotQueueWorker<DaemonIncomingEvent>({
      processBatch: (batch) => runAgyBatch(state, batch),
      isShuttingDown: () => shuttingDown,
      onStateChange: () => writeStatus(),
      onError: (err) => {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
        state.lastRunStatus = 'error';
        state.lastError = message;
        logBotError(bot.id, `Unexpected worker error: ${stack}`);
        logLine('ERROR', `[${bot.id}] Queue worker exception: ${message}`);
      },
    });

    botStates.push(state);
  }

  function runSingleWait(state: BotRuntimeState): Promise<WaitProcessResult> {
    const { bot } = state;
    const waitArgs = buildBridgeCommandArgs(bot, config.bridgeBinPath, [
      '--wait',
      '--no-auto-typing',
      '--debounce',
      String(bot.debounceMs),
      '--max-wait',
      String(bot.maxWaitMs),
    ]);

    return new Promise<WaitProcessResult>((resolve) => {
      const startMs = Date.now();
      let outBuf = '';
      let outBytes = 0;
      let errBuf = '';
      let stdoutTruncated = false;
      let spawnError: Error | null = null;

      const child = spawn(config.nodeBin, waitArgs, {
        cwd: bot.cwd,
        env: childProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      trackChild(child);

      state.waitChild = child;
      state.waitPid = child.pid ?? null;
      writeStatus();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutTruncated) return;
        const text = chunk.toString('utf8');
        const chunkBytes = Buffer.byteLength(text, 'utf8');
        if (outBytes + chunkBytes > MAX_WAIT_STDOUT_BYTES) {
          stdoutTruncated = true;
          return;
        }
        outBytes += chunkBytes;
        outBuf += text;
      });

      child.stderr.on('data', (chunk: Buffer) => {
        errBuf = appendTail(errBuf, chunk.toString('utf8'), MAX_LOG_CAPTURE_BYTES);
      });

      child.on('error', (err) => {
        spawnError = err;
      });

      child.on('close', (code, signal) => {
        state.waitChild = null;
        state.waitPid = null;
        writeStatus();
        resolve({
          code,
          signal,
          stdout: outBuf,
          stderr: errBuf,
          stdoutTruncated,
          spawnError,
          durationMs: Date.now() - startMs,
        });
      });
    });
  }

  async function pollLoop(state: BotRuntimeState): Promise<void> {
    const { bot } = state;
    const transportDesc = bot.notifyScript
      ? `script=${bot.notifyScript}`
      : `envFile=${bot.envFile ?? ''}`;
    logLine('INFO', `[${bot.id}] Polling loop started (${transportDesc})`);

    while (!shuttingDown) {
      const res = await runSingleWait(state);
      if (shuttingDown) break;

      if (!res.spawnError && res.code === 0 && !res.signal) {
        if (res.durationMs > BACKOFF_RESET_MS) {
          state.backoffIndex = 0;
        }

        if (res.stdoutTruncated) {
          logLine(
            'WARN',
            `[${bot.id}] --wait stdout exceeded ${MAX_WAIT_STDOUT_BYTES} bytes; ignoring oversized payload`,
          );
          continue;
        }

        const parsed = parseWaitEventsDetailed(res.stdout);
        if (!parsed.ok) {
          logLine(
            'WARN',
            `[${bot.id}] Could not parse --wait JSON output (ignoring): ${truncateTail(res.stdout, 300)}`,
          );
          await sleepAbortable(FAST_EMPTY_DELAY_MS, shutdownController.signal);
          continue;
        }

        if (parsed.events.length > 0) {
          state.lastEventAt = nowIso();
          logLine(
            'INFO',
            `[${bot.id}] Enqueued ${parsed.events.length} event(s) (queue=${state.worker.queueLength + 1}); restarting --wait`,
          );
          void state.worker.enqueue(parsed.events);
          continue;
        }

        if (res.durationMs < 2_000) {
          await sleepAbortable(FAST_EMPTY_DELAY_MS, shutdownController.signal);
        }
        continue;
      }

      const delayIndex = Math.min(state.backoffIndex, DEFAULT_BACKOFF_MS.length - 1);
      const delayMs = DEFAULT_BACKOFF_MS[delayIndex] ?? 30_000;
      state.backoffIndex = Math.min(state.backoffIndex + 1, DEFAULT_BACKOFF_MS.length - 1);

      const errReason = res.spawnError
        ? `spawn error: ${res.spawnError.message}`
        : res.signal
          ? `signal ${res.signal}`
          : `exit code ${String(res.code)}`;

      state.lastError = `wait failed (${errReason})`;
      writeStatus();

      logLine(
        'WARN',
        `[${bot.id}] --wait ended abnormally (${errReason}, duration=${res.durationMs}ms). Retrying in ${delayMs}ms. stderr=${truncateTail(res.stderr, 500) || '(empty)'}`,
      );

      await sleepAbortable(delayMs, shutdownController.signal);
    }

    logLine('INFO', `[${bot.id}] Polling loop stopped`);
  }

  function shutdown(signalName: string): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownController.abort();
    logLine('INFO', `Received ${signalName}; shutting down gracefully...`);
    writeStatus();

    shutdownPromise = (async () => {
      for (const s of botStates) {
        s.worker.clear();
        s.stopTyping?.();
      }

      const liveChildren: ChildProcess[] = [];
      for (const child of activeChildren) {
        if (child.exitCode === null && child.signalCode === null) {
          liveChildren.push(child);
          killChildSafely(child, 'SIGTERM');
        }
      }

      if (liveChildren.length > 0) {
        await Promise.race([
          Promise.all(
            liveChildren.map(
              (child) =>
                new Promise<void>((resolve) => {
                  if (child.exitCode !== null || child.signalCode !== null) {
                    resolve();
                    return;
                  }
                  child.once('close', () => resolve());
                  child.once('error', () => resolve());
                }),
            ),
          ),
          new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
        ]);

        for (const child of liveChildren) {
          killChildSafely(child, 'SIGKILL');
        }
      }

      for (const s of botStates) {
        s.waitChild = null;
        s.waitPid = null;
        s.agyChild = null;
        s.agyPid = null;
        s.stopTyping = null;
      }

      writeStatus();
      logLine('INFO', 'Shutdown complete.');
    })();

    return shutdownPromise;
  }

  ensureRuntimeDirs();
  writeStatus();

  const onSigint = () => {
    void shutdown('SIGINT');
  };
  const onSigterm = () => {
    void shutdown('SIGTERM');
  };
  const onExternalAbort = () => {
    void shutdown('ABORT');
  };

  const registerSignals = options.registerSignalHandlers !== false;
  if (registerSignals) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  if (options.signal) {
    if (options.signal.aborted) {
      void shutdown('ABORT');
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const enabledStates = botStates.filter((s) => s.bot.enabled);
    let chromeAccess = 'not_applicable';

    if (process.platform === 'darwin') {
      const homeDir = env.HOME || os.homedir();
      const chromePortPath = path.join(
        homeDir,
        'Library',
        'Application Support',
        'Google',
        'Chrome',
        'DevToolsActivePort',
      );
      try {
        fs.accessSync(chromePortPath, fs.constants.R_OK);
        chromeAccess = 'ok';
      } catch (err) {
        const errCode = (err as NodeJS.ErrnoException)?.code;
        const errMsg = err instanceof Error ? err.message : String(err);
        chromeAccess = errCode === 'ENOENT' ? 'no_port_file' : `blocked (${errCode ?? errMsg})`;
      }
    }

    logLine(
      'INFO',
      `agy-telegram-bridge daemon started (pid=${process.pid}, chromeAccess=${chromeAccess}, enabledBots=${enabledStates.map((s) => s.bot.id).join(',')})`,
    );

    const announceMarker = path.join(config.stateDir, '.announce_restart');
    const primaryState = enabledStates[0];
    if (fs.existsSync(announceMarker) && primaryState) {
      try {
        fs.unlinkSync(announceMarker);
      } catch {
        // Ignore unlink race
      }
      const primaryBot = primaryState.bot;
      const chromeLine =
        chromeAccess === 'ok'
          ? '✅ Chrome DevToolsActivePort access is OK.'
          : chromeAccess === 'no_port_file'
            ? '⚠️ Chrome DevToolsActivePort file not found (remote debugging may be off).'
            : chromeAccess === 'not_applicable'
              ? 'ℹ️ Chrome macOS DevToolsActivePort check skipped on non-macOS.'
              : `❌ Chrome access blocked (${chromeAccess}). Check Full Disk Access for ${config.nodeBin}.`;
      const msg = `🔄 Telegram bridge daemon restarted (pid ${process.pid}).\n${chromeLine}`;
      const announceArgs = buildBridgeCommandArgs(primaryBot, config.bridgeBinPath, [
        '--text',
        msg,
      ]);
      const child = spawn(config.nodeBin, announceArgs, {
        cwd: primaryBot.cwd,
        env: childProcessEnv,
        stdio: 'ignore',
      });
      trackChild(child);
    }

    await Promise.all(enabledStates.map((s) => pollLoop(s)));

    if (shutdownPromise) {
      await shutdownPromise;
    } else {
      await shutdown('COMPLETE');
    }

    return 0;
  } finally {
    if (registerSignals) {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
