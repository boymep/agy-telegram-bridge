import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseArgs,
  buildInlineKeyboard,
  CliError,
  DEFAULT_CALLBACK_ACK_TEXT,
  DEFAULT_STATE_DIR,
} from '../src/cli.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-cli-'));
}

describe('parseArgs', () => {
  it('parses --text and unescapes literal \\n into newlines', () => {
    const opts = parseArgs(['--text', 'Line 1\\nLine 2\\nLine 3', '--html']);
    assert.equal(opts.text, 'Line 1\nLine 2\nLine 3');
    assert.equal(opts.html, true);
    assert.equal(opts.markdown, false);
    assert.equal(opts.stateDir, DEFAULT_STATE_DIR);
  });

  it('parses --compare with two image paths and optional caption/buttons', () => {
    const opts = parseArgs([
      '--compare',
      'left.png',
      'right.png',
      '--text',
      'Compare A vs B',
      '--callback-text',
      'Approve',
      '--callback-data',
      'approve:42',
    ]);

    assert.deepEqual(opts.compare, ['left.png', 'right.png']);
    assert.equal(opts.text, 'Compare A vs B');
    assert.equal(opts.callbackText, 'Approve');
    assert.equal(opts.callbackData, 'approve:42');
  });

  it('parses --wait with --timeout, --debounce, --max-wait, --batch, --state-dir, --env-file, and --callback-ack-text', () => {
    const opts = parseArgs([
      '--wait',
      '--timeout',
      '90',
      '--debounce',
      '3000',
      '--max-wait',
      '15000',
      '--batch',
      '--state-dir',
      './custom-state',
      '--env-file',
      './prod.env',
      '--callback-ack-text',
      'Got it!',
    ]);

    assert.equal(opts.wait, true);
    assert.equal(opts.timeout, 90);
    assert.equal(opts.debounce, 3000);
    assert.equal(opts.maxWait, 15000);
    assert.equal(opts.batch, true);
    assert.equal(opts.stateDir, './custom-state');
    assert.equal(opts.envFile, './prod.env');
    assert.equal(opts.callbackAckText, 'Got it!');
  });

  it('allows --debounce 0, --max-wait 0, and --abort-if-inbox with outbound flags', () => {
    const waitOpts = parseArgs(['--wait', '--debounce', '0', '--max-wait', '0']);
    assert.equal(waitOpts.debounce, 0);
    assert.equal(waitOpts.maxWait, 0);

    const sendOpts = parseArgs(['--text', 'Hello', '--abort-if-inbox', '--batch']);
    assert.equal(sendOpts.abortIfInbox, true);
    assert.equal(sendOpts.batch, true);
    assert.equal(sendOpts.text, 'Hello');
  });

  it('uses default callback ack text when not overridden', () => {
    const opts = parseArgs(['--wait']);
    assert.equal(opts.callbackAckText, DEFAULT_CALLBACK_ACK_TEXT);
    assert.equal(opts.batch, false);
    assert.equal(opts.abortIfInbox, false);
    assert.equal(opts.debounce, undefined);
    assert.equal(opts.maxWait, undefined);
  });

  it('allows --help and --version without other flags', () => {
    assert.equal(parseArgs(['--help']).help, true);
    assert.equal(parseArgs(['-h']).help, true);
    assert.equal(parseArgs(['--version']).version, true);
    assert.equal(parseArgs(['-v']).version, true);
  });

  it('throws CliError on validation failures including --debounce, --max-wait, and --abort-if-inbox', () => {
    assert.throws(() => parseArgs([]), CliError);
    assert.throws(() => parseArgs(['--unknown-flag']), CliError);
    assert.throws(() => parseArgs(['--text']), /Missing value for --text/);
    assert.throws(() => parseArgs(['--compare', 'only-one.png']), /--compare requires two/);
    assert.throws(
      () => parseArgs(['--compare', 'only-one.png', '--text', 'hi']),
      /--compare requires two/,
    );
    assert.throws(
      () => parseArgs(['--text', 'hi', '--html', '--markdown']),
      /Cannot combine --html/,
    );
    assert.throws(() => parseArgs(['--photo', 'a.jpg', '--video', 'b.mp4']), /multiple media/);
    assert.throws(() => parseArgs(['--check', '--wait']), /Cannot combine modes/);
    assert.throws(() => parseArgs(['--wait', '--text', 'hi']), /Cannot combine --wait/);
    assert.throws(() => parseArgs(['--text', 'hi', '--file', 'msg.txt']), /Cannot combine --text/);
    assert.throws(
      () => parseArgs(['--text', 'hi', '--button-text', 'Open']),
      /must be provided together/,
    );
    assert.throws(
      () => parseArgs(['--text', 'hi', '--callback-data', 'ok']),
      /must be provided together/,
    );
    assert.throws(() => parseArgs(['--wait', '--timeout', '-5']), /Invalid --timeout/);
    assert.throws(() => parseArgs(['--wait', '--timeout', 'abc']), /Invalid --timeout/);

    // New burst coalescing / inbox guard validations
    assert.throws(() => parseArgs(['--wait', '--debounce', '-1']), /Invalid --debounce/);
    assert.throws(() => parseArgs(['--wait', '--debounce', 'abc']), /Invalid --debounce/);
    assert.throws(() => parseArgs(['--wait', '--debounce', 'NaN']), /Invalid --debounce/);
    assert.throws(() => parseArgs(['--wait', '--debounce', 'Infinity']), /Invalid --debounce/);
    assert.throws(() => parseArgs(['--wait', '--debounce', '']), /Invalid --debounce/);
    assert.throws(() => parseArgs(['--wait', '--debounce']), /Missing value for --debounce/);

    assert.throws(() => parseArgs(['--wait', '--max-wait', '-100']), /Invalid --max-wait/);
    assert.throws(() => parseArgs(['--wait', '--max-wait', 'xyz']), /Invalid --max-wait/);
    assert.throws(() => parseArgs(['--wait', '--max-wait', 'Infinity']), /Invalid --max-wait/);
    assert.throws(() => parseArgs(['--wait', '--max-wait', '   ']), /Invalid --max-wait/);
    assert.throws(() => parseArgs(['--wait', '--max-wait']), /Missing value for --max-wait/);

    assert.throws(
      () => parseArgs(['--wait', '--abort-if-inbox']),
      /Cannot combine --abort-if-inbox/,
    );
    assert.throws(
      () => parseArgs(['--drain', '--abort-if-inbox']),
      /Cannot combine --abort-if-inbox/,
    );
    assert.throws(
      () => parseArgs(['--check', '--abort-if-inbox']),
      /Cannot combine --abort-if-inbox/,
    );
  });

  it('rejects empty string values and conflicting --buttons-file combinations', () => {
    for (const flag of [
      '--text',
      '--file',
      '--photo',
      '--document',
      '--video',
      '--buttons-file',
      '--env-file',
      '--state-dir',
    ]) {
      assert.throws(() => parseArgs([flag, '']), /Empty value/);
      assert.throws(() => parseArgs([flag, '   ']), /Empty value/);
    }

    assert.throws(() => parseArgs(['--compare', '', 'right.png']), /--compare requires two/);
    assert.throws(() => parseArgs(['--compare', 'left.png', '   ']), /--compare requires two/);

    assert.throws(
      () =>
        parseArgs([
          '--text',
          'hi',
          '--buttons-file',
          'buttons.json',
          '--button-text',
          'Open',
          '--button-url',
          'https://example.com',
        ]),
      /Cannot combine --buttons-file/,
    );
    assert.throws(
      () =>
        parseArgs([
          '--text',
          'hi',
          '--buttons-file',
          'buttons.json',
          '--callback-text',
          'OK',
          '--callback-data',
          'ok',
        ]),
      /Cannot combine --buttons-file/,
    );
  });

  it('parses typing flags (--typing, --stop-typing, --typing-once, --typing-action, --typing-timeout, --auto-typing, --no-auto-typing, --keep-typing)', () => {
    const typingOpts = parseArgs([
      '--typing',
      '--typing-action',
      'upload_document',
      '--typing-timeout',
      '300',
    ]);
    assert.equal(typingOpts.typing, true);
    assert.equal(typingOpts.stopTyping, false);
    assert.equal(typingOpts.typingOnce, false);
    assert.equal(typingOpts.typingAction, 'upload_document');
    assert.equal(typingOpts.typingTimeoutSec, 300);

    const onceWithTyping = parseArgs(['--typing', '--typing-once', '--typing-action', 'typing']);
    assert.equal(onceWithTyping.typing, true);
    assert.equal(onceWithTyping.typingOnce, true);

    const onceStandalone = parseArgs(['--typing-once']);
    assert.equal(onceStandalone.typingOnce, true);
    assert.equal(onceStandalone.typingAction, 'typing');

    const stopOpts = parseArgs(['--stop-typing']);
    assert.equal(stopOpts.stopTyping, true);

    const waitAuto = parseArgs([
      '--wait',
      '--auto-typing',
      '--typing-action',
      'record_voice',
      '--typing-timeout',
      '60',
    ]);
    assert.equal(waitAuto.wait, true);
    assert.equal(waitAuto.autoTyping, true);
    assert.equal(waitAuto.typingAction, 'record_voice');
    assert.equal(waitAuto.typingTimeoutSec, 60);

    const waitNoAuto = parseArgs(['--wait', '--no-auto-typing']);
    assert.equal(waitNoAuto.autoTyping, false);

    const keepTypingSend = parseArgs([
      '--text',
      'Still working...',
      '--keep-typing',
      '--typing-timeout',
      '180',
    ]);
    assert.equal(keepTypingSend.keepTyping, true);
    assert.equal(keepTypingSend.typingTimeoutSec, 180);
  });

  it('rejects invalid typing flag values and incompatible typing flag combinations', () => {
    assert.throws(
      () => parseArgs(['--typing', '--typing-action', 'invalid_action']),
      /Invalid --typing-action/,
    );
    assert.throws(() => parseArgs(['--typing', '--typing-action', '']), /Empty value/);
    assert.throws(
      () => parseArgs(['--typing', '--typing-action']),
      /Missing value for --typing-action/,
    );

    for (const badTimeout of ['4', '1801', '0', '-5', 'abc', 'NaN', 'Infinity', '']) {
      assert.throws(
        () => parseArgs(['--typing', '--typing-timeout', badTimeout]),
        /Invalid --typing-timeout/,
      );
    }
    assert.throws(
      () => parseArgs(['--typing', '--typing-timeout']),
      /Missing value for --typing-timeout/,
    );

    assert.throws(
      () => parseArgs(['--wait', '--auto-typing', '--no-auto-typing']),
      /Cannot combine --auto-typing and --no-auto-typing/,
    );
    assert.throws(() => parseArgs(['--typing', '--stop-typing']), /Cannot combine modes/);
    assert.throws(() => parseArgs(['--typing', '--wait']), /Cannot combine modes/);
    assert.throws(() => parseArgs(['--typing', '--text', 'hi']), /Cannot combine --typing/);
    assert.throws(
      () => parseArgs(['--stop-typing', '--text', 'hi']),
      /Cannot combine --stop-typing/,
    );
    assert.throws(() => parseArgs(['--typing-once', '--wait']), /Cannot combine modes/);
    assert.throws(
      () => parseArgs(['--typing-once', '--text', 'hi']),
      /Cannot combine --typing-once/,
    );
    assert.throws(() => parseArgs(['--wait', '--keep-typing']), /Cannot combine --keep-typing/);
    assert.throws(() => parseArgs(['--typing', '--keep-typing']), /Cannot combine --keep-typing/);
    assert.throws(
      () => parseArgs(['--stop-typing', '--keep-typing']),
      /Cannot combine --keep-typing/,
    );
  });
});

