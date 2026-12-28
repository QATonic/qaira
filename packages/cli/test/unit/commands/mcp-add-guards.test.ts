/**
 * Live test: `mcp add` replaced an existing registration silently (losing its
 * args and env), dropped a malformed `--env`, accepted any name, and stored
 * `SECRET_TOKEN=supersecret123` in plaintext, echoing it in `mcp list --json`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qaira/runtime';
import { runMcp } from '../../../src/commands/mcp.js';
import { ExitCode } from '../../../src/exit-codes.js';

let storage: Storage;
beforeEach(() => {
  storage = Storage.open(':memory:');
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  storage.close();
});

const add = (over: Record<string, unknown> = {}) =>
  runMcp({ verb: 'add', name: 'fix', commandOrUrl: 'node', storage, quiet: true, ...over });

describe('mcp add guards', () => {
  it('refuses to replace an existing server unless --replace is given', async () => {
    expect((await add({ args: ['server.mjs'], env: { FOO: 'bar' } })).exitCode).toBe(0);
    const again = await add();
    expect(again.exitCode).toBe(ExitCode.USER_ERROR);
    expect(again.error?.code).toBe('qaira.mcp.already_registered');
    const kept = await runMcp({ verb: 'list', storage, quiet: true });
    expect(kept.servers?.[0]).toMatchObject({ args: ['server.mjs'], env: { FOO: 'bar' } });
    expect((await add({ replace: true })).exitCode).toBe(0);
  });

  it('refuses a name that is not a plain identifier', async () => {
    const r = await add({ name: 'bad name!' });
    expect(r.error?.code).toBe('qaira.mcp.invalid_name');
  });

  it('refuses a literal value for a secret-looking key, accepting a reference', async () => {
    const r = await add({ env: { SECRET_TOKEN: 'supersecret123' } });
    expect(r.error?.code).toBe('qaira.mcp.plaintext_secret');
    expect((await add({ env: { SECRET_TOKEN: '$SECRET_TOKEN' } })).exitCode).toBe(0);
  });

  it('mcp list never shows a stored literal secret', async () => {
    // A row stored by an older version, before the stricter check.
    storage.db
      .prepare(
        `INSERT INTO mcp_servers (name, type, command, url, args_json, env_json, enabled, installed_at)
         VALUES ('old', 'stdio', 'node', NULL, '[]', ?, 1, '2026-01-01T00:00:00Z')`,
      )
      .run(JSON.stringify({ SECRET_TOKEN: 'supersecret123', REGION: 'eu' }));
    const listed = await runMcp({ verb: 'list', storage, quiet: true });
    expect(JSON.stringify(listed.servers)).not.toContain('supersecret123');
    expect(listed.servers?.[0]?.env).toMatchObject({ REGION: 'eu' });
  });
});
