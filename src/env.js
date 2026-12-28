import fs from 'node:fs';
import path from 'node:path';

/**
 * Parse a .env file string into a key-value map.
 * Supports comments (#), optional `export ` prefix, single/double quotes, and inline comments.
 *
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvContent(content) {
  const result = {};
  if (!content) return result;

  for (const rawLine of String(content).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let rawVal = line.slice(eqIdx + 1).trim();
    let value = '';

    if (rawVal.startsWith('"')) {
      let escaped = false;
      let closed = false;
      for (let i = 1; i < rawVal.length; i += 1) {
        const ch = rawVal[i];
        if (escaped) {
          if (ch === 'n') value += '\n';
          else if (ch === 'r') value += '\r';
          else if (ch === 't') value += '\t';
          else value += ch;
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          closed = true;
          break;
        } else {
          value += ch;
        }
      }
      if (!closed) {
        value = rawVal.slice(1);
      }
    } else if (rawVal.startsWith("'")) {
      const endIdx = rawVal.indexOf("'", 1);
      value = endIdx === -1 ? rawVal.slice(1) : rawVal.slice(1, endIdx);
    } else {
      const commentIdx = rawVal.search(/\s+#/);
      value = (commentIdx === -1 ? rawVal : rawVal.slice(0, commentIdx)).trim();
    }

    result[key] = value;
  }

  return result;
}

/**
 * Resolve the path to the active .env file.
 *
 * @param {{ envFile?: string, cwd?: string }} [options]
 * @returns {string}
 */
export function resolveEnvPath({ envFile, cwd = process.cwd() } = {}) {
  return envFile ? path.resolve(cwd, envFile) : path.join(cwd, '.env');
}

/**
 * Load environment variables by merging `baseEnv` (higher precedence) with a `.env` file.
 * Throws if an explicit `envFile` path is provided and does not exist.
 *
 * @param {{ envFile?: string, cwd?: string, baseEnv?: Record<string, string | undefined> }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function loadEnv({ envFile, cwd = process.cwd(), baseEnv = process.env } = {}) {
  const env = { ...baseEnv };
  const targetPath = resolveEnvPath({ envFile, cwd });

  if (!fs.existsSync(targetPath)) {
    if (envFile) {
      throw new Error(`Env file not found: ${targetPath}`);
    }
    return env;
  }

  const parsed = parseEnvContent(fs.readFileSync(targetPath, 'utf8'));
  for (const [key, val] of Object.entries(parsed)) {
    if (env[key] === undefined || env[key] === '') {
      env[key] = val;
    }
  }

  return env;
}

/**
 * Update or append `TELEGRAM_CHAT_ID` in a `.env` file without clobbering other keys or comments.
 *
 * @param {string | number} chatId
 * @param {{ envFile?: string, envPath?: string, cwd?: string, createIfMissing?: boolean }} [options]
 * @returns {boolean} True if the file was written, false if skipped because it does not exist.
 */
export function saveChatId(
  chatId,
  { envFile, envPath, cwd = process.cwd(), createIfMissing = false } = {}
) {
  const targetPath = envPath
    ? path.resolve(cwd, envPath)
    : resolveEnvPath({ envFile, cwd });

  const normalizedId = String(chatId ?? '').trim();
  if (!normalizedId) return false;
  if (/[\r\n]/.test(normalizedId)) {
    throw new Error('Invalid chatId: must not contain newline characters.');
  }

  if (!fs.existsSync(targetPath)) {
    if (!createIfMissing) return false;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, `TELEGRAM_CHAT_ID=${normalizedId}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return true;
  }

  const content = fs.readFileSync(targetPath, 'utf8');
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const linePattern = /^([ \t]*(?:export[ \t]+)?TELEGRAM_CHAT_ID=).*$/m;

  let next;
  if (linePattern.test(content)) {
    next = content.replace(linePattern, (_, prefix) => `${prefix}${normalizedId}`);
  } else if (content.length === 0) {
    next = `TELEGRAM_CHAT_ID=${normalizedId}${eol}`;
  } else {
    const separator = content.endsWith('\n') ? '' : eol;
    next = `${content}${separator}TELEGRAM_CHAT_ID=${normalizedId}${eol}`;
  }

  fs.writeFileSync(targetPath, next, 'utf8');
  return true;
}
