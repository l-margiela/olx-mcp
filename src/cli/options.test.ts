import { describe, it, expect } from 'vitest';
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_CONCURRENCY,
  isLoopbackHost,
  loopbackAllowedHosts,
  parseCliOptions,
} from './options.js';

describe('isLoopbackHost and loopbackAllowedHosts', () => {
  it.each([
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    'localhost',
    'LOCALHOST',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
  ])('recognizes loopback host %s', host => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    '',
    '0.0.0.0',
    '::',
    '192.168.1.10',
    '127.0.0.256',
    '127.099.0.1',
    '[localhost]',
    'olx-mcp',
  ])('recognizes non-loopback host %s', host => {
    expect(isLoopbackHost(host)).toBe(false);
  });

  it('includes bare loopback hosts when bound to port 80 and includes custom loopback aliases', () => {
    expect(loopbackAllowedHosts(80)).toEqual([
      '127.0.0.1:80',
      'localhost:80',
      '[::1]:80',
      '127.0.0.1',
      'localhost',
      '[::1]',
    ]);
    expect(loopbackAllowedHosts(3000, '127.0.0.2')).toContain('127.0.0.2:3000');
  });
});

describe('parseCliOptions', () => {
  it('defaults to stdio on loopback with safe limits', () => {
    const options = parseCliOptions([], {});

    expect(options).toEqual({
      transport: 'stdio',
      host: DEFAULT_HTTP_HOST,
      port: DEFAULT_HTTP_PORT,
      allowedHosts: ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000'],
      allowAnyHost: false,
      allowedOrigins: [],
      authToken: undefined,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    });
  });

  it('reads flags in both "--flag value" and "--flag=value" form', () => {
    const options = parseCliOptions(
      [
        '--transport',
        'http',
        '--port=8080',
        '--host',
        'localhost',
        '--allowed-origins=http://localhost:6274',
        '--auth-token',
        'secret-123',
        '--max-concurrency=8',
      ],
      {}
    );

    expect(options).toEqual({
      transport: 'http',
      host: 'localhost',
      port: 8080,
      allowedHosts: ['127.0.0.1:8080', 'localhost:8080', '[::1]:8080'],
      allowAnyHost: false,
      allowedOrigins: ['http://localhost:6274'],
      authToken: 'secret-123',
      maxConcurrency: 8,
    });
  });

  it('defers default loopback allowedHosts when --port 0 is used', () => {
    const options = parseCliOptions(['--transport', 'http', '--port', '0'], {});

    expect(options.port).toBe(0);
    expect(options.allowedHosts).toBeUndefined();
    expect(options.allowAnyHost).toBe(false);
  });

  it('falls back to environment variables and normalizes case', () => {
    const options = parseCliOptions([], {
      OLX_MCP_TRANSPORT: 'http',
      OLX_MCP_HOST: '0.0.0.0',
      OLX_MCP_PORT: '4000',
      OLX_MCP_ALLOWED_HOSTS: 'OLX-MCP:4000, localhost:4000',
      OLX_MCP_ALLOWED_ORIGINS: 'https://app.example.com',
      OLX_MCP_AUTH_TOKEN: 'env-token',
      OLX_MCP_MAX_CONCURRENCY: '6',
    });

    expect(options).toEqual({
      transport: 'http',
      host: '0.0.0.0',
      port: 4000,
      allowedHosts: ['olx-mcp:4000', 'localhost:4000'],
      allowAnyHost: false,
      allowedOrigins: ['https://app.example.com'],
      authToken: 'env-token',
      maxConcurrency: 6,
    });
  });

  it('treats blank environment variables as unset instead of failing open', () => {
    const options = parseCliOptions(['--transport', 'http'], {
      OLX_MCP_HOST: '',
      OLX_MCP_PORT: '   ',
      OLX_MCP_ALLOWED_HOSTS: '   ',
      OLX_MCP_ALLOWED_ORIGINS: '',
      OLX_MCP_AUTH_TOKEN: '  ',
      OLX_MCP_MAX_CONCURRENCY: '',
    });

    expect(options).toEqual({
      transport: 'http',
      host: DEFAULT_HTTP_HOST,
      port: DEFAULT_HTTP_PORT,
      allowedHosts: ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000'],
      allowAnyHost: false,
      allowedOrigins: [],
      authToken: undefined,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    });
  });

  it('prefers flags over environment variables', () => {
    const options = parseCliOptions(['--transport', 'stdio'], { OLX_MCP_TRANSPORT: 'http' });

    expect(options.transport).toBe('stdio');
  });

  it('requires --allowed-hosts or --allow-any-host on non-loopback HTTP binds', () => {
    expect(() => parseCliOptions(['--transport', 'http', '--host', '0.0.0.0'], {})).toThrow(
      /requires --allowed-hosts/
    );

    const optOut = parseCliOptions(
      ['--transport', 'http', '--host', '0.0.0.0', '--allow-any-host'],
      {}
    );
    expect(optOut.allowAnyHost).toBe(true);
    expect(optOut.allowedHosts).toBeUndefined();
  });

  it('normalizes bracketed IPv6 hosts, custom loopback aliases, uppercase origins and dashed tokens', () => {
    const ipv6 = parseCliOptions(['--transport', 'http', '--host', '[::1]', '--port', '3000'], {});
    expect(ipv6.host).toBe('::1');
    expect(ipv6.allowedHosts).toContain('[::1]:3000');

    const alias = parseCliOptions(
      [
        '--transport',
        'http',
        '--host',
        '127.0.0.2',
        '--port',
        '3000',
        '--allowed-origins=HTTP://LOCALHOST:6274',
        '--auth-token=--leading-dash-secret',
      ],
      {}
    );
    expect(alias.allowedHosts).toContain('127.0.0.2:3000');
    expect(alias.allowedOrigins).toEqual(['http://localhost:6274']);
    expect(alias.authToken).toBe('--leading-dash-secret');

    const padded = parseCliOptions(['--auth-token', '  trimmed-secret  '], {});
    expect(padded.authToken).toBe('trimmed-secret');
  });

  it.each([
    [['--transport', 'sse'], /Invalid transport/],
    [['--port', 'abc'], /Invalid port/],
    [['--port', '0x10'], /Invalid port/],
    [['--port', '1e2'], /Invalid port/],
    [['--port', '3000.0'], /Invalid port/],
    [['--port', '70000'], /Invalid port/],
    [['--port'], /Missing value for --port/],
    [['--host', '--port', '1'], /Missing value for --host/],
    [['--allowed-hosts', ' , '], /cannot be empty/],
    [['--allowed-hosts', '*'], /Invalid allowed host/],
    [['--allowed-hosts', 'http://localhost:3000'], /Invalid allowed host/],
    [['--allowed-origins', '*'], /Wildcard and null origins/],
    [['--allowed-origins', 'null'], /Wildcard and null origins/],
    [['--allowed-origins', 'http://localhost:6274/path'], /Invalid allowed origin/],
    [['--allowed-origins', 'http://localhost:6274/'], /Invalid allowed origin/],
    [['--allowed-origins', 'http://localhost:6274?'], /Invalid allowed origin/],
    [['--max-concurrency', '0'], /Invalid max-concurrency/],
    [['--max-concurrency', '100'], /Invalid max-concurrency/],
    [['--allowed-host', 'example:3000'], /Unknown flag "--allowed-host"/],
    [['--verbose'], /Unknown flag "--verbose"/],
    [['positional'], /Unexpected positional argument/],
    [[''], /Unexpected positional argument/],
    [['--allow-any-host=maybe'], /Invalid value "maybe"/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseCliOptions(argv, {})).toThrow(message);
  });
});
