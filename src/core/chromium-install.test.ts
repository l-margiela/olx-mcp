import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromium, isMissingChromium } from './chromium-install.js';

describe('installChromium', () => {
  let dir: string;
  let cliPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'olx-install '));
    cliPath = join(dir, 'cli.cjs');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Stands in for Playwright's command line. */
  const installer = (source: string) => writeFileSync(cliPath, source);

  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.each([
    [true, '--only-shell'],
    [false, '--no-shell'],
  ])('asks for the build that headless: %s needs', async (headless, flag) => {
    const seen = join(dir, 'args.json');
    installer(
      `console.log('progress');require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)))`
    );
    const write = vi.spyOn(process.stdout, 'write');
    await installChromium({ headless, cliPath });
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual(['install', 'chromium', flag]);
    // stdout belongs to the MCP protocol.
    expect(write).not.toHaveBeenCalled();
  });

  it('reports why the download failed and how to install by hand', async () => {
    installer(
      `console.error('Error: getaddrinfo ENOTFOUND cdn.example\\n    at x\\nFailed to install browsers\\n' +
        'Error: Failed to download Chromium, caused by\\nError: Download failure, code=1');process.exit(1)`
    );
    await expect(installChromium({ headless: true, cliPath })).rejects.toThrow(
      /could not be downloaded \(Error: getaddrinfo ENOTFOUND cdn\.example\).*npx playwright@\d+\.\d+\.\d+ install chromium --only-shell$/
    );
  });

  it('keeps passwords in mirror and proxy addresses to itself', async () => {
    installer(
      `console.error('Error: server returned 403, URL: http://me:p@ss@mirror.example/a.zip via http://u:p@proxy');process.exit(1)`
    );
    await expect(installChromium({ headless: true, cliPath })).rejects.toThrow(
      'URL: http://mirror.example/a.zip via http://proxy)'
    );
  });

  it('does not pass the HTTP auth token on', async () => {
    vi.stubEnv('OLX_MCP_AUTH_TOKEN', 'secret');
    installer(`process.exit(process.env.OLX_MCP_AUTH_TOKEN === undefined ? 0 : 1)`);
    await installChromium({ headless: true, cliPath });
  });

  it('downloads nothing when that is switched off', async () => {
    vi.stubEnv('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', '1');
    const ran = join(dir, 'ran');
    installer(`require('fs').writeFileSync(${JSON.stringify(ran)}, '')`);
    await expect(installChromium({ headless: true, cliPath })).rejects.toThrow(
      /PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set.*npx playwright@/
    );
    expect(existsSync(ran)).toBe(false);
  });

  // The installer starts a second process for the download itself.
  const downloading = () => {
    const pids = join(dir, 'pids.json');
    installer(`
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      require('fs').writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    `);
    return async () => {
      await vi.waitFor(() => expect(existsSync(pids)).toBe(true), 5000);
      return JSON.parse(readFileSync(pids, 'utf8')) as number[];
    };
  };

  it('stops the whole download when cancelled', async () => {
    const pids = downloading();
    const controller = new AbortController();
    const install = installChromium({ headless: true, cliPath, signal: controller.signal });
    const rejected = expect(install).rejects.toThrow('could not be downloaded (cancelled)');
    const running = await pids();
    controller.abort();
    await rejected;
    await vi.waitFor(() => expect(running.filter(isRunning)).toEqual([]), 5000);
  });

  it('gives up on a download that never finishes', async () => {
    downloading();
    await expect(installChromium({ headless: true, cliPath, timeoutMs: 1000 })).rejects.toThrow(
      'no result within 1 seconds'
    );
  });

  it('recognises only a missing browser', () => {
    expect(isMissingChromium(new Error("launch: Executable doesn't exist at /x"))).toBe(true);
    expect(isMissingChromium(new Error('Target crashed'))).toBe(false);
  });
});
