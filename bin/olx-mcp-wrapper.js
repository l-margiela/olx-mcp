#!/usr/bin/env node

// Runs the server in this process: a child process would add a second Node runtime
// for the whole life of the server.
import { run } from '../dist/index.js';

// CLI arguments (including --help, --version, and HTTP transport flags) are read
// from process.argv by the server itself.
await run();
