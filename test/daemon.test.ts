import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BotQueueWorker,
  DEFAULT_DAEMON_TYPING_INTERVAL_MS,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_LAUNCHD_LABEL,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_PRINT_TIMEOUT,
  DaemonConfigError,
  appendTail,
  buildBridgeCommandArgs,
  buildDaemonPrompt,
  coalesceQueuedBatches,
  escapeXml,
  getDaemonHelpText,
  getHelpText,
  loadAndValidateDaemonConfig,
  parseDaemonCliArgs,
  parseDurationMs,
  parseWaitEvents,
  parseWaitEventsDetailed,
  redactDaemonSecrets,
  renderLaunchdPlist,
  runCli,
  truncateTail,
} from '../src/index.js';
import type { DaemonIncomingEvent, WritableOutput } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-tg-daemon-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCaptureStream(): { stream: WritableOutput; output: () => string } {
  const chunks: string[] = [];
  return {
    stream: {
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
    output: () => chunks.join(''),
  };
}

function createValidFixture(rootDir: string): {
  botCwd: string;
  envFile: string;
  notifyScript: string;
} {
  const botCwd = path.join(rootDir, 'workspace');
  fs.mkdirSync(botCwd, { recursive: true });
  const envFile = path.join(rootDir, 'bot.env');
  fs.writeFileSync(envFile, 'TELEGRAM_BOT_TOKEN=123456:testtoken\nTELEGRAM_CHAT_ID=42\n', 'utf8');
  const notifyScript = path.join(rootDir, 'notify.mjs');
  fs.writeFileSync(notifyScript, '#!/usr/bin/env node\nconsole.log("[]");\n', 'utf8');
  return { botCwd, envFile, notifyScript };
}

function writeJsonFile(filePath: string, data: unknown): string {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Queue coalescing', () => {
  it('coalesceQueuedBatches drains queue in place and flattens FIFO batches', () => {
    const queue = [['a1', 'a2'], ['b1'], ['c1', 'c2', 'c3']];

    const flattened = coalesceQueuedBatches(queue);

    assert.deepEqual(flattened, ['a1', 'a2', 'b1', 'c1', 'c2', 'c3']);
    assert.equal(queue.length, 0);
  });

  it('BotQueueWorker coalesces batches arriving during an active run into one FIFO call without concurrency', async () => {
    const processedBatches: string[][] = [];
    let activeCount = 0;
    let maxConcurrency = 0;
    let releaseFirstBatch!: () => void;
    const firstBatchStarted = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });
    let unblockFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      unblockFirstBatch = resolve;
    });

    const worker = new BotQueueWorker<string>({
      processBatch: async (items) => {
        activeCount += 1;
        maxConcurrency = Math.max(maxConcurrency, activeCount);
        processedBatches.push([...items]);
        try {
          if (processedBatches.length === 1) {
            releaseFirstBatch();
            await firstBatchGate;
          } else {
            await Promise.resolve();
          }
        } finally {
          activeCount -= 1;
        }
      },
    });

    const drainPromise = worker.enqueue(['m1']);
    await firstBatchStarted;

    assert.equal(worker.isProcessing, true);

    // Enqueue 3 more batches while batch 1 is running asynchronously
    void worker.enqueue(['m2', 'm3']);
    void worker.enqueue(['m4']);
    void worker.enqueue(['m5', 'm6']);
    assert.equal(worker.queueLength, 3);

    unblockFirstBatch();
    await drainPromise;

    assert.equal(maxConcurrency, 1);
    assert.equal(worker.isProcessing, false);
    assert.equal(worker.queueLength, 0);
    assert.deepEqual(processedBatches, [['m1'], ['m2', 'm3', 'm4', 'm5', 'm6']]);
  });

  it('BotQueueWorker respects isShuttingDown() and stops draining queued batches', async () => {
    let shuttingDown = false;
    const processed: string[][] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });

    const worker = new BotQueueWorker<string>({
      processBatch: async (items) => {
        processed.push([...items]);
        if (processed.length === 1) {
          releaseFirst();
          await firstGate;
        }
      },
      isShuttingDown: () => shuttingDown,
    });

    const runPromise = worker.enqueue(['first']);
    await firstStarted;

    void worker.enqueue(['second']);
    void worker.enqueue(['third']);
    shuttingDown = true;
    unblockFirst();
    await runPromise;

    assert.deepEqual(processed, [['first']]);
    assert.equal(worker.isProcessing, false);
    assert.equal(worker.queueLength, 2);

    // Enqueuing while shutting down should not start a new run
    await worker.enqueue(['fourth']);
    assert.deepEqual(processed, [['first']]);
    assert.equal(worker.queueLength, 3);
  });
});

