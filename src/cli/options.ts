import { isIP } from 'node:net';

export type TransportType = 'stdio' | 'http';

export interface CliOptions {
  readonly transport: TransportType;
  readonly host: string;
  readonly port: number;
  /**
   * Exact lowercase `Host` header values accepted by the HTTP transport (DNS rebinding protection).
   * Undefined when `--port 0` is used on loopback (resolved after bind) or when `allowAnyHost` is true.
   */
  readonly allowedHosts?: readonly string[] | undefined;
  /** Explicit opt-out of `Host` header validation (required to bind non-loopback without `--allowed-hosts`). */
  readonly allowAnyHost: boolean;
  /** Exact `Origin` header values accepted for browser/CORS clients. Empty rejects all `Origin` headers. */
  readonly allowedOrigins: readonly string[];
  /** Optional Bearer token required on `/mcp` requests. */
  readonly authToken?: string | undefined;
  /** Maximum concurrent MCP tool/HTTP executions sharing the browser instance. */
  readonly maxConcurrency: number;
}

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 3000;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const MAX_ALLOWED_CONCURRENCY = 32;

const STRICT_UNSIGNED_INT = /^\d+$/;
const IPV4_OCTET = '(?:0|[1-9]\\d?|1\\d\\d|2[0-4]\\d|25[0-5])';
const IPV4_LOOPBACK = new RegExp(`^127\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`);
const IPV6_MAPPED_LOOPBACK = new RegExp(
  `^(?:::ffff:|0:0:0:0:0:ffff:)127\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`
);
const INVALID_HOST_CHARS = /[\s/?#@*]|^https?:\/\//i;

/**
 * Normalize a bind host string, unwrapping bracketed IPv6 literals (e.g. `[::1]` -> `::1`)
 * so `httpServer.listen()` accepts them while leaving non-IPv6 inputs untouched.
 */
export function normalizeBindHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes(':')) {
      return inner;
    }
  }
  return trimmed;
}

/** Returns true when `host` identifies a loopback interface (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeBindHost(host).toLowerCase();
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  if (isIP(normalized) === 0) return false;
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true;
  }
  return IPV4_LOOPBACK.test(normalized) || IPV6_MAPPED_LOOPBACK.test(normalized);
}

/** Default DNS-rebinding `Host` allow-list for a loopback bind on `port`. */
export function loopbackAllowedHosts(port: number, bindHost?: string): string[] {
  const baseHosts = ['127.0.0.1', 'localhost', '[::1]'];
  if (bindHost) {
    const normalized = normalizeBindHost(bindHost).toLowerCase();
    if (normalized && isLoopbackHost(normalized)) {
      const formatted = normalized.includes(':') ? `[${normalized}]` : normalized;
      if (!baseHosts.includes(formatted)) {
        baseHosts.push(formatted);
      }
    }
  }
  const hosts = baseHosts.map(h => `${h}:${port}`);
  if (port === 80) {
    hosts.push(...baseHosts);
  }
  return hosts;
}

function readEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function parseBooleanFlag(raw: string | undefined, name: string): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid value "${raw}" for ${name}. Expected "true" or "false".`);
}

export function validateAllowedHosts(rawEntries: readonly string[]): string[] {
  const entries = rawEntries.map(entry => entry.trim().toLowerCase()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error('Allowed hosts list cannot be empty. Omit the flag or pass --allow-any-host.');
  }
  for (const entry of entries) {
    if (INVALID_HOST_CHARS.test(entry)) {
      throw new Error(
        `Invalid allowed host "${entry}". Expected host or host:port without scheme, wildcard, or path.`
      );
    }
  }
  return [...new Set(entries)];
}

function parseHostList(raw: string): string[] {
  return validateAllowedHosts(raw.split(','));
}

export function validateAllowedOrigins(rawEntries: readonly string[]): string[] {
  const entries = rawEntries.map(entry => entry.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error('Allowed origins list cannot be empty.');
  }
  const normalized: string[] = [];
  for (const entry of entries) {
    if (entry === '*' || entry.toLowerCase() === 'null') {
      throw new Error(
        `Invalid allowed origin "${entry}". Wildcard and null origins are not permitted.`
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`Invalid allowed origin "${entry}". Expected an http:// or https:// origin.`);
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      entry.endsWith('/') ||
      entry.includes('?') ||
      entry.includes('#') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      throw new Error(
        `Invalid allowed origin "${entry}". Expected an exact origin like "http://localhost:6274" with no path or trailing slash.`
      );
    }
    normalized.push(parsed.origin);
  }
  return [...new Set(normalized)];
}

function parseOriginList(raw: string): string[] {
  return validateAllowedOrigins(raw.split(','));
}

