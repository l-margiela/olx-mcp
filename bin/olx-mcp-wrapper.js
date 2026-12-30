#!/usr/bin/env node

import { spawn } from 'child_process';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const serverPath = resolve(__dirname, '../dist/index.js');

// Forward all CLI arguments (including --help, --version, and HTTP transport flags)
// directly to the server process, keeping serverPath first so Node never parses
// forwarded user arguments as Node runtime flags.
const child = spawn(process.execPath, [serverPath, ...process.argv.slice(2)], {
  stdio: 'inherit',
  detached: false,
});

// Forward signals to child process
process.on('SIGINT', () => {
  child.kill('SIGINT');
});

process.on('SIGTERM', () => {
  child.kill('SIGTERM');
});

// Exit cleanly on spawn errors (e.g., missing dist/index.js)
child.on('error', error => {
  console.error('Failed to start OLX MCP server:', error);
  process.exit(1);
});

// Exit with same code as child (non-zero when terminated by signal)
child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