describe('loadAndValidateDaemonConfig', () => {
  it('accepts top-level array format with envFile and default stateDir', () => {
    const dir = makeTempDir();
    const { botCwd, envFile } = createValidFixture(dir);
    const configPath = writeJsonFile(path.join(dir, 'bots.json'), [
      {
        id: 'alpha-bot',
        envFile: path.relative(dir, envFile),
        cwd: path.relative(dir, botCwd),
        conversationId: 'conv-123',
      },
    ]);

    const resolved = loadAndValidateDaemonConfig({
      configPath,
      nodeBin: process.execPath,
      agyBin: process.execPath,
    });

    assert.equal(resolved.configPath, configPath);
    assert.equal(resolved.logsDir, path.join(dir, 'logs'));
    assert.equal(resolved.stateDir, path.join(dir, 'state'));
    assert.equal(resolved.bots.length, 1);

    const bot = resolved.bots[0];
    assert.ok(bot);
    assert.equal(bot.id, 'alpha-bot');
    assert.equal(bot.enabled, true);
    assert.equal(bot.envFile, envFile);
    assert.equal(bot.stateDir, path.join(dir, 'state', 'bots', 'alpha-bot'));
    assert.equal(bot.cwd, botCwd);
    assert.equal(bot.conversationId, 'conv-123');
    assert.equal(bot.mode, 'auto');
    assert.equal(bot.dangerouslySkipPermissions, false);
    assert.equal(bot.printTimeout, DEFAULT_PRINT_TIMEOUT);
    assert.equal(bot.printTimeoutMs, 300_000);
    assert.equal(bot.debounceMs, DEFAULT_DEBOUNCE_MS);
    assert.equal(bot.maxWaitMs, DEFAULT_MAX_WAIT_MS);
    assert.equal(bot.typingIntervalMs, DEFAULT_DAEMON_TYPING_INTERVAL_MS);
    assert.equal(bot.extraInstruction, '');
  });

  it('accepts object format with logsDir, stateDir, custom envFile stateDir, notifyScript, and per-bot timing/mode options', () => {
    const dir = makeTempDir();
    const { botCwd, envFile, notifyScript } = createValidFixture(dir);
    const customBotStateDir = path.join(dir, 'custom-alpha-state');
    const configPath = writeJsonFile(path.join(dir, 'bots.json'), {
      logsDir: './custom-logs',
      stateDir: './custom-state',
      bots: [
        {
          id: 'bot_env.1',
          enabled: true,
          envFile,
          stateDir: customBotStateDir,
          cwd: botCwd,
          conversationId: 'conv-env',
          mode: 'accept-edits',
          dangerouslySkipPermissions: true,
          printTimeout: '120s',
          debounceMs: 2500,
          maxWaitMs: 9000,
          typingIntervalMs: 3500,
          extraInstruction: '  Reply concisely in Telegram.  ',
        },
        {
          id: 'bot-script',
          enabled: true,
          notifyScript,
          cwd: botCwd,
          conversationId: 'conv-script',
          mode: 'plan',
          printTimeout: 45,
          debounceMs: 0,
          maxWaitMs: 0,
        },
      ],
    });

    const resolved = loadAndValidateDaemonConfig({
      configPath,
      nodeBin: process.execPath,
      agyBin: process.execPath,
    });

    assert.equal(resolved.logsDir, path.join(dir, 'custom-logs'));
    assert.equal(resolved.stateDir, path.join(dir, 'custom-state'));
    assert.equal(resolved.bots.length, 2);

    const envBot = resolved.bots[0];
    assert.ok(envBot);
    assert.equal(envBot.stateDir, customBotStateDir);
    assert.equal(envBot.mode, 'accept-edits');
    assert.equal(envBot.dangerouslySkipPermissions, true);
    assert.equal(envBot.printTimeout, '120s');
    assert.equal(envBot.printTimeoutMs, 120_000);
    assert.equal(envBot.debounceMs, 2500);
    assert.equal(envBot.maxWaitMs, 9000);
    assert.equal(envBot.typingIntervalMs, 3500);
    assert.equal(envBot.extraInstruction, 'Reply concisely in Telegram.');

    const scriptBot = resolved.bots[1];
    assert.ok(scriptBot);
    assert.equal(scriptBot.notifyScript, notifyScript);
    assert.equal(scriptBot.envFile, undefined);
    assert.equal(scriptBot.mode, 'plan');
    assert.equal(scriptBot.printTimeout, '45s');
    assert.equal(scriptBot.printTimeoutMs, 45_000);
    assert.equal(scriptBot.debounceMs, 0);
    assert.equal(scriptBot.maxWaitMs, 0);

    assert.deepEqual(buildBridgeCommandArgs(scriptBot, '/bin/bridge.mjs', ['--wait']), [
      notifyScript,
      '--wait',
    ]);
    assert.deepEqual(buildBridgeCommandArgs(envBot, '/bin/bridge.mjs', ['--wait']), [
      '/bin/bridge.mjs',
      '--env-file',
      envFile,
      '--state-dir',
      customBotStateDir,
      '--wait',
    ]);
  });

  it('rejects invalid JSON with DaemonConfigError', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'broken.json');
    fs.writeFileSync(configPath, '{ not valid json', 'utf8');

    assert.throws(
      () =>
        loadAndValidateDaemonConfig({
          configPath,
          skipBinaryCheck: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonConfigError);
        assert.match(err.errors.join('\n'), /Invalid JSON/i);
        return true;
      },
    );
  });

  it('rejects zero enabled bots with DaemonConfigError', () => {
    const dir = makeTempDir();
    const { botCwd, envFile } = createValidFixture(dir);
    const configPath = writeJsonFile(path.join(dir, 'bots.json'), [
      {
        id: 'disabled-bot',
        enabled: false,
        envFile,
        cwd: botCwd,
        conversationId: 'conv-1',
      },
    ]);

    assert.throws(
      () => loadAndValidateDaemonConfig({ configPath, skipBinaryCheck: true }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonConfigError);
        assert.match(err.errors.join('\n'), /No enabled bots/i);
        return true;
      },
    );
  });

  it('rejects duplicate ids, invalid id chars, missing transport, nonexistent paths, invalid mode/timeout/debounce/booleans', () => {
    const dir = makeTempDir();
    const { botCwd, envFile } = createValidFixture(dir);

    const expectConfigError = (bots: unknown[], pattern: RegExp) => {
      const configPath = writeJsonFile(path.join(dir, 'invalid-bots.json'), bots);
      assert.throws(
        () => loadAndValidateDaemonConfig({ configPath, skipBinaryCheck: true }),
        (err: unknown) => {
          assert.ok(err instanceof DaemonConfigError);
          assert.match(err.errors.join('\n'), pattern);
          return true;
        },
      );
    };

    // Duplicate id
    expectConfigError(
      [
        { id: 'dup', envFile, cwd: botCwd, conversationId: 'c1' },
        { id: 'dup', envFile, cwd: botCwd, conversationId: 'c2' },
      ],
      /Duplicate bot id: dup/,
    );

    // Invalid id chars
    expectConfigError(
      [{ id: 'bad id/with spaces', envFile, cwd: botCwd, conversationId: 'c1' }],
      /bots\[0\]\.id must match/,
    );

    // Missing both envFile and notifyScript
    expectConfigError(
      [{ id: 'no-transport', cwd: botCwd, conversationId: 'c1' }],
      /must specify at least one of notifyScript or envFile/,
    );

    // Nonexistent cwd
    expectConfigError(
      [{ id: 'bad-cwd', envFile, cwd: path.join(dir, 'missing-dir'), conversationId: 'c1' }],
      /bots\[0\]\.cwd does not exist/,
    );

    // Nonexistent envFile
    expectConfigError(
      [
        {
          id: 'bad-env',
          envFile: path.join(dir, 'missing.env'),
          cwd: botCwd,
          conversationId: 'c1',
        },
      ],
      /bots\[0\]\.envFile does not exist/,
    );

    // Invalid mode
    expectConfigError(
      [{ id: 'bad-mode', envFile, cwd: botCwd, conversationId: 'c1', mode: 'yolo' }],
      /bots\[0\]\.mode must be one of/,
    );

    // Invalid printTimeout
    expectConfigError(
      [{ id: 'bad-timeout', envFile, cwd: botCwd, conversationId: 'c1', printTimeout: '10days' }],
      /bots\[0\]\.printTimeout is invalid/,
    );

    // maxWaitMs < debounceMs
    expectConfigError(
      [
        {
          id: 'bad-debounce',
          envFile,
          cwd: botCwd,
          conversationId: 'c1',
          debounceMs: 8000,
          maxWaitMs: 3000,
        },
      ],
      /maxWaitMs \(3000\) must be >= debounceMs \(8000\)/,
    );

    // Non-boolean enabled
    expectConfigError(
      [{ id: 'bad-enabled', enabled: 'true', envFile, cwd: botCwd, conversationId: 'c1' }],
      /bots\[0\]\.enabled must be a boolean/,
    );

    // Non-boolean dangerouslySkipPermissions
    expectConfigError(
      [
        {
          id: 'bad-skip-perms',
          envFile,
          cwd: botCwd,
          conversationId: 'c1',
          dangerouslySkipPermissions: 1,
        },
      ],
      /bots\[0\]\.dangerouslySkipPermissions must be a boolean/,
    );
  });
});

