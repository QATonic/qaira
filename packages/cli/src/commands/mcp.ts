import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  literalSecretKeys,
  McpClient,
  McpError,
  McpServersRepository,
  redactLiteralSecrets,
  Storage,
} from '@qaira/runtime';
import type { McpServerConfig } from '@qaira/shared';
import { ExitCode } from '../exit-codes.js';
import { getQairaVersion } from '../version.js';

/**
 * Subcommand verbs the CLI program dispatches into. Kept as a plain
 * string union (vs. enum) so Commander's `--type=stdio` style values
 * can flow through verbatim without an extra mapping layer.
 */
export type McpVerb = 'list' | 'add' | 'remove' | 'enable' | 'disable' | 'test';

export interface McpCommandOptions {
  /** Project directory; defaults to cwd. */
  cwd?: string;
  /** Subcommand. Required. */
  verb: McpVerb;
  /** Server name (required for every verb except `list`). */
  name?: string;
  /**
   * For `add`: the stdio command. HTTP/SSE values are rejected until
   * those transports have implementations and contract tests.
   */
  commandOrUrl?: string;
  /** Only stdio is supported. Legacy values receive an actionable error. */
  type?: 'stdio' | 'http' | 'sse';
  /** Repeatable --arg values for stdio command-line args. */
  args?: readonly string[];
  /** Repeatable --env KEY=VALUE for stdio process env. */
  env?: Readonly<Record<string, string>>;
  /** --enabled=true|false (default true on add). */
  enabled?: boolean;
  /** `add --replace`: overwrite an existing registration of the same name. */
  replace?: boolean;
  /** `add --allow-tool`: tools the agent's call_mcp_tool may call on this server. */
  allowTools?: readonly string[];
  json?: boolean;
  quiet?: boolean;
  /** Inject Storage (tests pass an in-memory instance). */
  storage?: Storage;
  /**
   * Inject a McpClient — used by `test` to validate a connection.
   * When omitted, runMcp constructs one from the persisted server row.
   */
  mcpClient?: McpClient;
}

export interface McpCommandResult {
  exitCode: ExitCode;
  /** When verb=list, the persisted servers in stable order. */
  servers?: McpServerConfig[];
  /** When verb=add/enable/disable, the persisted post-state row. */
  server?: McpServerConfig;
  /** When verb=remove, the row that was removed. */
  removedServer?: McpServerConfig;
  /** When verb=test, the tools the server reports. */
  tools?: Array<{ name: string; description?: string }>;
  error?: { code: string; message: string };
}

/**
 * Implementation of `qaira mcp <verb>`. Per CLI Commands §10:
 *
 *   list     Show every registered server (table or --json).
 *   add      Register a stdio server command.
 *   remove   Unregister a server by name.
 *   enable   Toggle enabled=true.
 *   disable  Toggle enabled=false.
 *   test     Open a connection, list tools, close. Reports errors.
 *
 * All verbs except `list` require `--init`'d project (`.qaira/`
 * exists). `list` works on a bare directory and prints "(no servers)"
 * — useful for `qaira doctor`-adjacent checks.
 */
export async function runMcp(opts: McpCommandOptions): Promise<McpCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());

  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  let storage: Storage;
  try {
    storage =
      opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  } catch (err) {
    // An unreadable database is a structured error, in --json too (Qaira-003).
    return {
      exitCode: ExitCode.TOOL_ERROR,
      error: {
        code: 'qaira.mcp.storage_unreadable',
        message:
          `Could not open ${path.join(qairaDir, 'workflows.db')}: ${(err as Error).message}. ` +
          'Run `qaira doctor --category storage` to check it.',
      },
    };
  }
  const repo = new McpServersRepository(storage.db);

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json !== true) process.stdout.write(line + '\n');
  };

  try {
    switch (opts.verb) {
      case 'list':
        return listServers(repo, opts, writeOut);
      case 'add':
        return addServer(repo, opts, writeOut);
      case 'remove':
        return removeServer(repo, opts, writeOut);
      case 'enable':
      case 'disable':
        return setEnabled(repo, opts, writeOut, opts.verb === 'enable');
      case 'test':
        return await testServer(repo, opts, writeOut);
      default:
        // Exhaustiveness guard — TS would catch this but Commander is stringly-typed.
        return {
          exitCode: ExitCode.USER_ERROR,
          error: {
            code: 'qaira.mcp.unknown_verb',
            message: `unknown subcommand "${String(opts.verb)}" — expected list | add | remove | enable | disable | test.`,
          },
        };
    }
  } finally {
    if (ownsStorage) storage.close();
  }
}

