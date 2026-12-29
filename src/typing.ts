import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_ACTIONS } from './types.js';
import type {
  ChatAction,
  StartTypingHeartbeatOptions,
  StartTypingHeartbeatResult,
  StopTypingHeartbeatOptions,
  StopTypingHeartbeatResult,
  TelegramApiError,
  TypingController,
  TypingStateFile,
} from './types.js';

export const TYPING_STATE_FILENAME = 'typing.json';
export const DEFAULT_TYPING_ACTION: ChatAction = 'typing';
export const DEFAULT_TYPING_TIMEOUT_SEC = 120;
export const MIN_TYPING_TIMEOUT_SEC = 5;
export const MAX_TYPING_TIMEOUT_SEC = 1800;
export const DEFAULT_TYPING_INTERVAL_MS = 4000;
export const FATAL_TYPING_TELEGRAM_CODES = new Set<number>([400, 401, 403, 404]);

const CHAT_ACTION_SET: ReadonlySet<string> = new Set(CHAT_ACTIONS);

/**
 * Type guard verifying whether a string is a valid Telegram `sendChatAction` action.
 */
export function isChatAction(value: string): value is ChatAction {
  return CHAT_ACTION_SET.has(value);
}

/**
 * Returns true if a Telegram API error should immediately stop the typing heartbeat worker
 * (HTTP or Telegram error codes 400, 401, 403, 404).
 */
export function isFatalTypingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const apiErr = err as TelegramApiError;
  return (
    (typeof apiErr.statusCode === 'number' && FATAL_TYPING_TELEGRAM_CODES.has(apiErr.statusCode)) ||
    (typeof apiErr.telegramCode === 'number' &&
      FATAL_TYPING_TELEGRAM_CODES.has(apiErr.telegramCode))
  );
}

/**
 * Resolve the path to the typing state file (`<stateDir>/typing.json`).
 */
export function getTypingStatePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), TYPING_STATE_FILENAME);
}

/**
 * Resolve the compiled typing worker entrypoint relative to this module (never via `process.argv[1]`).
 */
export function resolveTypingWorkerPath(): string {
  return fileURLToPath(new URL('./typing-worker.js', import.meta.url));
}

/**
 * Read and validate `<stateDir>/typing.json`. Returns `null` if missing or invalid.
 */
export function readTypingState(stateDir: string): TypingStateFile | null {
  const statePath = getTypingStatePath(stateDir);
  let raw: string;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;

  if (
    typeof obj.pid !== 'number' ||
    !Number.isInteger(obj.pid) ||
    obj.pid < 0 ||
    typeof obj.token !== 'string' ||
    obj.token.length === 0 ||
    typeof obj.action !== 'string' ||
    !isChatAction(obj.action) ||
    typeof obj.chatId !== 'string' ||
    obj.chatId.length === 0 ||
    typeof obj.startedAt !== 'number' ||
    !Number.isFinite(obj.startedAt) ||
    typeof obj.expiresAt !== 'number' ||
    !Number.isFinite(obj.expiresAt)
  ) {
    return null;
  }

  return {
    pid: obj.pid,
    token: obj.token,
    action: obj.action,
    chatId: obj.chatId,
    startedAt: obj.startedAt,
    expiresAt: obj.expiresAt,
  };
}

/**
 * Atomically write `<stateDir>/typing.json` using a temporary file and `renameSync`.
 */
