#!/usr/bin/env node

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OLXMCPServer } from './core/server.js';
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_CONCURRENCY,
  isLoopbackHost,
  parseCliOptions,
} from './cli/options.js';
import { HEALTH_PATH, MCP_PATH, startHttpServer } from './transports/http.js';

// Get version from package.json
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJsonPath = join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
const version = packageJson.version;

// Handle --version flag
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log(version);
  process.exit(0);
}

// Handle --help flag
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`
OLX MCP Server v${version}
A Model Context Protocol server for searching OLX listings across Europe.

Usage: olx-mcp [--transport stdio|http] [--host <host>] [--port <port>]
              [--allowed-hosts <host:port,...>] [--allow-any-host]
              [--allowed-origins <origin,...>] [--auth-token <token>]
              [--max-concurrency <1-32>]

Options:
  --transport        stdio (default) or http (Streamable HTTP)   env: OLX_MCP_TRANSPORT
  --host             HTTP bind address (default ${DEFAULT_HTTP_HOST})       env: OLX_MCP_HOST
  --port             HTTP port (default ${DEFAULT_HTTP_PORT})                    env: OLX_MCP_PORT
  --allowed-hosts    Accepted Host headers, comma-separated      env: OLX_MCP_ALLOWED_HOSTS
                     (default: loopback addresses on loopback; required on non-loopback unless --allow-any-host)
  --allow-any-host   Disable Host header validation (unsafe)     env: OLX_MCP_ALLOW_ANY_HOST
  --allowed-origins  Accepted CORS Origin headers (default none) env: OLX_MCP_ALLOWED_ORIGINS
  --auth-token       Require Authorization: Bearer <token>       env: OLX_MCP_AUTH_TOKEN
                     (prefer OLX_MCP_AUTH_TOKEN; CLI flags are visible in ps)
  --max-concurrency  Max concurrent browser scrapes (default ${DEFAULT_MAX_CONCURRENCY})  env: OLX_MCP_MAX_CONCURRENCY

STDIO is what Claude Desktop uses. Configure it in your claude_desktop_config.json:

{
  "mcpServers": {
    "olx-mcp": {
      "command": "olx-mcp"
    }
  }
}

With --transport http the MCP endpoint is http://<host>:<port>${MCP_PATH}
and a readiness/health check is served at ${HEALTH_PATH}.

Supports domains: olx.pt, olx.pl, olx.bg, olx.ro, olx.ua
  `);
  process.exit(0);
}

async function main() {
  let options;
  try {
    options = parseCliOptions(process.argv.slice(2), process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }

  const server = new OLXMCPServer({
    name: 'olx-mcp-server',
    version: version,
    headless: true,
    maxConcurrency: options.maxConcurrency,
  });

  let closeHttpServer: (() => Promise<void>) | undefined;
  let shuttingDown = false;

  // Idempotent graceful shutdown registered before startup so SIGINT/SIGTERM during
  // Chromium launch or HTTP bind cleanly tears down partially initialized resources.
  const shutdown = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; forcing exit.');
      process.exit(exitCode || 1);
    }, 10_000);
    forceExitTimer.unref?.();
    try {
      await closeHttpServer?.();
    } catch (error) {
      console.error('Error closing HTTP server:', error);
    } finally {
      await server.cleanup().catch(error => {
        console.error('Error cleaning up server:', error);
      });
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }
  };

  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('uncaughtException', error => {
    console.error('Uncaught exception:', error);
    void shutdown(1);
  });
  process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled rejection at:', promise, 'reason:', reason);
    void shutdown(1);
  });

  try {
    // Initialize the server (browser, scrapers, tools)
    await server.initialize();
    if (shuttingDown) return;

    if (options.transport === 'http') {
      if (!isLoopbackHost(options.host) && !options.authToken) {
        console.error(
          'WARNING: Binding HTTP MCP server to a non-loopback address without --auth-token (OLX_MCP_AUTH_TOKEN). Keep this endpoint on a private network.'
        );
      }
      if (options.allowAnyHost) {
        console.error(
          'WARNING: Host header DNS-rebinding protection is disabled (--allow-any-host).'
        );
      }

      const http = await startHttpServer(signal => server.createProtocolServer(signal), {
        host: options.host,
        port: options.port,
        allowedHosts: options.allowedHosts,
        allowAnyHost: options.allowAnyHost,
        allowedOrigins: options.allowedOrigins,
        authToken: options.authToken,
        maxConcurrency: options.maxConcurrency,
        isHealthy: () => server.isHealthy(),
      });
      if (shuttingDown) {
        await http.close().catch(() => {});
        return;
      }
      closeHttpServer = http.close;
      const { address, port } = http.address;
      const shownHost = address.includes(':') ? `[${address}]` : address;
      console.error(`OLX MCP Server listening on http://${shownHost}:${port}${MCP_PATH}`);
    } else {
      // Create and connect STDIO transport
      await server.connect(new StdioServerTransport());
      console.error('OLX MCP Server started successfully'); // Log to stderr to avoid interfering with STDIO
    }
  } catch (error) {
    if (shuttingDown) return;
    console.error('Failed to start server:', error);
    await shutdown(1);
  }
}

// Only run if this file is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(async error => {
    console.error('Server startup failed:', error);
    process.exit(1);
  });
}