describe('buildInlineKeyboard', () => {
  it('parses flat button array from --buttons-file into one button per row', () => {
    const dir = makeTempDir();
    try {
      const file = path.join(dir, 'buttons.json');
      fs.writeFileSync(
        file,
        JSON.stringify([
          { text: 'Approve', callback_data: 'approve:1' },
          { text: 'Open PR', url: 'https://example.com/pr/1' },
        ]),
        'utf8',
      );

      const markup = buildInlineKeyboard({ buttonsFile: 'buttons.json', cwd: dir });
      assert.deepEqual(markup, {
        inline_keyboard: [
          [{ text: 'Approve', callback_data: 'approve:1' }],
          [{ text: 'Open PR', url: 'https://example.com/pr/1' }],
        ],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses 2D row button array from --buttons-file', () => {
    const dir = makeTempDir();
    try {
      const file = path.join(dir, 'rows.json');
      fs.writeFileSync(
        file,
        JSON.stringify([
          [
            { text: 'Yes', callback_data: 'yes' },
            { text: 'No', callback_data: 'no' },
          ],
          [{ text: 'Docs', url: 'https://example.com/docs' }],
        ]),
        'utf8',
      );

      const markup = buildInlineKeyboard({ buttonsFile: file, cwd: dir });
      assert.deepEqual(markup, {
        inline_keyboard: [
          [
            { text: 'Yes', callback_data: 'yes' },
            { text: 'No', callback_data: 'no' },
          ],
          [{ text: 'Docs', url: 'https://example.com/docs' }],
        ],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws CliError for invalid or empty --buttons-file', () => {
    const dir = makeTempDir();
    try {
      const emptyFile = path.join(dir, 'empty.json');
      fs.writeFileSync(emptyFile, '[]', 'utf8');
      assert.throws(() => buildInlineKeyboard({ buttonsFile: emptyFile, cwd: dir }), CliError);

      const badJson = path.join(dir, 'bad.json');
      fs.writeFileSync(badJson, '{invalid', 'utf8');
      assert.throws(() => buildInlineKeyboard({ buttonsFile: badJson, cwd: dir }), CliError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds keyboard from --callback-text/--callback-data and --button-text/--button-url', () => {
    const markup = buildInlineKeyboard({
      callbackText: 'Ship it',
      callbackData: 'deploy:prod',
      buttonText: 'Preview',
      buttonUrl: 'https://example.com/preview',
    });

    assert.deepEqual(markup, {
      inline_keyboard: [
        [{ text: 'Ship it', callback_data: 'deploy:prod' }],
        [{ text: 'Preview', url: 'https://example.com/preview' }],
      ],
    });
  });
});