/**
 * Parse transport options from command-line flags, falling back to environment variables.
 *
 * Flags:
 *   --transport <stdio|http>
 *   --host <host>
 *   --port <port>
 *   --allowed-hosts <host:port,...>
 *   --allow-any-host
 *   --allowed-origins <origin,...>
 *   --auth-token <token>
 *   --max-concurrency <1-32>
 *
 * Env:
 *   OLX_MCP_TRANSPORT, OLX_MCP_HOST, OLX_MCP_PORT, OLX_MCP_ALLOWED_HOSTS,
 *   OLX_MCP_ALLOW_ANY_HOST, OLX_MCP_ALLOWED_ORIGINS, OLX_MCP_AUTH_TOKEN,
 *   OLX_MCP_MAX_CONCURRENCY.
 */
export function parseCliOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {}
): CliOptions {
  const flags = readFlags(argv);

  const transport = flags.get('transport') ?? readEnv(env, 'OLX_MCP_TRANSPORT') ?? 'stdio';
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error(`Invalid transport "${transport}". Expected "stdio" or "http".`);
  }

  const host = normalizeBindHost(
    flags.get('host') ?? readEnv(env, 'OLX_MCP_HOST') ?? DEFAULT_HTTP_HOST
  );
  if (!host) {
    throw new Error('Invalid host "". Expected a non-empty bind address.');
  }

  const rawPort = (
    flags.get('port') ??
    readEnv(env, 'OLX_MCP_PORT') ??
    String(DEFAULT_HTTP_PORT)
  ).trim();
  const port = STRICT_UNSIGNED_INT.test(rawPort) ? Number(rawPort) : Number.NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected an integer between 0 and 65535.`);
  }

  const rawMaxConcurrency = (
    flags.get('max-concurrency') ??
    readEnv(env, 'OLX_MCP_MAX_CONCURRENCY') ??
    String(DEFAULT_MAX_CONCURRENCY)
  ).trim();
  const maxConcurrency = STRICT_UNSIGNED_INT.test(rawMaxConcurrency)
    ? Number(rawMaxConcurrency)
    : Number.NaN;
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > MAX_ALLOWED_CONCURRENCY
  ) {
    throw new Error(
      `Invalid max-concurrency "${rawMaxConcurrency}". Expected an integer between 1 and ${MAX_ALLOWED_CONCURRENCY}.`
    );
  }

  const allowAnyHost = parseBooleanFlag(
    flags.get('allow-any-host') ?? readEnv(env, 'OLX_MCP_ALLOW_ANY_HOST'),
    '--allow-any-host'
  );

  const rawAllowedHosts = flags.get('allowed-hosts') ?? readEnv(env, 'OLX_MCP_ALLOWED_HOSTS');
  let allowedHosts: readonly string[] | undefined;
  if (rawAllowedHosts !== undefined) {
    allowedHosts = parseHostList(rawAllowedHosts);
  } else if (allowAnyHost) {
    allowedHosts = undefined;
  } else if (isLoopbackHost(host)) {
    // When binding ephemeral port 0, defer allow-list construction until after listen().
    allowedHosts = port > 0 ? loopbackAllowedHosts(port, host) : undefined;
  } else if (transport === 'http') {
    throw new Error(
      `Non-loopback bind host "${host}" requires --allowed-hosts (e.g. --allowed-hosts olx-mcp:${port || DEFAULT_HTTP_PORT}) or --allow-any-host.`
    );
  }

  const rawAllowedOrigins = flags.get('allowed-origins') ?? readEnv(env, 'OLX_MCP_ALLOWED_ORIGINS');
  const allowedOrigins = rawAllowedOrigins !== undefined ? parseOriginList(rawAllowedOrigins) : [];

  const rawAuthToken = flags.get('auth-token') ?? readEnv(env, 'OLX_MCP_AUTH_TOKEN');
  const authToken = rawAuthToken?.trim() || undefined;

  return {
    transport,
    host,
    port,
    allowedHosts,
    allowAnyHost,
    allowedOrigins,
    authToken,
    maxConcurrency,
  };
}

const VALUE_FLAGS = new Set([
  'transport',
  'host',
  'port',
  'allowed-hosts',
  'allowed-origins',
  'auth-token',
  'max-concurrency',
]);
const BOOLEAN_FLAGS = new Set(['allow-any-host']);

function readFlags(argv: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith('-')) {
      throw new Error(`Unexpected positional argument "${arg}".`);
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unknown flag "${arg}".`);
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_FLAGS.has(name)) {
      const value = eq === -1 ? 'true' : arg.slice(eq + 1);
      if (value === '') {
        throw new Error(`Missing value for --${name}`);
      }
      flags.set(name, value);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown flag "--${name}".`);
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value.trim() === '' || (eq === -1 && value.startsWith('--'))) {
      throw new Error(`Missing value for --${name}`);
    }
    flags.set(name, value);
  }
  return flags;
}