export function writeTypingStateAtomic(stateDir: string, state: TypingStateFile): string {
  const resolvedStateDir = path.resolve(stateDir);
  fs.mkdirSync(resolvedStateDir, { recursive: true });

  const statePath = path.join(resolvedStateDir, TYPING_STATE_FILENAME);
  const tmpPath = path.join(
    resolvedStateDir,
    `.${TYPING_STATE_FILENAME}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );

  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file
    }
    throw err;
  }

  return statePath;
}

/**
 * Remove `<stateDir>/typing.json` only if its stored nonce token matches `expectedToken`.
 */
export function removeTypingStateIfTokenMatches(stateDir: string, expectedToken: string): boolean {
  const current = readTypingState(stateDir);
  if (!current || current.token !== expectedToken) {
    return false;
  }

  const statePath = getTypingStatePath(stateDir);
  try {
    fs.unlinkSync(statePath);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Verify that a POSIX command line belongs to our `typing-worker` process with the expected nonce token.
 */
export function isMatchingWorkerCommand(command: string, token: string): boolean {
  if (!command || !token) return false;
  if (!command.includes('typing-worker')) return false;
  const tokenPattern = new RegExp(`--token(?:=|\\s+)${escapeRegExp(token)}(?:\\s|$)`);
  return tokenPattern.test(command);
}

/**
 * Read the full command line for `pid` using POSIX `ps`. Returns `null` on Windows or if unavailable.
 */
export function readPosixProcessCommand(pid: number): string | null {
  if (process.platform === 'win32') {
    return null;
  }
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const trimmed = output.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Stop any active typing heartbeat for `stateDir`.
 * Unlinks `<stateDir>/typing.json` first, then verifies the PID belongs to our worker before sending SIGTERM.
 */
export function stopTypingHeartbeat(
  stateDir: string,
  options: StopTypingHeartbeatOptions = {},
): StopTypingHeartbeatResult {
  const statePath = getTypingStatePath(stateDir);
  const state = readTypingState(stateDir);

  let hadStateFile = false;
  try {
    fs.unlinkSync(statePath);
    hadStateFile = true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  if (!state) {
    return { stopped: false, hadStateFile };
  }

  if (state.pid <= 0 || state.pid === process.pid) {
    return { stopped: false, pid: state.pid, hadStateFile };
  }

  const readCommand = options.readProcessCommand ?? readPosixProcessCommand;
  const killFn =
    options.killProcess ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });

  const command = readCommand(state.pid);
  if (!command || !isMatchingWorkerCommand(command, state.token)) {
    return { stopped: false, pid: state.pid, hadStateFile };
  }

  try {
    killFn(state.pid, 'SIGTERM');
    return { stopped: true, pid: state.pid, hadStateFile };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH' || code === 'EPERM') {
      return { stopped: false, pid: state.pid, hadStateFile };
    }
    throw err;
  }
}

/**
 * Start a detached typing heartbeat worker for `stateDir`.
 * Stops any existing worker for the same `stateDir` first.
 * Passes `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` strictly via environment variables (never argv).
 */
export function startTypingHeartbeat(
  options: StartTypingHeartbeatOptions,
): StartTypingHeartbeatResult {
  const {
    stateDir,
    botToken,
    chatId,
    action = DEFAULT_TYPING_ACTION,
    timeoutSec = DEFAULT_TYPING_TIMEOUT_SEC,
    intervalMs = DEFAULT_TYPING_INTERVAL_MS,
    apiBase,
    workerPath = resolveTypingWorkerPath(),
  } = options;

  if (!botToken || typeof botToken !== 'string') {
    throw new Error('startTypingHeartbeat requires a non-empty botToken.');
  }
  const normalizedChatId = String(chatId ?? '').trim();
  if (!normalizedChatId) {
    throw new Error('startTypingHeartbeat requires a non-empty chatId.');
  }
  if (!isChatAction(action)) {
    throw new Error(`Invalid chat action "${action}". Must be one of: ${CHAT_ACTIONS.join(', ')}`);
  }
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new Error(`Invalid typing timeoutSec (${timeoutSec}): must be a positive number.`);
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`Invalid typing intervalMs (${intervalMs}): must be a positive number.`);
  }

  const resolvedStateDir = path.resolve(stateDir);
  stopTypingHeartbeat(resolvedStateDir);

  const token = crypto.randomUUID();
  const startedAt = Date.now();
  const ttlMs = Math.round(timeoutSec * 1000);
  const expiresAt = startedAt + ttlMs;

  const initialState: TypingStateFile = {
    pid: 0,
    token,
    action,
    chatId: normalizedChatId,
    startedAt,
    expiresAt,
  };
  const statePath = writeTypingStateAtomic(resolvedStateDir, initialState);

  const workerArgs = [
    workerPath,
    '--state-dir',
    resolvedStateDir,
    '--token',
    token,
    '--action',
    action,
    '--interval-ms',
    String(Math.round(intervalMs)),
    '--ttl-ms',
    String(ttlMs),
  ];

  const workerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_CHAT_ID: normalizedChatId,
    ...(apiBase ? { TELEGRAM_API_BASE: apiBase } : {}),
  };

  let childPid: number | undefined;
  try {
    const child = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: 'ignore',
      env: workerEnv,
    });
    childPid = child.pid;
    if (childPid === undefined) {
      throw new Error('Failed to spawn detached typing worker (missing child PID).');
    }

    writeTypingStateAtomic(resolvedStateDir, {
      ...initialState,
      pid: childPid,
    });
    child.unref();
  } catch (err) {
    removeTypingStateIfTokenMatches(resolvedStateDir, token);
    throw err;
  }

  return {
    pid: childPid,
    token,
    action,
    chatId: normalizedChatId,
    startedAt,
    expiresAt,
    statePath,
  };
}

/**
 * Default TypingController backed by detached OS heartbeat workers.
 */
export function createTypingController(): TypingController {
  return {
    start: (options) => startTypingHeartbeat(options),
    stop: (stateDir, options) => stopTypingHeartbeat(stateDir, options),
  };
}
