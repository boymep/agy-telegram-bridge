import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DaemonConfigError,
  buildChildEnv,
  loadAndValidateDaemonConfig,
  redactDaemonSecrets,
  resolveAgyBin,
  resolveBridgeBinPath,
  runDaemon,
} from './daemon.js';
import type { LoadDaemonConfigOptions, RunDaemonOptions } from './daemon.js';

export const DEFAULT_LAUNCHD_LABEL = 'com.agy-telegram-bridge.daemon';
export const DEFAULT_LAUNCHD_THROTTLE_INTERVAL = 10;

const LABEL_PATTERN = /^[a-zA-Z0-9._-]+$/;

export interface LaunchdPlistOptions {
  label?: string;
  nodeBin: string;
  bridgeBinPath: string;
  configPath: string;
  workDir: string;
  logsDir: string;
  stateDir?: string;
  homeDir?: string;
  pathEnv?: string;
  agyBin?: string;
  includeNodeBinEnv?: boolean;
  throttleInterval?: number;
  standardOutPath?: string;
  standardErrorPath?: string;
}

export interface InstallLaunchdOptions {
  configPath: string;
  label?: string;
  plistPath?: string;
  workDir?: string;
  logsDir?: string;
  stateDir?: string;
  nodeBin?: string;
  agyBin?: string;
  bridgeBinPath?: string;
  dryRun?: boolean;
  noLoad?: boolean;
  printOnly?: boolean;
  skipBinaryCheck?: boolean;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export interface InstallLaunchdResult {
  label: string;
  plistPath: string;
  plistContent: string;
  guiDomain: string;
  loaded: boolean;
  dryRun: boolean;
}

export interface UninstallLaunchdOptions {
  label?: string;
  plistPath?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export interface UninstallLaunchdResult {
  label: string;
  plistPath: string;
  guiDomain: string;
  removed: boolean;
  dryRun: boolean;
}

export type DaemonCliCommand = 'run' | 'plist' | 'install-launchd' | 'uninstall-launchd' | 'help';

export interface ParsedDaemonCliArgs {
  command: DaemonCliCommand;
  configPath?: string;
  dryRun: boolean;
  noLoad: boolean;
  label?: string;
  outPath?: string;
  plistPath?: string;
  nodeBin?: string;
  agyBin?: string;
  workDir?: string;
  logsDir?: string;
  stateDir?: string;
}

export interface RunDaemonCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  bridgeBinPath?: string;
  signal?: AbortSignal;
}

/**
 * Escape XML special characters for safe interpolation inside plist XML strings.
 */
export function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function validateLaunchdLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed || !LABEL_PATTERN.test(trimmed)) {
    throw new Error(`Invalid launchd label "${label}": must match /^[a-zA-Z0-9._-]+$/.`);
  }
  return trimmed;
}

/**
 * Resolve the default macOS LaunchAgent plist path (`~/Library/LaunchAgents/<label>.plist`).
 */
export function getDefaultLaunchdPlistPath(
  label: string = DEFAULT_LAUNCHD_LABEL,
  homeDir?: string,
): string {
  const validLabel = validateLaunchdLabel(label);
  const resolvedHome = homeDir?.trim() || os.homedir();
  return path.join(resolvedHome, 'Library', 'LaunchAgents', `${validLabel}.plist`);
}

function getGuiDomain(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `gui/${uid}`;
}

/**
 * Render a macOS LaunchAgent plist XML document for `agy-telegram-bridge daemon`.
 */