/**
 * Race a promise against a timeout. On timeout, rejects with a clear message;
 * the underlying promise keeps running but the caller's `finally` closes the
 * MCP client, which tears down the spawned subprocess.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpError('qaira.mcp.test_timeout', message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── list ─────────────────────────────────────────────────────────

function listServers(
  repo: McpServersRepository,
  opts: McpCommandOptions,
  writeOut: (s: string) => void,
): McpCommandResult {
  // Never show a stored literal secret (rows from before the stricter check).
  const servers = repo.list().map((s) => ({ ...s, env: redactLiteralSecrets(s.env) }));
  if (opts.json === true) {
    process.stdout.write(JSON.stringify(servers, null, 2) + '\n');
  } else if (servers.length === 0) {
    writeOut('NAME         TYPE   STATUS      INSTALLED');
    writeOut('(no servers)');
  } else {
    writeOut('NAME             TYPE     STATUS    INSTALLED   AGENT MAY CALL');
    for (const s of servers) {
      const name = s.name.padEnd(16);
      const type = s.type.padEnd(8);
      const status = (s.enabled ? 'enabled' : 'disabled').padEnd(9);
      const installed = s.installedAt.slice(0, 10).padEnd(11);
      const allowed = s.allowedTools.length > 0 ? s.allowedTools.join(', ') : '(none)';
      writeOut(`${name} ${type} ${status} ${installed} ${allowed}`);
    }
  }
  return { exitCode: ExitCode.SUCCESS, servers };
}

// ── add ──────────────────────────────────────────────────────────

function addServer(
  repo: McpServersRepository,
  opts: McpCommandOptions,
  writeOut: (s: string) => void,
): McpCommandResult {
  if (opts.name === undefined || opts.name.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.no_name',
        message: 'qaira mcp add requires a <name> argument.',
      },
    };
  }
  if (opts.commandOrUrl === undefined || opts.commandOrUrl.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.no_command_or_url',
        message: 'qaira mcp add requires a <command> argument for a stdio server.',
      },
    };
  }

  // Live test: any name was accepted ("bad name!"), and re-adding a name
  // replaced its args and env silently.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(opts.name)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.invalid_name',
        message: `"${opts.name}" is not a valid server name: use letters, digits, ".", "_" or "-".`,
      },
    };
  }
  if (repo.findByName(opts.name) !== null && opts.replace !== true) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.already_registered',
        message: `MCP server "${opts.name}" is already registered. Remove it first, or pass --replace to overwrite it.`,
      },
    };
  }

  const type = opts.type ?? 'stdio';
  if (type !== 'stdio' || /^https?:\/\//i.test(opts.commandOrUrl)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.transport_not_supported',
        message:
          'Only MCP stdio transport is supported in this release. HTTP and SSE registration are disabled until their runtime implementations and contract tests ship.',
      },
    };
  }

  // Refuse to persist a literal secret value (hard rule #3 — no plaintext
  // keys on disk). Users must pass secrets as env-var REFERENCES, e.g.
  // `--env GITHUB_TOKEN=$GITHUB_TOKEN`, which are resolved from the
  // environment at connect time and never written to SQLite.
  const env = { ...(opts.env ?? {}) };
  // A literal value under a secret-looking key counts too (live test:
  // SECRET_TOKEN=supersecret123 was stored in plaintext).
  const secretKeys = literalSecretKeys(env);
  if (secretKeys.length > 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.plaintext_secret',
        message:
          `refusing to store a plaintext secret for env key(s): ${secretKeys.join(', ')}. ` +
          `Pass a reference instead, e.g. --env ${secretKeys[0]}=$${secretKeys[0]} ` +
          `(Qaira resolves $${secretKeys[0]} from your environment at connect time).`,
      },
    };
  }

  const allowedTools = [...new Set((opts.allowTools ?? []).map((tool) => tool.trim()))];
  if (allowedTools.some((tool) => !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(tool))) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.invalid_tool',
        message:
          '--allow-tool takes a tool name as the server reports it (letters, digits, ".", "_", ' +
          '":", "/" or "-"); list them with `qaira mcp test <name>`.',
      },
    };
  }

  const config: McpServerConfig = {
    name: opts.name,
    type,
    args: [...(opts.args ?? [])],
    env,
    enabled: opts.enabled !== false,
    installedAt: new Date().toISOString(),
    command: opts.commandOrUrl,
    allowedTools,
  };

  const persisted = repo.upsert(config);
  writeOut(
    `✓ Registered MCP server "${persisted.name}" (${persisted.type}, ${persisted.enabled ? 'enabled' : 'disabled'}).`,
  );
  writeOut(
    persisted.allowedTools.length > 0
      ? `  Agent may call: ${persisted.allowedTools.join(', ')}`
      : '  Agent may call no tools on it (add --allow-tool <tool> to allow one). Defect filing ' +
          'uses its own fixed tools.',
  );
  if (opts.json === true) {
    process.stdout.write(JSON.stringify(persisted, null, 2) + '\n');
  }
  return { exitCode: ExitCode.SUCCESS, server: persisted };
}

// ── remove ───────────────────────────────────────────────────────

function removeServer(
  repo: McpServersRepository,
  opts: McpCommandOptions,
  writeOut: (s: string) => void,
): McpCommandResult {
  if (opts.name === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: { code: 'qaira.mcp.no_name', message: 'qaira mcp remove requires a <name>.' },
    };
  }
  const existing = repo.findByName(opts.name);
  if (existing === null) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.not_found',
        message: `MCP server "${opts.name}" is not registered.`,
      },
    };
  }
  repo.remove(opts.name);
  writeOut(`✓ Removed MCP server "${opts.name}".`);
  return { exitCode: ExitCode.SUCCESS, removedServer: existing };
}

// ── enable / disable ─────────────────────────────────────────────

function setEnabled(
  repo: McpServersRepository,
  opts: McpCommandOptions,
  writeOut: (s: string) => void,
  enabled: boolean,
): McpCommandResult {
  if (opts.name === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.no_name',
        message: `qaira mcp ${enabled ? 'enable' : 'disable'} requires a <name>.`,
      },
    };
  }
  const updated = repo.setEnabled(opts.name, enabled);
  if (updated === null) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.not_found',
        message: `MCP server "${opts.name}" is not registered.`,
      },
    };
  }
  writeOut(`✓ ${enabled ? 'Enabled' : 'Disabled'} MCP server "${opts.name}".`);
  return { exitCode: ExitCode.SUCCESS, server: updated };
}

// ── test ─────────────────────────────────────────────────────────

async function testServer(
  repo: McpServersRepository,
  opts: McpCommandOptions,
  writeOut: (s: string) => void,
): Promise<McpCommandResult> {
  if (opts.name === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: { code: 'qaira.mcp.no_name', message: 'qaira mcp test requires a <name>.' },
    };
  }
  const config = repo.findByName(opts.name);
  if (config === null) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.mcp.not_found',
        message: `MCP server "${opts.name}" is not registered.`,
      },
    };
  }
  if (!config.enabled) {
    writeOut(`⚠ Server "${opts.name}" is disabled — testing anyway.`);
  }

  const client =
    opts.mcpClient ??
    new McpClient({
      // For `test` we always include the target server even if it's
      // disabled — the user explicitly asked us to test it.
      servers: [{ ...config, enabled: true }],
      clientVersion: getQairaVersion(),
    });
  const ownsClient = opts.mcpClient === undefined;

  // Bound the connect+listTools so a non-MCP command (or a hung server) fails
  // fast instead of blocking until the OS/network timeout (~60s). 15s is ample
  // for a real MCP stdio handshake.
  const MCP_TEST_TIMEOUT_MS = 15_000;
  try {
    const tools = await withTimeout(
      client.listTools(opts.name),
      MCP_TEST_TIMEOUT_MS,
      `MCP server "${opts.name}" did not respond within ${MCP_TEST_TIMEOUT_MS / 1000}s — ` +
        `is it a valid MCP server?`,
    );
    writeOut(`✓ Connected to "${opts.name}". Tools (${tools.length}):`);
    for (const t of tools) {
      writeOut(`  - ${t.name}${t.description !== undefined ? ` — ${t.description}` : ''}`);
    }
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ name: opts.name, tools }, null, 2) + '\n');
    }
    return {
      exitCode: ExitCode.SUCCESS,
      tools: tools.map((t) => {
        const out: { name: string; description?: string } = { name: t.name };
        if (t.description !== undefined) out.description = t.description;
        return out;
      }),
    };
  } catch (err) {
    const code = err instanceof McpError ? err.code : 'qaira.mcp.test_failed';
    const message = (err as Error).message ?? String(err);
    // Printed once, as the command's error (it used to appear twice).
    return {
      exitCode: ExitCode.TOOL_ERROR,
      error: { code, message },
    };
  } finally {
    if (ownsClient) await client.close();
  }
}
