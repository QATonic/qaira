import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpClient, Storage } from '@qaira/runtime';
import type { McpServerConnection, McpToolResult } from '@qaira/runtime';
import type { McpServerConfig } from '@qaira/shared';
import { runInit } from '../../../src/commands/init.js';
import { runMcp } from '../../../src/commands/mcp.js';
import { ExitCode } from '../../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-mcp-cmd-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

// ── Argument validation ─────────────────────────────────────────────

describe('runMcp — argument validation', () => {
  it('rejects an uninitialised project with not_initialized', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-mcp-uninit-'));
    try {
      const result = await runMcp({ cwd: otherDir, verb: 'list' });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.mcp.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown verbs with unknown_verb', async () => {
    const result = await runMcp({
      cwd: tmpDir,
      verb: 'frobnicate' as any,
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.mcp.unknown_verb');
  });
});

// ── list ────────────────────────────────────────────────────────────

describe('runMcp list', () => {
  it('returns an empty array on a fresh project', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.servers).toEqual([]);
    } finally {
      restore();
    }
  });

  it('renders a table when servers exist', async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      // Seed via add
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        storage,
      });
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'jira',
        commandOrUrl: 'jira-mcp-server',
        storage,
      });
      const r = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(r.servers?.length).toBe(2);
      const out = chunks.join('');
      expect(out).toContain('NAME');
      expect(out).toContain('github');
      expect(out).toContain('jira');
      expect(r.servers?.find((s) => s.name === 'github')?.type).toBe('stdio');
      expect(r.servers?.find((s) => s.name === 'jira')?.type).toBe('stdio');
    } finally {
      spy.mockRestore();
    }
  });

  it('emits parseable JSON when --json is set', async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        storage,
      });
      await runMcp({ cwd: tmpDir, verb: 'list', storage, json: true });
      // Last chunk that's non-empty is the JSON payload
      const jsonOut = chunks.filter((c) => c.trim().startsWith('[')).pop();
      expect(jsonOut).toBeDefined();
      const parsed = JSON.parse(jsonOut!) as McpServerConfig[];
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0]?.name).toBe('github');
    } finally {
      spy.mockRestore();
    }
  });
});

// ── add ─────────────────────────────────────────────────────────────

describe('runMcp add', () => {
  it('persists a stdio server with command + args + env', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        args: ['--quiet'],
        // A secret-named key takes a reference, never a literal (live test).
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '$GITHUB_PERSONAL_ACCESS_TOKEN' },
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.server?.name).toBe('github');
      expect(result.server?.type).toBe('stdio');
      expect(result.server?.command).toBe('github-mcp-server');
      expect(result.server?.args).toEqual(['--quiet']);
      expect(result.server?.env['GITHUB_PERSONAL_ACCESS_TOKEN']).toBe(
        '$GITHUB_PERSONAL_ACCESS_TOKEN',
      );
      expect(result.server?.enabled).toBe(true);
      // No --allow-tool: the agent may call nothing on it.
      expect(result.server?.allowedTools).toEqual([]);
    } finally {
      restore();
    }
  });

  it('stores --allow-tool names and replaces them on --replace', async () => {
    const restore = quietStdout();
    try {
      const add = (allowTools: string[], replace = false) =>
        runMcp({
          cwd: tmpDir,
          verb: 'add',
          name: 'github',
          commandOrUrl: 'github-mcp-server',
          allowTools,
          ...(replace ? { replace: true } : {}),
          storage,
        });
      expect(
        (await add(['create_issue', 'create_issue', 'list_issues'])).server?.allowedTools,
      ).toEqual(['create_issue', 'list_issues']);
      expect((await add(['get_issue'], true)).server?.allowedTools).toEqual(['get_issue']);
      const listed = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(listed.servers?.[0]?.allowedTools).toEqual(['get_issue']);
      const bad = await add(['bad tool!'], true);
      expect(bad.exitCode).toBe(ExitCode.USER_ERROR);
      expect(bad.error?.code).toBe('qaira.mcp.invalid_tool');
    } finally {
      restore();
    }
  });

  it('refuses to persist a plaintext secret literal (hard rule #3)', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        env: { GITHUB_TOKEN: 'ghp_0123456789abcdef0123456789abcdef0123' },
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.mcp.plaintext_secret');
      // Nothing should have been persisted.
      const list = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(list.servers ?? []).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('accepts an env-var REFERENCE ($VAR) and stores the reference, not a secret', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        env: { GITHUB_TOKEN: '$GITHUB_TOKEN' },
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // The persisted value is the reference, never a resolved secret.
      expect(result.server?.env['GITHUB_TOKEN']).toBe('$GITHUB_TOKEN');
    } finally {
      restore();
    }
  });

  it('rejects an https URL because HTTP transport is not implemented', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'remote',
        commandOrUrl: 'https://mcp.example.com',
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.mcp.transport_not_supported');
    } finally {
      restore();
    }
  });

  it('rejects an explicit --type=sse override', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'sse-server',
        commandOrUrl: 'https://stream.example.com/events',
        type: 'sse',
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.mcp.transport_not_supported');
    } finally {
      restore();
    }
  });

  it('errors when name is missing', async () => {
    const result = await runMcp({
      cwd: tmpDir,
      verb: 'add',
      commandOrUrl: 'github-mcp-server',
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.mcp.no_name');
  });

  it('errors when commandOrUrl is missing', async () => {
    const result = await runMcp({
      cwd: tmpDir,
      verb: 'add',
      name: 'github',
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.mcp.no_command_or_url');
  });

  it('re-adding the same name overwrites only with --replace', async () => {
    const restore = quietStdout();
    try {
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server',
        storage,
      });
      const r2 = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'github',
        commandOrUrl: 'github-mcp-server-v2',
        replace: true,
        storage,
      });
      expect(r2.server?.command).toBe('github-mcp-server-v2');
      const list = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(list.servers?.length).toBe(1);
    } finally {
      restore();
    }
  });

  it('honours --enabled=false on add', async () => {
    const restore = quietStdout();
    try {
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'staging',
        commandOrUrl: 'staging-mcp',
        enabled: false,
        storage,
      });
      expect(result.server?.enabled).toBe(false);
    } finally {
      restore();
    }
  });
});

