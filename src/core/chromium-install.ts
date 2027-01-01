import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
/** Enough of the installer's output to hold its final error. */
const MAX_OUTPUT_LENGTH = 20_000;

export interface InstallOptions {
  readonly headless: boolean;
  /** Stops the download. */
  readonly signal?: AbortSignal;
  /** Playwright's command-line script; by default that of the installed `playwright`. */
  readonly cliPath?: string;
  readonly timeoutMs?: number;
}

/** True when Playwright reports that its Chromium build is not on this machine. */
export const isMissingChromium = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("Executable doesn't exist at");

/**
 * Downloads the Chromium build that the installed Playwright expects. npm normally does this
 * through the postinstall script, but npm 12 does not run install scripts by default.
 */
export async function installChromium({
  headless,
  signal,
  cliPath,
  timeoutMs = INSTALL_TIMEOUT_MS,
}: InstallOptions): Promise<void> {
  const packagePath = createRequire(import.meta.url).resolve('playwright/package.json');
  const args = ['install', 'chromium', headless ? '--only-shell' : '--no-shell'];

  const failure = isDownloadDisabled()
    ? 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set'
    : await runInstaller(
        [cliPath ?? join(dirname(packagePath), 'cli.js'), ...args],
        timeoutMs,
        signal
      );
  if (failure === undefined) {
    console.error('Chromium downloaded.');
    return;
  }

  const { version } = JSON.parse(readFileSync(packagePath, 'utf8')) as { version: string };
  throw new Error(
    `Chromium is not installed and could not be downloaded (${failure}). ` +
      `To install it yourself, run: npx playwright@${version} ${args.join(' ')}`
  );
}

/** Playwright itself heeds this setting only when npm runs its install script. */
function isDownloadDisabled(): boolean {
  const value = process.env['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD'];
  return Boolean(value) && value !== '0' && value !== 'false';
}

/** Resolves with why the installer failed, or undefined when it succeeded. */
function runInstaller(
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve('cancelled');
      return;
    }

    // The installer downloads in a process of its own, so both are put in a group that can be
    // stopped together. Its output is read, not inherited: stdout carries the MCP protocol.
    const grouped = process.platform !== 'win32';
    const { OLX_MCP_AUTH_TOKEN: _authToken, ...env } = process.env;
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: grouped,
      windowsHide: true,
      env,
    });
    let stopReason: string | undefined;
    const stop = (reason: string) => {
      stopReason ??= reason;
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };

    console.error('Chromium is not installed yet. Downloading it now (about 90 to 115 MB)...');
    let output = '';
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-MAX_OUTPUT_LENGTH);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const onAbort = () => stop('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const onExit = () => stop('the server exited');
    process.once('exit', onExit);
    const timer = setTimeout(
      () => stop(`no result within ${Math.round(timeoutMs / 1000)} seconds`),
      timeoutMs
    );
    const finish = (failure: string | undefined) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', onExit);
      resolve(failure);
    };

    child.on('error', error => finish(error.message));
    child.on('close', code => {
      finish(stopReason ?? (code === 0 ? undefined : lastError(output, code)));
    });
  });
}

/** Messages that only say that a download failed, after the one that says why. */
const FAILURE_SUMMARY = /^Error: (?:Download failure|Failed to download)/;

function lastError(output: string, code: number | null): string {
  const errors = output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('Error: '));
  const cause = errors.filter(line => !FAILURE_SUMMARY.test(line)).at(-1) ?? errors.at(-1);
  // Callers see this, and the address of a private mirror or proxy may hold a password.
  const safeCause = cause?.replace(/\/\/[^/\s]*@/g, '//');
  return safeCause?.slice(0, 300) ?? `the installer exited with code ${code}`;
}
