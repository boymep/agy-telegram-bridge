import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TELEGRAM_API_BASE, createTelegramClient } from './telegram.js';
import {
  DEFAULT_TYPING_ACTION,
  DEFAULT_TYPING_INTERVAL_MS,
  DEFAULT_TYPING_TIMEOUT_SEC,
  isChatAction,
  isFatalTypingError,
  readTypingState,
  removeTypingStateIfTokenMatches,
} from './typing.js';
import type { ChatAction, EnvMap } from './types.js';

export interface ParsedWorkerArgs {
  stateDir: string;
  token: string;
  action: ChatAction;
  intervalMs: number;
  ttlMs: number;
}

export interface RunTypingWorkerOptions {
  env?: EnvMap | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  registerSignalHandlers?: boolean | undefined;
}

/**
 * Parse worker CLI arguments (`--state-dir`, `--token`, `--action`, `--interval-ms`, `--ttl-ms`).
 */
export function parseWorkerArgs(argv: string[]): ParsedWorkerArgs {
  let stateDir = '';
  let token = '';
  let action: ChatAction = DEFAULT_TYPING_ACTION;
  let intervalMs = DEFAULT_TYPING_INTERVAL_MS;
  let ttlMs = DEFAULT_TYPING_TIMEOUT_SEC * 1000;

  const requireNext = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || !val.trim()) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    switch (arg) {
      case '--state-dir':
        stateDir = requireNext(arg, i);
        i += 1;
        break;
      case '--token':
        token = requireNext(arg, i);
        i += 1;
        break;
      case '--action': {
        const raw = requireNext(arg, i);
        if (!isChatAction(raw)) {
          throw new Error(`Invalid --action value "${raw}"`);
        }
        action = raw;
        i += 1;
        break;
      }
      case '--interval-ms': {
        const raw = requireNext(arg, i);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --interval-ms value "${raw}"`);
        }
        intervalMs = parsed;
        i += 1;
        break;
      }
      case '--ttl-ms': {
        const raw = requireNext(arg, i);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --ttl-ms value "${raw}"`);
        }
        ttlMs = parsed;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown worker argument: ${arg}`);
    }
  }

  if (!stateDir) {
    throw new Error('Missing required --state-dir argument');
  }
  if (!token) {
    throw new Error('Missing required --token argument');
  }

  return {
    stateDir: path.resolve(stateDir),
    token,
    action,
    intervalMs,
    ttlMs,
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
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

function buildRequestSignal(shutdownSignal: AbortSignal, timeoutMs: number): AbortSignal {
  if (typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.any([shutdownSignal, AbortSignal.timeout(timeoutMs)]);
  }
  return shutdownSignal;
}

/**
 * Run the typing heartbeat loop until expired, stopped via state file/signal, or fatal Telegram error.
 */
export async function runTypingWorker(
  argv: string[],
  {
    env = process.env,
    fetchImpl,
    now = () => Date.now(),
    registerSignalHandlers = true,
  }: RunTypingWorkerOptions = {},
): Promise<number> {
  let args: ParsedWorkerArgs;
  try {
    args = parseWorkerArgs(argv);
  } catch {
    return 1;
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  const apiBase = env.TELEGRAM_API_BASE || TELEGRAM_API_BASE;

  if (!botToken || !chatId) {
    return 1;
  }

  const client = createTelegramClient({ token: botToken, apiBase, fetchImpl });
  const shutdownController = new AbortController();
  let stopped = false;

  const requestShutdown = () => {
    stopped = true;
    if (!shutdownController.signal.aborted) {
      shutdownController.abort();
    }
  };

  if (registerSignalHandlers) {
    process.on('SIGTERM', requestShutdown);
    process.on('SIGINT', requestShutdown);
  }

  const expiresAt = now() + args.ttlMs;

  const isStillActive = (): boolean => {
    if (stopped || shutdownController.signal.aborted) return false;
    const currentNow = now();
    if (currentNow >= expiresAt) return false;

    const state = readTypingState(args.stateDir);
    if (!state || state.token !== args.token) return false;
    if (currentNow >= state.expiresAt) return false;
    return true;
  };

  try {
    while (isStillActive()) {
      try {
        const signal = buildRequestSignal(
          shutdownController.signal,
          Math.max(5000, args.intervalMs * 2),
        );
        await client.sendChatAction(chatId, args.action, { signal });
      } catch (err: unknown) {
        if (stopped || shutdownController.signal.aborted) {
          break;
        }
        if (isFatalTypingError(err)) {
          break;
        }
        // Transient network / 429 / 5xx errors: retry on next interval
      }

      if (!isStillActive()) {
        break;
      }

      const remainingMs = expiresAt - now();
      if (remainingMs <= 0) {
        break;
      }

      await abortableSleep(Math.min(args.intervalMs, remainingMs), shutdownController.signal);
    }
  } finally {
    if (registerSignalHandlers) {
      process.off('SIGTERM', requestShutdown);
      process.off('SIGINT', requestShutdown);
    }
    try {
      removeTypingStateIfTokenMatches(args.stateDir, args.token);
    } catch {
      // Best-effort cleanup on shutdown
    }
  }

  return 0;
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  void runTypingWorker(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