// ── remove ──────────────────────────────────────────────────────────

describe('runMcp remove', () => {
  it('deletes a registered server', async () => {
    const restore = quietStdout();
    try {
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'gone',
        commandOrUrl: 'echo',
        storage,
      });
      const r = await runMcp({ cwd: tmpDir, verb: 'remove', name: 'gone', storage });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(r.removedServer).toMatchObject({ name: 'gone' });
      const list = await runMcp({ cwd: tmpDir, verb: 'list', storage });
      expect(list.servers).toEqual([]);
    } finally {
      restore();
    }
  });

  it('errors when the server is not registered', async () => {
    const result = await runMcp({
      cwd: tmpDir,
      verb: 'remove',
      name: 'missing',
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.mcp.not_found');
  });
});

// ── enable / disable ────────────────────────────────────────────────

describe('runMcp enable / disable', () => {
  beforeEach(async () => {
    const restore = quietStdout();
    try {
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'toggle',
        commandOrUrl: 'echo',
        storage,
      });
    } finally {
      restore();
    }
  });

  it('disable then enable round-trips the boolean', async () => {
    const restore = quietStdout();
    try {
      const off = await runMcp({ cwd: tmpDir, verb: 'disable', name: 'toggle', storage });
      expect(off.server?.enabled).toBe(false);
      const on = await runMcp({ cwd: tmpDir, verb: 'enable', name: 'toggle', storage });
      expect(on.server?.enabled).toBe(true);
    } finally {
      restore();
    }
  });

  it('errors on a missing server (both verbs)', async () => {
    const r1 = await runMcp({ cwd: tmpDir, verb: 'enable', name: 'nope', storage });
    expect(r1.error?.code).toBe('qaira.mcp.not_found');
    const r2 = await runMcp({ cwd: tmpDir, verb: 'disable', name: 'nope', storage });
    expect(r2.error?.code).toBe('qaira.mcp.not_found');
  });
});

// ── test ───────────────────────────────────────────────────────────

describe('runMcp test', () => {
  it('connects via the injected McpClient and returns the tools list', async () => {
    const restore = quietStdout();
    try {
      // Seed the server row.
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'fakegh',
        commandOrUrl: 'fake-mcp-server',
        storage,
      });
      // Build a stub-backed McpClient.
      const stubConn: McpServerConnection = {
        name: 'fakegh',
        async listTools() {
          return [
            { name: 'create_issue', description: 'Open a GitHub issue' },
            { name: 'list_issues' },
          ];
        },
        async callTool(): Promise<McpToolResult> {
          return { content: [] };
        },
        async listResources() {
          return [];
        },
        async close() {
          /* noop */
        },
      };
      const stubClient = new McpClient({
        servers: [
          {
            name: 'fakegh',
            type: 'stdio',
            command: 'fake-mcp-server',
            args: [],
            env: {},
            enabled: true,
            installedAt: '2026-05-08T00:00:00Z',
          },
        ],
        connectionFactory: async () => stubConn,
      });
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'test',
        name: 'fakegh',
        storage,
        mcpClient: stubClient,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.tools).toEqual([
        { name: 'create_issue', description: 'Open a GitHub issue' },
        { name: 'list_issues' },
      ]);
    } finally {
      restore();
    }
  });

  it('reports TOOL_ERROR + the McpError code when the connection fails', async () => {
    const restore = quietStdout();
    try {
      await runMcp({
        cwd: tmpDir,
        verb: 'add',
        name: 'broken',
        commandOrUrl: 'will-fail-to-spawn',
        storage,
      });
      const stubClient = new McpClient({
        servers: [
          {
            name: 'broken',
            type: 'stdio',
            command: 'will-fail-to-spawn',
            args: [],
            env: {},
            enabled: true,
            installedAt: '2026-05-08T00:00:00Z',
          },
        ],
        connectionFactory: async () => {
          throw new Error('spawn ENOENT');
        },
      });
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'test',
        name: 'broken',
        storage,
        mcpClient: stubClient,
      });
      expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
      expect(result.error?.code).toBe('qaira.mcp.connection_failed');
    } finally {
      restore();
    }
  });

  it('errors when the named server is not registered', async () => {
    const result = await runMcp({
      cwd: tmpDir,
      verb: 'test',
      name: 'missing',
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.mcp.not_found');
  });
});

// Live test: `mcp test` printed its error twice (once here, once as the
// command's error).
describe('runMcp test — error printed once', () => {
  it('writes no error line of its own', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      await runMcp({ cwd: tmpDir, verb: 'add', name: 'broken', commandOrUrl: 'x', storage });
      const stubClient = new McpClient({
        servers: [
          {
            name: 'broken',
            type: 'stdio',
            command: 'x',
            args: [],
            env: {},
            enabled: true,
            installedAt: '2026-05-08T00:00:00Z',
          },
        ],
        connectionFactory: async () => {
          throw new Error('spawn ENOENT');
        },
      });
      const result = await runMcp({
        cwd: tmpDir,
        verb: 'test',
        name: 'broken',
        storage,
        mcpClient: stubClient,
      });
      expect(result.error?.message).toBeTruthy();
      expect(lines.join('')).not.toContain(result.error!.message);
    } finally {
      spy.mockRestore();
    }
  });
});
