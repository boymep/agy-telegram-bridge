#!/usr/bin/env node
import { runCli } from '../dist/cli.js';

try {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
} catch (err) {
  console.error(err?.message || String(err));
  process.exitCode = typeof err?.exitCode === 'number' ? err.exitCode : 1;
}