describe('parseDurationMs', () => {
  it('parses numbers (seconds), ms/s/m/h units, and 0/0s', () => {
    assert.equal(parseDurationMs(0), 0);
    assert.equal(parseDurationMs('0'), 0);
    assert.equal(parseDurationMs('0s'), 0);
    assert.equal(parseDurationMs(12), 12_000);
    assert.equal(parseDurationMs(1.5), 1_500);
    assert.equal(parseDurationMs('250ms'), 250);
    assert.equal(parseDurationMs('30s'), 30_000);
    assert.equal(parseDurationMs('2.5m'), 150_000);
    assert.equal(parseDurationMs('1h'), 3_600_000);
    assert.equal(parseDurationMs('45'), 45_000);
  });

  it('rejects invalid strings and negative or non-finite values', () => {
    assert.throws(() => parseDurationMs(-1), /non-negative/i);
    assert.throws(() => parseDurationMs(Number.NaN), /non-negative/i);
    assert.throws(() => parseDurationMs(Number.POSITIVE_INFINITY), /non-negative/i);
    assert.throws(() => parseDurationMs(''), /must not be empty/i);
    assert.throws(() => parseDurationMs('   '), /must not be empty/i);
    assert.throws(() => parseDurationMs('-5s'), /Invalid duration/i);
    assert.throws(() => parseDurationMs('10d'), /Invalid duration/i);
    assert.throws(() => parseDurationMs('abc'), /Invalid duration/i);
  });
});