export function renderLaunchdPlist(options: LaunchdPlistOptions): string {
  const label = validateLaunchdLabel(options.label ?? DEFAULT_LAUNCHD_LABEL);
  const homeDir = options.homeDir?.trim() || os.homedir();
  const throttleInterval = options.throttleInterval ?? DEFAULT_LAUNCHD_THROTTLE_INTERVAL;
  const standardOutPath = options.standardOutPath ?? path.join(options.logsDir, 'launchd.out.log');
  const standardErrorPath =
    options.standardErrorPath ?? path.join(options.logsDir, 'launchd.err.log');

  const programArgs = [
    options.nodeBin,
    options.bridgeBinPath,
    'daemon',
    '--config',
    options.configPath,
    '--logs-dir',
    options.logsDir,
  ];
  if (options.stateDir) {
    programArgs.push('--state-dir', options.stateDir);
  }
  if (options.agyBin) {
    programArgs.push('--agy-bin', options.agyBin);
  }

  const computedPath =
    options.pathEnv ??
    buildChildEnv({}, options.nodeBin, options.agyBin ?? '/opt/homebrew/bin/agy').PATH ??
    '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';

  const envEntries: Array<[string, string]> = [
    ['HOME', homeDir],
    ['PATH', computedPath],
  ];
  if (options.agyBin) {
    envEntries.push(['AGY_BIN', options.agyBin]);
  }
  if (options.includeNodeBinEnv) {
    envEntries.push(['NODE_BIN', options.nodeBin]);
  }

  const programArgsXml = programArgs
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join('\n');

  const envXml = envEntries
    .map(([key, val]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(val)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '',
    '  <key>ProgramArguments</key>',
    '  <array>',
    programArgsXml,
    '  </array>',
    '',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(options.workDir)}</string>`,
    '',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '',
    '  <key>ThrottleInterval</key>',
    `  <integer>${Math.max(1, Math.floor(throttleInterval))}</integer>`,
    '',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(standardOutPath)}</string>`,
    '',
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(standardErrorPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Validate daemon config, render and install the macOS LaunchAgent plist,
 * verify it with `plutil -lint`, and load it via `launchctl`.
 */
export function installLaunchdService(options: InstallLaunchdOptions): InstallLaunchdResult {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const label = validateLaunchdLabel(options.label ?? DEFAULT_LAUNCHD_LABEL);
  const homeDir = env.HOME || os.homedir();
  const guiDomain = getGuiDomain();

  const loadOpts: LoadDaemonConfigOptions = {
    configPath: options.configPath,
    env,
    ...(options.logsDir !== undefined ? { logsDir: options.logsDir } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    ...(options.nodeBin !== undefined ? { nodeBin: options.nodeBin } : {}),
    ...(options.agyBin !== undefined ? { agyBin: options.agyBin } : {}),
    ...(options.bridgeBinPath !== undefined ? { bridgeBinPath: options.bridgeBinPath } : {}),
    ...(options.skipBinaryCheck !== undefined ? { skipBinaryCheck: options.skipBinaryCheck } : {}),
  };

  const resolved = loadAndValidateDaemonConfig(loadOpts);
  const workDir = options.workDir
    ? path.resolve(options.workDir)
    : path.dirname(resolved.configPath);
  const plistPath = options.plistPath
    ? path.resolve(options.plistPath)
    : getDefaultLaunchdPlistPath(label, homeDir);

  const pathEnv = buildChildEnv(env, resolved.nodeBin, resolved.agyBin).PATH;
  const plistContent = renderLaunchdPlist({
    label,
    nodeBin: resolved.nodeBin,
    bridgeBinPath: resolved.bridgeBinPath,
    configPath: resolved.configPath,
    workDir,
    logsDir: resolved.logsDir,
    stateDir: resolved.stateDir,
    homeDir,
    ...(pathEnv !== undefined ? { pathEnv } : {}),
    agyBin: resolved.agyBin,
    includeNodeBinEnv: true,
  });

  if (options.printOnly) {
    stdout.write(plistContent);
    return {
      label,
      plistPath,
      plistContent,
      guiDomain,
      loaded: false,
      dryRun: Boolean(options.dryRun),
    };
  }

  if (options.dryRun) {
    stdout.write(
      [
        'LaunchAgent dry-run OK:',
        `  label:  ${label}`,
        `  plist:  ${plistPath}`,
        `  domain: ${guiDomain}`,
        `  config: ${resolved.configPath}`,
        `  logs:   ${resolved.logsDir}`,
        `  state:  ${resolved.stateDir}`,
        '  (No files written and launchctl was not called.)',
        '',
      ].join('\n'),
    );
    return {
      label,
      plistPath,
      plistContent,
      guiDomain,
      loaded: false,
      dryRun: true,
    };
  }

  fs.mkdirSync(resolved.logsDir, { recursive: true });
  fs.mkdirSync(resolved.stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });

  stdout.write(`Writing LaunchAgent plist to ${plistPath}...\n`);
  fs.writeFileSync(plistPath, plistContent, 'utf8');

  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-lint', plistPath], { stdio: 'pipe' });
  }

  let loaded = false;
  if (!options.noLoad) {
    if (process.platform !== 'darwin') {
      throw new Error(
        `Cannot load LaunchAgent on platform "${process.platform}". Use --no-load or "daemon plist" on non-macOS systems.`,
      );
    }

    stdout.write(`Reloading LaunchAgent ${label} in ${guiDomain}...\n`);
    try {
      execFileSync('launchctl', ['bootout', `${guiDomain}/${label}`], { stdio: 'ignore' });
    } catch {
      // Ignore error when service is not currently loaded
    }

    execFileSync('launchctl', ['bootstrap', guiDomain, plistPath], { stdio: 'pipe' });
    execFileSync('launchctl', ['kickstart', '-k', `${guiDomain}/${label}`], { stdio: 'pipe' });
    loaded = true;
  }

  stdout.write(
    [
      loaded
        ? `Installed and started ${label}.`
        : `Installed plist for ${label} (not loaded due to --no-load).`,
      `Check status: launchctl print ${guiDomain}/${label} | head -n 30`,
      `Check runtime state: cat ${path.join(resolved.stateDir, 'status.json')}`,
      '',
    ].join('\n'),
  );

  return {
    label,
    plistPath,
    plistContent,
    guiDomain,
    loaded,
    dryRun: false,
  };
}

/**
 * Stop (`launchctl bootout`) and remove a macOS LaunchAgent plist file.
 */
export function uninstallLaunchdService(
  options: UninstallLaunchdOptions = {},
): UninstallLaunchdResult {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const label = validateLaunchdLabel(options.label ?? DEFAULT_LAUNCHD_LABEL);
  const homeDir = env.HOME || os.homedir();
  const guiDomain = getGuiDomain();
  const plistPath = options.plistPath
    ? path.resolve(options.plistPath)
    : getDefaultLaunchdPlistPath(label, homeDir);

  if (options.dryRun) {
    stdout.write(
      [
        'LaunchAgent uninstall dry-run:',
        `  label:  ${label}`,
        `  plist:  ${plistPath}`,
        `  domain: ${guiDomain}`,
        '  (No files removed and launchctl was not called.)',
        '',
      ].join('\n'),
    );
    return {
      label,
      plistPath,
      guiDomain,
      removed: false,
      dryRun: true,
    };
  }

  if (process.platform === 'darwin') {
    stdout.write(`Stopping LaunchAgent ${label} in ${guiDomain}...\n`);
    try {
      execFileSync('launchctl', ['bootout', `${guiDomain}/${label}`], { stdio: 'ignore' });
    } catch {
      // Ignore error when service is already stopped
    }
  }

  let removed = false;
  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
    removed = true;
    stdout.write(`Removed ${plistPath}.\n`);
  } else {
    stdout.write(`Plist not found at ${plistPath} (already removed).\n`);
  }

  stdout.write(`Uninstalled ${label}.\n`);
  return {
    label,
    plistPath,
    guiDomain,
    removed,
    dryRun: false,
  };
}

const VALUE_FLAGS = new Set([
  '--config',
  '--label',
  '--out',
  '--plist-path',
  '--node-bin',
  '--agy-bin',
  '--work-dir',
  '--logs-dir',
  '--state-dir',
]);

const ALLOWED_FLAGS_BY_COMMAND: Record<Exclude<DaemonCliCommand, 'help'>, ReadonlySet<string>> = {
  run: new Set(['--config', '--dry-run', '--logs-dir', '--state-dir', '--node-bin', '--agy-bin']),
  plist: new Set([
    '--config',
    '--label',
    '--out',
    '--node-bin',
    '--agy-bin',
    '--work-dir',
    '--logs-dir',
    '--state-dir',
  ]),
  'install-launchd': new Set([
    '--config',
    '--label',
    '--plist-path',
    '--dry-run',
    '--no-load',
    '--node-bin',
    '--agy-bin',
    '--work-dir',
    '--logs-dir',
    '--state-dir',
  ]),
  'uninstall-launchd': new Set(['--label', '--plist-path', '--dry-run']),
};

/**
 * Parse CLI arguments following the `daemon` subcommand.
 */
export function parseDaemonCliArgs(args: string[]): ParsedDaemonCliArgs {
  let command: DaemonCliCommand = 'run';
  let startIndex = 0;

  const first = args[0];
  if (first === '--help' || first === '-h') {
    return { command: 'help', dryRun: false, noLoad: false };
  }
  if (first === 'plist' || first === 'install-launchd' || first === 'uninstall-launchd') {
    command = first;
    startIndex = 1;
  } else if (first && !first.startsWith('-')) {
    throw new Error(
      `Unknown daemon subcommand: "${first}". Expected one of: plist, install-launchd, uninstall-launchd (or omit to run daemon).`,
    );
  }

  let configPath: string | undefined;
  let dryRun = false;
  let noLoad = false;
  let label: string | undefined;
  let outPath: string | undefined;
  let plistPath: string | undefined;
  let nodeBin: string | undefined;
  let agyBin: string | undefined;
  let workDir: string | undefined;
  let logsDir: string | undefined;
  let stateDir: string | undefined;

  const allowedFlags = ALLOWED_FLAGS_BY_COMMAND[command];

  for (let i = startIndex; i < args.length; i += 1) {
    const rawArg = args[i];
    if (!rawArg) continue;

    if (rawArg === '--help' || rawArg === '-h') {
      return { command: 'help', dryRun: false, noLoad: false };
    }

    let flag = rawArg;
    let inlineValue: string | undefined;
    const eqIdx = rawArg.indexOf('=');
    if (eqIdx > 0 && rawArg.startsWith('--')) {
      flag = rawArg.slice(0, eqIdx);
      inlineValue = rawArg.slice(eqIdx + 1);
    }

    if (!flag.startsWith('-')) {
      throw new Error(`Unexpected positional argument for "daemon ${command}": ${rawArg}`);
    }

    if (!allowedFlags.has(flag)) {
      throw new Error(`Unknown or unsupported option for "daemon ${command}": ${flag}`);
    }

    if (flag === '--dry-run') {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
      dryRun = true;
      continue;
    }

    if (flag === '--no-load') {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
      noLoad = true;
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = args[i + 1];
        if (!next || next.startsWith('-')) {
          throw new Error(`Missing value for ${flag}`);
        }
        value = next;
        i += 1;
      }
      if (!value.trim()) {
        throw new Error(`Empty value for ${flag}`);
      }

      switch (flag) {
        case '--config':
          configPath = value;
          break;
        case '--label':
          label = value;
          break;
        case '--out':
          outPath = value;
          break;
        case '--plist-path':
          plistPath = value;
          break;
        case '--node-bin':
          nodeBin = value;
          break;
        case '--agy-bin':
          agyBin = value;
          break;
        case '--work-dir':
          workDir = value;
          break;
        case '--logs-dir':
          logsDir = value;
          break;
        case '--state-dir':
          stateDir = value;
          break;
      }
      continue;
    }

    throw new Error(`Unknown option: ${flag}`);
  }

  return {
    command,
    dryRun,
    noLoad,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(plistPath !== undefined ? { plistPath } : {}),
    ...(nodeBin !== undefined ? { nodeBin } : {}),
    ...(agyBin !== undefined ? { agyBin } : {}),
    ...(workDir !== undefined ? { workDir } : {}),
    ...(logsDir !== undefined ? { logsDir } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
  };
}

/**
 * Return formatted CLI usage text for `agy-tg daemon`.
 */
export function getDaemonHelpText(): string {
  return [
    'Usage:',
    '  agy-tg daemon [--config <path>] [--dry-run] [--logs-dir <dir>] [--state-dir <dir>]',
    '                [--node-bin <path>] [--agy-bin <path>]',
    '  agy-tg daemon plist [--config <path>] [--label <label>] [--out <path>]',
    '                      [--node-bin <path>] [--agy-bin <path>] [--work-dir <dir>]',
    '                      [--logs-dir <dir>] [--state-dir <dir>]',
    '  agy-tg daemon install-launchd [--config <path>] [--label <label>] [--plist-path <path>]',
    '                                [--dry-run] [--no-load] [--node-bin <path>] [--agy-bin <path>]',
    '                                [--work-dir <dir>] [--logs-dir <dir>] [--state-dir <dir>]',
    '  agy-tg daemon uninstall-launchd [--label <label>] [--plist-path <path>] [--dry-run]',
    '',
    'Options:',
    '  --config <path>      Path to bots.json (default: ./bots.json)',
    '  --dry-run            Validate config or preview actions without executing side effects',
    '  --no-load            Write and lint plist without loading via launchctl',
    `  --label <label>      macOS LaunchAgent label (default: ${DEFAULT_LAUNCHD_LABEL})`,
    '  --out <path>         Write generated plist XML to a file instead of stdout',
    '  --plist-path <path>  Override target LaunchAgent plist path',
    '  --node-bin <path>    Override Node.js binary path',
    '  --agy-bin <path>     Override Antigravity CLI (agy) binary path',
    '  --work-dir <dir>     Working directory for LaunchAgent (default: dirname(config))',
    '  --logs-dir <dir>     Directory for daemon/bot/launchd logs (default: <configDir>/logs)',
    '  --state-dir <dir>    Directory for status.json and bot state (default: <configDir>/state)',
    '  -h, --help           Show this help message',
    '',
  ].join('\n');
}

/**
 * Route and execute `agy-tg daemon ...` CLI subcommands.
 */
export async function runDaemonCli(
  args: string[],
  options: RunDaemonCliOptions = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let parsed: ParsedDaemonCliArgs;
  try {
    parsed = parseDaemonCliArgs(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`Error: ${message}\n\n${getDaemonHelpText()}`);
    return 1;
  }

  if (parsed.command === 'help') {
    stdout.write(getDaemonHelpText());
    return 0;
  }

  const resolveFromCwd = (p: string): string => path.resolve(cwd, p);

  if (parsed.command === 'run') {
    const runOpts: RunDaemonOptions = {
      configPath: resolveFromCwd(parsed.configPath ?? 'bots.json'),
      dryRun: parsed.dryRun,
      env,
      stdout,
      stderr,
      ...(parsed.logsDir !== undefined ? { logsDir: resolveFromCwd(parsed.logsDir) } : {}),
      ...(parsed.stateDir !== undefined ? { stateDir: resolveFromCwd(parsed.stateDir) } : {}),
      ...(parsed.nodeBin !== undefined ? { nodeBin: parsed.nodeBin } : {}),
      ...(parsed.agyBin !== undefined ? { agyBin: parsed.agyBin } : {}),
      ...(options.bridgeBinPath !== undefined ? { bridgeBinPath: options.bridgeBinPath } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };
    return runDaemon(runOpts);
  }

  if (parsed.command === 'plist') {
    const configPath = resolveFromCwd(parsed.configPath ?? 'bots.json');
    const configDir = path.dirname(configPath);
    let fileLogsDir: string | undefined;
    let fileStateDir: string | undefined;
    let fileNodeBin: string | undefined;
    let fileAgyBin: string | undefined;
    try {
      if (fs.existsSync(configPath)) {
        const raw: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const obj = raw as Record<string, unknown>;
          if (typeof obj.logsDir === 'string' && obj.logsDir.trim()) {
            fileLogsDir = path.resolve(configDir, obj.logsDir.trim());
          }
          if (typeof obj.stateDir === 'string' && obj.stateDir.trim()) {
            fileStateDir = path.resolve(configDir, obj.stateDir.trim());
          }
          if (typeof obj.nodeBin === 'string' && obj.nodeBin.trim()) {
            fileNodeBin = obj.nodeBin.trim();
          }
          if (typeof obj.agyBin === 'string' && obj.agyBin.trim()) {
            fileAgyBin = obj.agyBin.trim();
          }
        }
      }
    } catch {
      // Best-effort read of optional top-level paths from bots.json
    }

    const workDir = parsed.workDir ? resolveFromCwd(parsed.workDir) : configDir;
    const logsDir = parsed.logsDir
      ? resolveFromCwd(parsed.logsDir)
      : (fileLogsDir ?? path.join(configDir, 'logs'));
    const stateDir = parsed.stateDir
      ? resolveFromCwd(parsed.stateDir)
      : (fileStateDir ?? path.join(configDir, 'state'));
    const nodeBin = parsed.nodeBin ?? fileNodeBin ?? env.NODE_BIN ?? process.execPath;
    const agyBin = parsed.agyBin ?? fileAgyBin ?? resolveAgyBin(undefined, env);
    const bridgeBinPath = options.bridgeBinPath ?? resolveBridgeBinPath();
    const homeDir = env.HOME || os.homedir();
    const pathEnv = buildChildEnv(env, nodeBin, agyBin).PATH;

    try {
      const plistContent = renderLaunchdPlist({
        ...(parsed.label !== undefined ? { label: parsed.label } : {}),
        nodeBin,
        bridgeBinPath,
        configPath,
        workDir,
        logsDir,
        stateDir,
        homeDir,
        ...(pathEnv !== undefined ? { pathEnv } : {}),
        agyBin,
        includeNodeBinEnv: true,
      });

      if (parsed.outPath) {
        const outFile = resolveFromCwd(parsed.outPath);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, plistContent, 'utf8');
        stdout.write(`Wrote LaunchAgent plist to ${outFile}\n`);
      } else {
        stdout.write(plistContent);
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`Error: ${redactDaemonSecrets(message)}\n`);
      return 1;
    }
  }

  if (parsed.command === 'install-launchd') {
    try {
      const installOpts: InstallLaunchdOptions = {
        configPath: resolveFromCwd(parsed.configPath ?? 'bots.json'),
        dryRun: parsed.dryRun,
        noLoad: parsed.noLoad,
        env,
        stdout,
        stderr,
        ...(parsed.label !== undefined ? { label: parsed.label } : {}),
        ...(parsed.plistPath !== undefined ? { plistPath: resolveFromCwd(parsed.plistPath) } : {}),
        ...(parsed.workDir !== undefined ? { workDir: resolveFromCwd(parsed.workDir) } : {}),
        ...(parsed.logsDir !== undefined ? { logsDir: resolveFromCwd(parsed.logsDir) } : {}),
        ...(parsed.stateDir !== undefined ? { stateDir: resolveFromCwd(parsed.stateDir) } : {}),
        ...(parsed.nodeBin !== undefined ? { nodeBin: parsed.nodeBin } : {}),
        ...(parsed.agyBin !== undefined ? { agyBin: parsed.agyBin } : {}),
        ...(options.bridgeBinPath !== undefined ? { bridgeBinPath: options.bridgeBinPath } : {}),
      };
      installLaunchdService(installOpts);
      return 0;
    } catch (err) {
      if (err instanceof DaemonConfigError) {
        stderr.write('LaunchAgent install aborted due to config errors:\n');
        for (const msg of err.errors) {
          stderr.write(`  - ${redactDaemonSecrets(msg)}\n`);
        }
        return 1;
      }
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`Error: ${redactDaemonSecrets(message)}\n`);
      return 1;
    }
  }

  if (parsed.command === 'uninstall-launchd') {
    try {
      const uninstallOpts: UninstallLaunchdOptions = {
        dryRun: parsed.dryRun,
        env,
        stdout,
        stderr,
        ...(parsed.label !== undefined ? { label: parsed.label } : {}),
        ...(parsed.plistPath !== undefined ? { plistPath: resolveFromCwd(parsed.plistPath) } : {}),
      };
      uninstallLaunchdService(uninstallOpts);
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`Error: ${redactDaemonSecrets(message)}\n`);
      return 1;
    }
  }

  return 1;
}
