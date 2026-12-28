import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnvContent, loadEnv, saveChatId } from '../src/env.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tg-env-'));
}

describe('parseEnvContent', () => {
  it('parses basic key-value pairs, skips comments and blank lines', () => {
    const parsed = parseEnvContent(`
# Comment line
TELEGRAM_BOT_TOKEN=TEST_TOKEN_VALUE
TELEGRAM_CHAT_ID=999001

export STT_PROVIDER=openai
    `);

    assert.deepEqual(parsed, {
      TELEGRAM_BOT_TOKEN: 'TEST_TOKEN_VALUE',
      TELEGRAM_CHAT_ID: '999001',
      STT_PROVIDER: 'openai',
    });
  });

  it('handles double quotes, single quotes, escapes, and inline comments', () => {
    const parsed = parseEnvContent(`
DOUBLE="hello\\nworld" # trailing comment
SINGLE='literal\\nvalue' # comment
UNQUOTED=plain_value   # inline comment
HASH_INSIDE=foo#bar
EMPTY=
    `);

    assert.equal(parsed.DOUBLE, 'hello\nworld');
    assert.equal(parsed.SINGLE, 'literal\\nvalue');
    assert.equal(parsed.UNQUOTED, 'plain_value');
    assert.equal(parsed.HASH_INSIDE, 'foo#bar');
    assert.equal(parsed.EMPTY, '');
  });
});

describe('loadEnv', () => {
  it('gives process/baseEnv precedence over .env file values', () => {
    const dir = makeTempDir();
    try {
      fs.writeFileSync(
        path.join(dir, '.env'),
        'TELEGRAM_BOT_TOKEN=from_file\nTELEGRAM_CHAT_ID=111222\nGEMINI_API_KEY=from_file_key\n',
        'utf8',
      );

      const env = loadEnv({
        cwd: dir,
        baseEnv: {
          TELEGRAM_BOT_TOKEN: 'from_process_env',
          TELEGRAM_CHAT_ID: '',
        },
      });

      assert.equal(env.TELEGRAM_BOT_TOKEN, 'from_process_env');
      assert.equal(env.TELEGRAM_CHAT_ID, '111222');
      assert.equal(env.GEMINI_API_KEY, 'from_file_key');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports explicit --env-file and throws if explicit file is missing', () => {
    const dir = makeTempDir();
    try {
      const customPath = path.join(dir, 'custom.env');
      fs.writeFileSync(customPath, 'TELEGRAM_BOT_TOKEN=custom_token\n', 'utf8');

      const env = loadEnv({ cwd: dir, envFile: 'custom.env', baseEnv: {} });
      assert.equal(env.TELEGRAM_BOT_TOKEN, 'custom_token');

      assert.throws(
        () => loadEnv({ cwd: dir, envFile: 'does-not-exist.env', baseEnv: {} }),
        /Env file not found/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns baseEnv cleanly when default .env does not exist', () => {
    const dir = makeTempDir();
    try {
      const env = loadEnv({ cwd: dir, baseEnv: { FOO: 'bar' } });
      assert.equal(env.FOO, 'bar');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('saveChatId', () => {
  it('updates an existing TELEGRAM_CHAT_ID without clobbering unrelated keys or comments', () => {
    const dir = makeTempDir();
    try {
      const envPath = path.join(dir, '.env');
      fs.writeFileSync(
        envPath,
        '# Bot config\nTELEGRAM_BOT_TOKEN=TOKEN_ABC\nTELEGRAM_CHAT_ID=\nGEMINI_API_KEY=KEY_XYZ\n',
        'utf8',
      );

      const written = saveChatId('5551234', { envPath });
      assert.equal(written, true);

      const updated = fs.readFileSync(envPath, 'utf8');
      assert.equal(
        updated,
        '# Bot config\nTELEGRAM_BOT_TOKEN=TOKEN_ABC\nTELEGRAM_CHAT_ID=5551234\nGEMINI_API_KEY=KEY_XYZ\n',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends TELEGRAM_CHAT_ID if not present in .env', () => {
    const dir = makeTempDir();
    try {
      const envPath = path.join(dir, '.env');
      fs.writeFileSync(envPath, 'TELEGRAM_BOT_TOKEN=TOKEN_ABC', 'utf8');

      const written = saveChatId('777888', { envPath });
      assert.equal(written, true);

      const updated = fs.readFileSync(envPath, 'utf8');
      assert.equal(updated, 'TELEGRAM_BOT_TOKEN=TOKEN_ABC\nTELEGRAM_CHAT_ID=777888\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns false when file does not exist unless createIfMissing is true (creates with 0o600)', () => {
    const dir = makeTempDir();
    try {
      const envPath = path.join(dir, '.env');
      assert.equal(saveChatId('12345', { envPath }), false);
      assert.equal(fs.existsSync(envPath), false);

      assert.equal(saveChatId('12345', { envPath, createIfMissing: true }), true);
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'TELEGRAM_CHAT_ID=12345\n');
      if (process.platform !== 'win32') {
        const mode = fs.statSync(envPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects newline injection and handles special replacement tokens safely', () => {
    const dir = makeTempDir();
    try {
      const envPath = path.join(dir, '.env');
      fs.writeFileSync(envPath, 'TELEGRAM_CHAT_ID=old\n', 'utf8');

      assert.throws(() => saveChatId('12345\nEVIL=1', { envPath }), /newline/);
      assert.throws(() => saveChatId('12345\rEVIL=1', { envPath }), /newline/);

      assert.equal(saveChatId('12345\n', { envPath }), true);
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'TELEGRAM_CHAT_ID=12345\n');

      assert.equal(saveChatId('$$$&123', { envPath }), true);
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'TELEGRAM_CHAT_ID=$$$&123\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