describe('parseWaitEvents & parseWaitEventsDetailed', () => {
  it('handles empty stdout, direct array, { messages: [...] }, and single event object', () => {
    assert.deepEqual(parseWaitEventsDetailed(''), { ok: true, events: [] });
    assert.deepEqual(parseWaitEventsDetailed('   \n  '), { ok: true, events: [] });

    const arrPayload = JSON.stringify([{ type: 'message', text: 'hello' }]);
    assert.deepEqual(parseWaitEventsDetailed(arrPayload), {
      ok: true,
      events: [{ type: 'message', text: 'hello' }],
    });
    assert.deepEqual(parseWaitEvents(arrPayload), [{ type: 'message', text: 'hello' }]);

    const batchPayload = JSON.stringify({
      messages: [
        { type: 'message', text: 'one' },
        { type: 'callback_query', callbackData: 'approve' },
      ],
    });
    assert.deepEqual(parseWaitEventsDetailed(batchPayload), {
      ok: true,
      events: [
        { type: 'message', text: 'one' },
        { type: 'callback_query', callbackData: 'approve' },
      ],
    });

    const singlePayload = JSON.stringify({ type: 'message', text: 'solo' });
    assert.deepEqual(parseWaitEventsDetailed(singlePayload), {
      ok: true,
      events: [{ type: 'message', text: 'solo' }],
    });
  });

  it('extracts JSON array from noisy stdout containing brackets and escaped quotes inside strings', () => {
    const events: DaemonIncomingEvent[] = [
      {
        type: 'message',
        from: 'alice',
        text: 'Array syntax [1, 2, 3] and "quoted [text]" with \\"escapes\\"',
      },
    ];
    const noisyStdout = [
      '[INFO] Starting listener [polling]',
      'Warning: transient retry [attempt 1]',
      JSON.stringify(events),
      '[DEBUG] trailing status line',
    ].join('\n');

    const detailed = parseWaitEventsDetailed(noisyStdout);
    assert.equal(detailed.ok, true);
    assert.deepEqual(detailed.events, events);
    assert.deepEqual(parseWaitEvents(noisyStdout), events);
  });

  it('returns { ok: false, events: [] } for unparseable noise', () => {
    assert.deepEqual(parseWaitEventsDetailed('not json at all [broken'), {
      ok: false,
      events: [],
    });
    assert.deepEqual(parseWaitEventsDetailed('{"unrelated": 123}'), {
      ok: false,
      events: [],
    });
  });
});

