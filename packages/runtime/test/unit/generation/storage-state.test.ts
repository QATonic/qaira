import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkStorageState } from '../../../src/generation/storage-state.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-state-'));
  mkdirSync(path.join(cwd, 'playwright', '.auth'), { recursive: true });
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const write = (rel: string, contents: string): void => {
  writeFileSync(path.join(cwd, rel), contents, 'utf-8');
};

describe('checkStorageState', () => {
  it('accepts a Playwright storage state inside the project and returns its absolute path', () => {
    write(
      'playwright/.auth/user.json',
      JSON.stringify({ cookies: [{ name: 'sid', value: 'secret' }], origins: [] }),
    );
    expect(checkStorageState({ cwd, storageState: 'playwright/.auth/user.json' })).toEqual({
      ok: true,
      path: path.join(cwd, 'playwright', '.auth', 'user.json'),
    });
  });

  it('accepts a state with only origins (local storage)', () => {
    write('state.json', JSON.stringify({ origins: [{ origin: 'http://x', localStorage: [] }] }));
    expect(checkStorageState({ cwd, storageState: 'state.json' }).ok).toBe(true);
  });

  it.each([
    ['../outside.json', 'inside the project'],
    ['/etc/state.json', 'inside the project'],
    ['playwright/.auth/user.txt', 'inside the project'],
    ['playwright/.auth/missing.json', 'was not found'],
  ])('rejects %s', (rel, detail) => {
    const result = checkStorageState({ cwd, storageState: rel });
    expect(result).toMatchObject({ ok: false, code: 'qaira.config.ground_storage_state_invalid' });
    expect(!result.ok && result.message).toContain(detail);
  });

  it('rejects a file that is not JSON, or JSON that is not a storage state', () => {
    write('bad.json', '{ nope');
    write('other.json', JSON.stringify({ token: 'abc' }));
    write('wrong.json', JSON.stringify({ cookies: {} }));
    expect(checkStorageState({ cwd, storageState: 'bad.json' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('not valid JSON'),
    });
    for (const rel of ['other.json', 'wrong.json']) {
      expect(checkStorageState({ cwd, storageState: rel })).toMatchObject({
        ok: false,
        message: expect.stringContaining('not a Playwright storage state'),
      });
    }
  });

  it('never puts the file contents in its message', () => {
    write('leak.json', JSON.stringify({ cookies: 'sid=super-secret' }));
    const result = checkStorageState({ cwd, storageState: 'leak.json' });
    expect(!result.ok && result.message).not.toContain('super-secret');
  });
});
