import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { isEntryPoint } from './index.js';

it('recognises the entry point through spaces, non-ASCII characters and symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'olx łódź '));
  try {
    const file = join(dir, 'index.js');
    const link = join(dir, 'olx-mcp');
    writeFileSync(file, '');
    symlinkSync(file, link);
    const url = pathToFileURL(realpathSync(file)).href;

    expect(isEntryPoint(file, url)).toBe(true);
    expect(isEntryPoint(link, url)).toBe(true);
    expect(isEntryPoint(join(dir, 'missing.js'), url)).toBe(false);
    expect(isEntryPoint(undefined, url)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
