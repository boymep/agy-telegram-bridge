import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, EXIT_CODE_NEW_INBOX, runCli } from '../src/cli.js';
import {
  getTypingStatePath,
  isChatAction,
  isFatalTypingError,
  isMatchingWorkerCommand,
  readTypingState,
  removeTypingStateIfTokenMatches,
  resolveTypingWorkerPath,
  startTypingHeartbeat,
  stopTypingHeartbeat,
  writeTypingStateAtomic,
} from '../src/typing.js';
import { parseWorkerArgs, runTypingWorker } from '../src/typing-worker.js';
import type {
  StartTypingHeartbeatOptions,
  StartTypingHeartbeatResult,
  StopTypingHeartbeatResult,
  TypingController,
  TypingStateFile,
} from '../src/types.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-typing-'));
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

function createMockTypingController({
  stopResult = { stopped: true, pid: 55555, hadStateFile: true },
}: { stopResult?: StopTypingHeartbeatResult } = {}) {
  const events: Array<
    { type: 'start'; options: StartTypingHeartbeatOptions } | { type: 'stop'; stateDir: string }
  > = [];

  const controller: TypingController = {
    start(options: StartTypingHeartbeatOptions): StartTypingHeartbeatResult {
      events.push({ type: 'start', options });
      const now = Date.now();
      return {
        pid: 42424,
        token: 'mock-nonce-token',
        action: options.action ?? 'typing',
        chatId: String(options.chatId),
        startedAt: now,
        expiresAt: now + (options.timeoutSec ?? 120) * 1000,
        statePath: getTypingStatePath(options.stateDir),
      };
    },
    stop(stateDir: string): StopTypingHeartbeatResult {
      events.push({ type: 'stop', stateDir });
      return stopResult;
    },
  };

  return { controller, events };
}