describe('buildDaemonPrompt', () => {
  it('formats reply context, callback data, voice transcript, deduplicated video/photo/voice/attachments, and extraInstruction', () => {
    const events: DaemonIncomingEvent[] = [
      {
        type: 'message',
        date: '2027-01-02T10:00:00.000Z',
        from: 'boymep',
        messageId: 77,
        replyTo: {
          messageId: 50,
          from: 'bot',
          mediaType: 'video',
          fileName: 'clip.mp4',
          quote: 'Check the transition at 0:04',
        },
        isVoice: true,
        transcriptionProvider: 'gemini',
        text: 'Please review the attached clip and screenshot.',
        transcript: 'Extra raw transcript line',
        photoPath: '/tmp/inbox/shot.png',
        voicePath: '/tmp/inbox/note.ogg',
        videoPath: '/tmp/inbox/demo.mp4',
        videoPaths: ['/tmp/inbox/demo.mp4', '/tmp/inbox/demo-2.mp4'],
        attachments: [
          '/tmp/inbox/extra.txt',
          { type: 'video', path: '/tmp/inbox/demo.mp4' },
          { type: 'document', filePath: '/tmp/inbox/spec.pdf' },
        ],
      },
      {
        type: 'callback_query',
        date: '2027-01-02T10:01:00.000Z',
        from: 'boymep',
        callbackData: 'deploy:confirm',
      },
    ];

    const prompt = buildDaemonPrompt(
      { id: 'main-bot', extraInstruction: 'Always send final answer via Telegram.' },
      events,
    );

    assert.match(prompt, /\[Telegram -> main-bot\] Incoming events: 2/);
    assert.match(prompt, /### Event 1 \(message\)/);
    assert.match(prompt, /Time: 2027-01-02T10:00:00\.000Z \| From: boymep \| messageId=77/);
    assert.match(
      prompt,
      /Reply to message: #50 from bot \[video\] file "clip\.mp4" "Check the transition at 0:04"/,
    );
    assert.match(prompt, /Text \(voice transcript via gemini\):/);
    assert.match(prompt, /Please review the attached clip and screenshot\./);
    assert.match(prompt, /Transcript: Extra raw transcript line/);
    assert.match(prompt, /- photo: \/tmp\/inbox\/shot\.png/);
    assert.match(prompt, /- voice: \/tmp\/inbox\/note\.ogg/);
    assert.match(prompt, /- video: \/tmp\/inbox\/demo\.mp4/);
    assert.match(prompt, /- video: \/tmp\/inbox\/demo-2\.mp4/);
    assert.match(prompt, /- attachment: \/tmp\/inbox\/extra\.txt/);
    assert.match(prompt, /- document: \/tmp\/inbox\/spec\.pdf/);

    // Verify `/tmp/inbox/demo.mp4` appears only once (deduplicated across videoPath, videoPaths, attachments)
    const demoMatches = prompt.match(/video: \/tmp\/inbox\/demo\.mp4/g) ?? [];
    assert.equal(demoMatches.length, 1);

    assert.match(prompt, /### Event 2 \(callback_query\)/);
    assert.match(prompt, /Callback data: deploy:confirm/);
    assert.match(prompt, /Instructions:\nAlways send final answer via Telegram\./);
  });
});

describe('Secret redaction & tail helpers', () => {
  it('redactDaemonSecrets redacts both bot<id>:<token> URLs and raw <id>:<token> tokens', () => {
    const botUrlToken = 'bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345';
    const rawToken = '987654321:zyxwvutsrqponmlkjihgfedcba9876543210';
    const input = `GET https://api.telegram.org/${botUrlToken}/getUpdates failed; token=${rawToken}`;

    const redacted = redactDaemonSecrets(input);

    assert.equal(redacted.includes('123456789:'), false);
    assert.equal(redacted.includes('987654321:'), false);
    assert.match(redacted, /bot\[REDACTED\]/);
    assert.match(redacted, /\[REDACTED_TOKEN\]/);
  });

  it('truncateTail redacts tokens and preserves trailing characters', () => {
    const rawToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    const text = `prefix ${rawToken} middle ${'x'.repeat(60)} END_MARKER`;

    const short = truncateTail(text, 25);
    assert.equal(short.includes(rawToken), false);
    assert.match(short, /^\.\.\.\[truncated \d+ chars\]\.\.\.\n/);
    assert.equal(short.endsWith('END_MARKER'), true);

    const fullRedacted = truncateTail(`token=${rawToken}`, 500);
    assert.equal(fullRedacted, 'token=[REDACTED_TOKEN]');
    assert.equal(truncateTail('anything', 0), '');
  });

  it('appendTail keeps rolling UTF-8 tail within byte limit', () => {
    let buf = '';
    buf = appendTail(buf, '0123456789', 10);
    assert.equal(buf, '0123456789');

    buf = appendTail(buf, 'ABCDEF', 10);
    assert.equal(buf, '456789ABCDEF'.slice(-10));
    assert.equal(buf, '6789ABCDEF');

    // Multi-byte UTF-8 characters should not produce replacement characters when sliced
    const utf8Tail = appendTail('привет', 'мир', 8);
    assert.equal(utf8Tail.includes('\uFFFD'), false);
    assert.ok(Buffer.byteLength(utf8Tail, 'utf8') <= 8);
    assert.equal(appendTail('abc', 'def', 0), '');
  });
});

describe('Launchd plist & CLI dispatch', () => {
  it('renderLaunchdPlist renders valid XML with KeepAlive, RunAtLoad, ProgramArguments, XML-escaped paths, and stdio logs', () => {
    const plist = renderLaunchdPlist({
      label: 'com.test.bridge.daemon',
      nodeBin: '/usr/local/bin/node',
      bridgeBinPath: '/opt/agy & tools/bin/agy-telegram-bridge.mjs',
      configPath: '/Users/dev/my <bots> & config/bots.json',
      workDir: '/Users/dev/work & dir',
      logsDir: '/Users/dev/logs & out',
      stateDir: '/Users/dev/state',
      homeDir: '/Users/dev',
      agyBin: '/opt/homebrew/bin/agy',
      includeNodeBinEnv: true,
    });

    assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(plist, /<key>Label<\/key>\n\s+<string>com\.test\.bridge\.daemon<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\n\s+<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\n\s+<true\/>/);
    assert.match(plist, /<string>daemon<\/string>/);
    assert.match(plist, /<string>--config<\/string>/);
    assert.match(plist, /<string>\/Users\/dev\/my &lt;bots&gt; &amp; config\/bots\.json<\/string>/);
    assert.match(plist, /<string>\/opt\/agy &amp; tools\/bin\/agy-telegram-bridge\.mjs<\/string>/);
    assert.match(
      plist,
      /<key>StandardOutPath<\/key>\n\s+<string>\/Users\/dev\/logs &amp; out\/launchd\.out\.log<\/string>/,
    );
    assert.match(
      plist,
      /<key>StandardErrorPath<\/key>\n\s+<string>\/Users\/dev\/logs &amp; out\/launchd\.err\.log<\/string>/,
    );
    assert.equal(
      escapeXml(`a & b < c > d "e" 'f'`),
      'a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;',
    );
  });

  it('parseDaemonCliArgs parses all subcommands/flags and rejects unknown flags', () => {
    assert.deepEqual(parseDaemonCliArgs(['--config', './bots.json', '--dry-run']), {
      command: 'run',
      configPath: './bots.json',
      dryRun: true,
      noLoad: false,
    });

    assert.deepEqual(
      parseDaemonCliArgs(['plist', '--config=./bots.json', '--label', 'com.example.bot']),
      {
        command: 'plist',
        configPath: './bots.json',
        label: 'com.example.bot',
        dryRun: false,
        noLoad: false,
      },
    );

    assert.deepEqual(
      parseDaemonCliArgs([
        'install-launchd',
        '--config',
        './bots.json',
        '--label',
        'com.example.bot',
        '--no-load',
        '--dry-run',
      ]),
      {
        command: 'install-launchd',
        configPath: './bots.json',
        label: 'com.example.bot',
        dryRun: true,
        noLoad: true,
      },
    );

    assert.deepEqual(
      parseDaemonCliArgs(['uninstall-launchd', '--label', 'com.example.bot', '--dry-run']),
      {
        command: 'uninstall-launchd',
        label: 'com.example.bot',
        dryRun: true,
        noLoad: false,
      },
    );

    assert.deepEqual(parseDaemonCliArgs(['--help']), {
      command: 'help',
      dryRun: false,
      noLoad: false,
    });

    assert.throws(() => parseDaemonCliArgs(['--unknown-flag']), /Unknown or unsupported option/);
    assert.throws(
      () => parseDaemonCliArgs(['plist', '--no-load']),
      /Unknown or unsupported option/,
    );
    assert.throws(() => parseDaemonCliArgs(['bogus-cmd']), /Unknown daemon subcommand/);
  });

  it('getHelpText documents the daemon subcommand', () => {
    const help = getHelpText();
    assert.match(help, /agy-tg daemon --config <bots\.json> \[--dry-run\]/);
    assert.match(help, /daemon plist/);
    assert.match(help, /daemon install-launchd/);
    assert.match(help, /daemon uninstall-launchd/);
    assert.match(help, /daemon --help/);
  });

  it('runCli dispatches daemon --help and returns exit code 0', async () => {
    const out = createCaptureStream();
    const err = createCaptureStream();

    const exitCode = await runCli(['daemon', '--help'], {
      stdout: out.stream,
      stderr: err.stream,
    });

    assert.equal(exitCode, 0);
    assert.equal(err.output(), '');
    assert.equal(out.output(), getDaemonHelpText());
  });

  it('runCli dispatches daemon --dry-run, validates config, and returns exit code 0', async () => {
    const dir = makeTempDir();
    const { botCwd, envFile } = createValidFixture(dir);
    const tmpConfig = writeJsonFile(path.join(dir, 'bots.json'), [
      {
        id: 'dry-bot',
        envFile,
        cwd: botCwd,
        conversationId: 'conv-dry',
        debounceMs: 3000,
        maxWaitMs: 12000,
      },
    ]);

    const out = createCaptureStream();
    const err = createCaptureStream();

    const exitCode = await runCli(
      [
        'daemon',
        '--config',
        tmpConfig,
        '--dry-run',
        '--node-bin',
        process.execPath,
        '--agy-bin',
        process.execPath,
      ],
      {
        cwd: dir,
        stdout: out.stream,
        stderr: err.stream,
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(err.output(), '');
    assert.match(out.output(), /Dry-run validation OK:/);
    assert.match(out.output(), /dry-bot:.*debounce=3000ms, maxWait=12000ms/);
  });

  it('runCli dispatches daemon plist and prints valid plist XML to stdout with exit code 0', async () => {
    const dir = makeTempDir();
    const { botCwd, envFile } = createValidFixture(dir);
    const tmpConfig = writeJsonFile(path.join(dir, 'bots.json'), [
      {
        id: 'plist-bot',
        envFile,
        cwd: botCwd,
        conversationId: 'conv-plist',
      },
    ]);

    const out = createCaptureStream();
    const err = createCaptureStream();

    const exitCode = await runCli(
      [
        'daemon',
        'plist',
        '--config',
        tmpConfig,
        '--node-bin',
        process.execPath,
        '--agy-bin',
        process.execPath,
      ],
      {
        cwd: dir,
        stdout: out.stream,
        stderr: err.stream,
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(err.output(), '');
    const xml = out.output();
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(xml, new RegExp(`<string>${DEFAULT_LAUNCHD_LABEL}</string>`));
    assert.match(xml, /<string>daemon<\/string>/);
    assert.match(xml, /<string>--config<\/string>/);
    assert.ok(xml.includes(`<string>${tmpConfig}</string>`));
    assert.match(xml, /<key>KeepAlive<\/key>\n\s+<true\/>/);
    assert.match(xml, /<key>RunAtLoad<\/key>\n\s+<true\/>/);
  });
});