describe('typing state file and PID safety helpers', () => {
  it('writes typing.json atomically, reads it back, and only removes when token matches', () => {
    const dir = makeTempDir();
    try {
      const state: TypingStateFile = {
        pid: 99999,
        token: 'nonce-abc',
        action: 'typing',
        chatId: '42000',
        startedAt: 1000,
        expiresAt: 121000,
      };

      const statePath = writeTypingStateAtomic(dir, state);
      assert.equal(statePath, getTypingStatePath(dir));
      assert.deepEqual(readTypingState(dir), state);

      // No leftover .tmp files
      const files = fs.readdirSync(dir);
      assert.deepEqual(files, ['typing.json']);

      // Wrong token must NOT delete state file
      assert.equal(removeTypingStateIfTokenMatches(dir, 'nonce-other'), false);
      assert.equal(fs.existsSync(statePath), true);

      // Matching token deletes state file
      assert.equal(removeTypingStateIfTokenMatches(dir, 'nonce-abc'), true);
      assert.equal(fs.existsSync(statePath), false);
      assert.equal(readTypingState(dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null from readTypingState on corrupt JSON or invalid fields', () => {
    const dir = makeTempDir();
    try {
      const statePath = getTypingStatePath(dir);
      fs.writeFileSync(statePath, '{not-json', 'utf8');
      assert.equal(readTypingState(dir), null);

      fs.writeFileSync(
        statePath,
        JSON.stringify({ pid: -1, token: 'abc', action: 'typing', chatId: '1' }),
        'utf8',
      );
      assert.equal(readTypingState(dir), null);

      fs.writeFileSync(
        statePath,
        JSON.stringify({
          pid: 123,
          token: 'abc',
          action: 'not_an_action',
          chatId: '1',
          startedAt: 1,
          expiresAt: 2,
        }),
        'utf8',
      );
      assert.equal(readTypingState(dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates chat actions, fatal typing error codes, and worker command lines', () => {
    assert.equal(isChatAction('typing'), true);
    assert.equal(isChatAction('upload_video_note'), true);
    assert.equal(isChatAction('unknown'), false);

    assert.equal(isFatalTypingError({ statusCode: 400 }), true);
    assert.equal(isFatalTypingError({ statusCode: 401 }), true);
    assert.equal(isFatalTypingError({ telegramCode: 403 }), true);
    assert.equal(isFatalTypingError({ telegramCode: 404 }), true);
    assert.equal(isFatalTypingError({ statusCode: 429 }), false);
    assert.equal(isFatalTypingError({ statusCode: 500 }), false);

    assert.equal(
      isMatchingWorkerCommand(
        '/usr/local/bin/node /app/dist/typing-worker.js --state-dir /tmp/s --token tok-123 --action typing',
        'tok-123',
      ),
      true,
    );
    assert.equal(
      isMatchingWorkerCommand(
        '/usr/local/bin/node /app/dist/typing-worker.js --token tok-1234',
        'tok-123',
      ),
      false,
    );
    assert.equal(isMatchingWorkerCommand('/usr/bin/sleep 60 --token tok-123', 'tok-123'), false);

    const workerPath = resolveTypingWorkerPath();
    assert.equal(path.basename(workerPath), 'typing-worker.js');
    assert.equal(fs.existsSync(workerPath), true);
  });

  it('stopTypingHeartbeat unlinks state file first and only kills verified worker PIDs', () => {
    const dir = makeTempDir();
    try {
      // No state file
      assert.deepEqual(stopTypingHeartbeat(dir), { stopped: false, hadStateFile: false });

      const baseState: TypingStateFile = {
        pid: 77777,
        token: 'nonce-111',
        action: 'typing',
        chatId: '42000',
        startedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };

      // Case 1: Matching worker command -> unlinks file BEFORE calling kill(SIGTERM)
      writeTypingStateAtomic(dir, baseState);
      const killed: Array<{ pid: number; signal: NodeJS.Signals; fileExistedDuringKill: boolean }> =
        [];
      const resMatch = stopTypingHeartbeat(dir, {
        readProcessCommand: () => 'node /x/dist/typing-worker.js --token nonce-111 --action typing',
        killProcess: (pid, signal) => {
          killed.push({
            pid,
            signal,
            fileExistedDuringKill: fs.existsSync(getTypingStatePath(dir)),
          });
        },
      });
      assert.deepEqual(resMatch, { stopped: true, pid: 77777, hadStateFile: true });
      assert.equal(killed.length, 1);
      assert.deepEqual(killed[0], { pid: 77777, signal: 'SIGTERM', fileExistedDuringKill: false });

      // Case 2: Recycled / unrelated PID -> unlinks file, SKIPS kill
      writeTypingStateAtomic(dir, baseState);
      let killCalled = false;
      const resMismatch = stopTypingHeartbeat(dir, {
        readProcessCommand: () => '/usr/sbin/sshd -D',
        killProcess: () => {
          killCalled = true;
        },
      });
      assert.deepEqual(resMismatch, { stopped: false, pid: 77777, hadStateFile: true });
      assert.equal(killCalled, false);
      assert.equal(fs.existsSync(getTypingStatePath(dir)), false);

      // Case 3: Matching worker command but different token -> unlinks file, SKIPS kill
      writeTypingStateAtomic(dir, baseState);
      const resWrongToken = stopTypingHeartbeat(dir, {
        readProcessCommand: () => 'node /x/dist/typing-worker.js --token nonce-DIFFERENT',
        killProcess: () => {
          killCalled = true;
        },
      });
      assert.deepEqual(resWrongToken, { stopped: false, pid: 77777, hadStateFile: true });
      assert.equal(killCalled, false);

      // Case 4: ESRCH / EPERM ignored safely
      for (const errCode of ['ESRCH', 'EPERM'] as const) {
        writeTypingStateAtomic(dir, baseState);
        const resErr = stopTypingHeartbeat(dir, {
          readProcessCommand: () => 'node /x/dist/typing-worker.js --token nonce-111',
          killProcess: () => {
            const err = new Error(errCode) as NodeJS.ErrnoException;
            err.code = errCode;
            throw err;
          },
        });
        assert.deepEqual(resErr, { stopped: false, pid: 77777, hadStateFile: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('typing-worker in-process loop and subprocess lifecycle', () => {
  it('parseWorkerArgs validates required flags and numeric ranges', () => {
    const parsed = parseWorkerArgs([
      '--state-dir',
      './st',
      '--token',
      'tok-1',
      '--action',
      'upload_photo',
      '--interval-ms',
      '2000',
      '--ttl-ms',
      '10000',
    ]);
    assert.equal(parsed.token, 'tok-1');
    assert.equal(parsed.action, 'upload_photo');
    assert.equal(parsed.intervalMs, 2000);
    assert.equal(parsed.ttlMs, 10000);

    assert.throws(() => parseWorkerArgs(['--token', 'tok-1']), /Missing required --state-dir/);
    assert.throws(() => parseWorkerArgs(['--state-dir', './st']), /Missing required --token/);
    assert.throws(
      () => parseWorkerArgs(['--state-dir', './st', '--token', 't', '--action', 'bad']),
      /Invalid --action/,
    );
  });

  it('runTypingWorker sends immediately, retries transient errors, and stops on fatal 403 or token replacement', async () => {
    const dir = makeTempDir();
    try {
      // Fatal 403 immediately stops loop and cleans up matching typing.json
      const token1 = 'worker-token-1';
      writeTypingStateAtomic(dir, {
        pid: process.pid,
        token: token1,
        action: 'typing',
        chatId: '42000',
        startedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });

      let calls = 0;
      const code1 = await runTypingWorker(
        [
          '--state-dir',
          dir,
          '--token',
          token1,
          '--action',
          'typing',
          '--interval-ms',
          '20',
          '--ttl-ms',
          '5000',
        ],
        {
          env: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          registerSignalHandlers: false,
          fetchImpl: (async () => {
            calls += 1;
            if (calls === 1) {
              // Transient 500 -> should retry
              return jsonResponse(
                { ok: false, error_code: 500, description: 'Internal error' },
                500,
              );
            }
            // Fatal 403 -> should stop immediately
            return jsonResponse({ ok: false, error_code: 403, description: 'Forbidden' }, 403);
          }) as typeof fetch,
        },
      );
      assert.equal(code1, 0);
      assert.equal(calls, 2);
      assert.equal(fs.existsSync(getTypingStatePath(dir)), false);

      // Token replacement stops old worker WITHOUT removing the new worker's typing.json
      const tokenOld = 'worker-token-old';
      const tokenNew = 'worker-token-new';
      writeTypingStateAtomic(dir, {
        pid: process.pid,
        token: tokenOld,
        action: 'typing',
        chatId: '42000',
        startedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });

      let calls2 = 0;
      const code2 = await runTypingWorker(
        [
          '--state-dir',
          dir,
          '--token',
          tokenOld,
          '--action',
          'upload_document',
          '--interval-ms',
          '20',
          '--ttl-ms',
          '5000',
        ],
        {
          env: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          registerSignalHandlers: false,
          fetchImpl: (async () => {
            calls2 += 1;
            // Simulate a newer worker replacing typing.json mid-flight
            writeTypingStateAtomic(dir, {
              pid: 88888,
              token: tokenNew,
              action: 'typing',
              chatId: '42000',
              startedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            });
            return jsonResponse({ ok: true, result: true });
          }) as typeof fetch,
        },
      );
      assert.equal(code2, 0);
      assert.equal(calls2, 1);
      assert.equal(readTypingState(dir)?.token, tokenNew);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID only via env (never argv) when spawning worker', async () => {
    const dir = makeTempDir();
    try {
      const probePath = path.join(dir, 'probe-worker.mjs');
      const reportPath = path.join(dir, 'probe-report.json');
      fs.writeFileSync(
        probePath,
        [
          "import fs from 'node:fs';",
          `fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({`,
          '  argv: process.argv.slice(2),',
          '  envToken: process.env.TELEGRAM_BOT_TOKEN,',
          '  envChatId: process.env.TELEGRAM_CHAT_ID,',
          '  envApiBase: process.env.TELEGRAM_API_BASE,',
          '}));',
        ].join('\n'),
        'utf8',
      );

      const secretToken = 'SUPER_SECRET_BOT_TOKEN_XYZ';
      const secretChatId = '987654321';
      const started = startTypingHeartbeat({
        stateDir: dir,
        botToken: secretToken,
        chatId: secretChatId,
        action: 'upload_document',
        timeoutSec: 30,
        intervalMs: 1000,
        apiBase: 'http://127.0.0.1:1',
        workerPath: probePath,
      });

      const wroteReport = await waitForCondition(() => fs.existsSync(reportPath), 3000);
      assert.equal(wroteReport, true);

      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
        argv: string[];
        envToken: string;
        envChatId: string;
        envApiBase: string;
      };

      assert.equal(report.envToken, secretToken);
      assert.equal(report.envChatId, secretChatId);
      assert.equal(report.envApiBase, 'http://127.0.0.1:1');
      assert.equal(report.argv.join(' ').includes(secretToken), false);
      assert.equal(report.argv.join(' ').includes(secretChatId), false);
      assert.ok(report.argv.includes('--token'));
      assert.ok(report.argv.includes(started.token));
      assert.ok(report.argv.includes('--action'));
      assert.ok(report.argv.includes('upload_document'));
    } finally {
      stopTypingHeartbeat(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawns real detached typing-worker subprocesses, replaces cleanly, stops with zero orphans, and expires on TTL', async () => {
    const dir = makeTempDir();
    const spawnedPids: number[] = [];
    try {
      // 1. Start real detached typing-worker.js (via resolveTypingWorkerPath)
      const first = startTypingHeartbeat({
        stateDir: dir,
        botToken: 'SUBPROC_SECRET_TOKEN',
        chatId: '42000',
        action: 'typing',
        timeoutSec: 15,
        intervalMs: 60,
        apiBase: 'http://127.0.0.1:1',
      });
      spawnedPids.push(first.pid);

      assert.equal(readTypingState(dir)?.pid, first.pid);
      assert.equal(readTypingState(dir)?.token, first.token);
      assert.equal(isProcessAlive(first.pid), true);

      // 2. Starting a second heartbeat for the same stateDir replaces the first worker cleanly
      const second = startTypingHeartbeat({
        stateDir: dir,
        botToken: 'SUBPROC_SECRET_TOKEN',
        chatId: '42000',
        action: 'upload_photo',
        timeoutSec: 15,
        intervalMs: 60,
        apiBase: 'http://127.0.0.1:1',
      });
      spawnedPids.push(second.pid);
      assert.notEqual(second.token, first.token);

      const firstExited = await waitForCondition(() => !isProcessAlive(first.pid), 3000);
      assert.equal(firstExited, true);
      assert.equal(readTypingState(dir)?.token, second.token);
      assert.equal(isProcessAlive(second.pid), true);

      // 3. Stopping removes typing.json and cleanly terminates the second worker
      stopTypingHeartbeat(dir);
      assert.equal(fs.existsSync(getTypingStatePath(dir)), false);

      const secondExited = await waitForCondition(() => !isProcessAlive(second.pid), 3000);
      assert.equal(secondExited, true);

      // 4. Short TTL worker self-terminates and removes its own typing.json
      const shortLived = startTypingHeartbeat({
        stateDir: dir,
        botToken: 'SUBPROC_SECRET_TOKEN',
        chatId: '42000',
        action: 'typing',
        timeoutSec: 0.25,
        intervalMs: 50,
        apiBase: 'http://127.0.0.1:1',
      });
      spawnedPids.push(shortLived.pid);

      const shortExited = await waitForCondition(() => !isProcessAlive(shortLived.pid), 3000);
      assert.equal(shortExited, true);
      assert.equal(fs.existsSync(getTypingStatePath(dir)), false);
    } finally {
      stopTypingHeartbeat(dir);
      for (const pid of spawnedPids) {
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            // Already gone
          }
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runCli typing lifecycle', () => {
  it('--typing starts detached heartbeat, --typing-once sends single sendChatAction, and --stop-typing works without bot token', async () => {
    const dir = makeTempDir();
    try {
      // --typing (detached)
      const mock1 = createMockTypingController();
      const out1: string[] = [];
      const code1 = await runCli(
        [
          '--typing',
          '--typing-action',
          'upload_document',
          '--typing-timeout',
          '90',
          '--state-dir',
          'state',
        ],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: (s) => out1.push(s) },
          stderr: { write: () => {} },
          typingController: mock1.controller,
        },
      );
      assert.equal(code1, 0);
      assert.equal(mock1.events.length, 1);
      assert.equal(mock1.events[0]?.type, 'start');
      if (mock1.events[0]?.type === 'start') {
        assert.equal(mock1.events[0].options.action, 'upload_document');
        assert.equal(mock1.events[0].options.timeoutSec, 90);
        assert.equal(mock1.events[0].options.chatId, '42000');
      }
      assert.match(
        out1.join(''),
        /Started typing heartbeat pid=42424 action=upload_document ttl=90s chat_id=42000/,
      );

      // --typing --typing-once (single shot, no daemon start)
      const mock2 = createMockTypingController();
      const sentActions: Array<Record<string, unknown>> = [];
      const out2: string[] = [];
      const code2 = await runCli(['--typing', '--typing-once', '--typing-action', 'record_voice'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: (s) => out2.push(s) },
        stderr: { write: () => {} },
        typingController: mock2.controller,
        fetchImpl: (async (_url, init) => {
          sentActions.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse({ ok: true, result: true });
        }) as typeof fetch,
      });
      assert.equal(code2, 0);
      assert.equal(mock2.events.length, 0);
      assert.deepEqual(sentActions, [{ chat_id: '42000', action: 'record_voice' }]);
      assert.match(out2.join(''), /Sent chat action=record_voice to chat_id=42000/);

      // --stop-typing works even when TELEGRAM_BOT_TOKEN is unset
      const mock3 = createMockTypingController({
        stopResult: { stopped: true, pid: 12345, hadStateFile: true },
      });
      const out3: string[] = [];
      const code3 = await runCli(['--stop-typing', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: {},
        stdout: { write: (s) => out3.push(s) },
        stderr: { write: () => {} },
        typingController: mock3.controller,
      });
      assert.equal(code3, 0);
      assert.equal(mock3.events.length, 1);
      assert.equal(mock3.events[0]?.type, 'stop');
      assert.match(out3.join(''), /Stopped typing heartbeat \(pid=12345\)/);

      // --stop-typing when nothing was running
      const mock4 = createMockTypingController({
        stopResult: { stopped: false, hadStateFile: false },
      });
      const out4: string[] = [];
      const code4 = await runCli(['--stop-typing', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: {},
        stdout: { write: (s) => out4.push(s) },
        stderr: { write: () => {} },
        typingController: mock4.controller,
      });
      assert.equal(code4, 0);
      assert.match(out4.join(''), /No active typing heartbeat/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--wait stops stale typing on startup and honors --auto-typing, TELEGRAM_AUTO_TYPING, --no-auto-typing, and TELEGRAM_TYPING_TIMEOUT', async () => {
    const dir = makeTempDir();
    try {
      const makeMessageFetch = (): typeof fetch => {
        let called = false;
        return (async () => {
          if (!called) {
            called = true;
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 10,
                  message: {
                    date: 1700000100,
                    chat: { id: 42000 },
                    from: { username: 'dev' },
                    text: 'Please analyze this',
                  },
                },
              ],
            });
          }
          return jsonResponse({ ok: true, result: [] });
        }) as typeof fetch;
      };

      // 1. Default --wait (no auto-typing): stops stale typing on startup, does NOT start typing on receive
      const mockDefault = createMockTypingController();
      const codeDefault = await runCli(['--wait', '--debounce', '0', '--state-dir', 's1'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        fetchImpl: makeMessageFetch(),
        typingController: mockDefault.controller,
      });
      assert.equal(codeDefault, 0);
      assert.deepEqual(
        mockDefault.events.map((e) => e.type),
        ['stop'],
      );

      // 2. --wait --auto-typing: stops stale typing on startup, then starts typing on receive
      const mockFlag = createMockTypingController();
      const codeFlag = await runCli(
        [
          '--wait',
          '--debounce',
          '0',
          '--auto-typing',
          '--typing-action',
          'typing',
          '--typing-timeout',
          '240',
          '--state-dir',
          's2',
        ],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          fetchImpl: makeMessageFetch(),
          typingController: mockFlag.controller,
        },
      );
      assert.equal(codeFlag, 0);
      assert.deepEqual(
        mockFlag.events.map((e) => e.type),
        ['stop', 'start'],
      );
      if (mockFlag.events[1]?.type === 'start') {
        assert.equal(mockFlag.events[1].options.timeoutSec, 240);
        assert.equal(mockFlag.events[1].options.action, 'typing');
      }

      // 3. Env TELEGRAM_AUTO_TYPING=true + TELEGRAM_TYPING_TIMEOUT=150 enables auto-typing
      const mockEnv = createMockTypingController();
      const codeEnv = await runCli(['--wait', '--debounce', '0', '--state-dir', 's3'], {
        cwd: dir,
        baseEnv: {
          TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
          TELEGRAM_CHAT_ID: '42000',
          TELEGRAM_AUTO_TYPING: 'true',
          TELEGRAM_TYPING_TIMEOUT: '150',
        },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        fetchImpl: makeMessageFetch(),
        typingController: mockEnv.controller,
      });
      assert.equal(codeEnv, 0);
      assert.deepEqual(
        mockEnv.events.map((e) => e.type),
        ['stop', 'start'],
      );
      if (mockEnv.events[1]?.type === 'start') {
        assert.equal(mockEnv.events[1].options.timeoutSec, 150);
      }

      // 4. --no-auto-typing overrides TELEGRAM_AUTO_TYPING=1
      const mockNoAuto = createMockTypingController();
      const codeNoAuto = await runCli(
        ['--wait', '--debounce', '0', '--no-auto-typing', '--state-dir', 's4'],
        {
          cwd: dir,
          baseEnv: {
            TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
            TELEGRAM_CHAT_ID: '42000',
            TELEGRAM_AUTO_TYPING: '1',
          },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          fetchImpl: makeMessageFetch(),
          typingController: mockNoAuto.controller,
        },
      );
      assert.equal(codeNoAuto, 0);
      assert.deepEqual(
        mockNoAuto.events.map((e) => e.type),
        ['stop'],
      );

      // 5. Invalid TELEGRAM_TYPING_TIMEOUT throws CliError immediately
      await assert.rejects(
        () =>
          runCli(['--wait', '--debounce', '0', '--auto-typing', '--state-dir', 's5'], {
            cwd: dir,
            baseEnv: {
              TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
              TELEGRAM_CHAT_ID: '42000',
              TELEGRAM_TYPING_TIMEOUT: '3',
            },
            stdout: { write: () => {} },
            stderr: { write: () => {} },
            fetchImpl: makeMessageFetch(),
            typingController: createMockTypingController().controller,
          }),
        (err: unknown) =>
          err instanceof CliError && /Invalid TELEGRAM_TYPING_TIMEOUT/.test(err.message),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('outbound sends stop typing before sending, refresh typing after sending with --keep-typing, and do not stop when --abort-if-inbox aborts', async () => {
    const dir = makeTempDir();
    try {
      // 1. Standard --text send stops typing BEFORE sendMessage
      const order: string[] = [];
      const mockStop: TypingController = {
        start: (opts) => {
          order.push('typing:start');
          return createMockTypingController().controller.start(opts);
        },
        stop: () => {
          order.push('typing:stop');
          return { stopped: true, pid: 100, hadStateFile: true };
        },
      };

      const code1 = await runCli(['--text', 'Final answer', '--state-dir', 'state'], {
        cwd: dir,
        baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        typingController: mockStop,
        fetchImpl: (async () => {
          order.push('api:sendMessage');
          return jsonResponse({ ok: true, result: { message_id: 501 } });
        }) as typeof fetch,
      });
      assert.equal(code1, 0);
      assert.deepEqual(order, ['typing:stop', 'api:sendMessage']);

      // 2. --text --keep-typing sends message FIRST, then starts/refreshes typing AFTER send
      const keepOrder: string[] = [];
      const mockKeep: TypingController = {
        start: (opts) => {
          keepOrder.push(`typing:start:${opts.action}:${opts.timeoutSec}`);
          return createMockTypingController().controller.start(opts);
        },
        stop: () => {
          keepOrder.push('typing:stop');
          return { stopped: true, pid: 100, hadStateFile: true };
        },
      };

      const code2 = await runCli(
        [
          '--text',
          'Step 1 complete...',
          '--keep-typing',
          '--typing-action',
          'typing',
          '--typing-timeout',
          '180',
          '--state-dir',
          'state',
        ],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          typingController: mockKeep,
          fetchImpl: (async () => {
            keepOrder.push('api:sendMessage');
            return jsonResponse({ ok: true, result: { message_id: 502 } });
          }) as typeof fetch,
        },
      );
      assert.equal(code2, 0);
      assert.deepEqual(keepOrder, ['api:sendMessage', 'typing:start:typing:180']);

      // 3. --compare --keep-typing also refreshes typing after sending comparison
      const leftImg = path.join(dir, 'left.png');
      const rightImg = path.join(dir, 'right.png');
      fs.writeFileSync(leftImg, Buffer.from('left'));
      fs.writeFileSync(rightImg, Buffer.from('right'));

      const compareOrder: string[] = [];
      const mockCompare: TypingController = {
        start: (opts) => {
          compareOrder.push('typing:start');
          return createMockTypingController().controller.start(opts);
        },
        stop: () => {
          compareOrder.push('typing:stop');
          return { stopped: false, hadStateFile: false };
        },
      };

      const code3 = await runCli(
        ['--compare', leftImg, rightImg, '--keep-typing', '--state-dir', 'state'],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          typingController: mockCompare,
          fetchImpl: (async () => {
            compareOrder.push('api:sendMediaGroup');
            return jsonResponse({ ok: true, result: [{ message_id: 601 }, { message_id: 602 }] });
          }) as typeof fetch,
        },
      );
      assert.equal(code3, 0);
      assert.deepEqual(compareOrder, ['api:sendMediaGroup', 'typing:start']);

      // 4. --abort-if-inbox aborting (exit code 2) does NOT stop active typing
      const mockAbort = createMockTypingController();
      let drainCalls = 0;
      const code4 = await runCli(
        ['--text', 'Should abort', '--abort-if-inbox', '--state-dir', 'state-abort'],
        {
          cwd: dir,
          baseEnv: { TELEGRAM_BOT_TOKEN: 'TEST_TOKEN', TELEGRAM_CHAT_ID: '42000' },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          typingController: mockAbort.controller,
          fetchImpl: (async () => {
            drainCalls += 1;
            if (drainCalls === 1) {
              return jsonResponse({
                ok: true,
                result: [
                  {
                    update_id: 77,
                    message: {
                      date: 1700000200,
                      chat: { id: 42000 },
                      from: { username: 'dev' },
                      text: 'Wait, change plans!',
                    },
                  },
                ],
              });
            }
            return jsonResponse({ ok: true, result: [] });
          }) as typeof fetch,
        },
      );
      assert.equal(code4, EXIT_CODE_NEW_INBOX);
      assert.equal(mockAbort.events.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
