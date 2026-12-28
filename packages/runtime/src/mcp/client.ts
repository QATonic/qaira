import type { McpServerConfig } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { McpError } from './errors.js';
import { buildSubprocessEnv, resolveEnvReferences } from './mcp-env.js';
import type { McpResource, McpServerConnection, McpTool, McpToolResult } from './types.js';

/**
 * Factory that produces a live connection to an MCP server. The
 * default factory uses `@modelcontextprotocol/sdk` over the configured
 * transport (stdio in the current release). Tests inject a
 * stub factory that returns a fake connection without spawning a
 * subprocess.
 */
export type McpConnectionFactory = (config: McpServerConfig) => Promise<McpServerConnection>;

export interface McpClientOptions {
  /**
   * Server registry. The McpClient does NOT auto-discover servers
   * from disk; the caller passes the resolved list (typically read
   * from `mcp_servers` via McpServersRepository, then filtered by
   * `enabled`).
   */
  servers: readonly McpServerConfig[];
  /**
   * Audit appended on tool-denied / connection-failed / call-failed.
   * Optional — defect.create's stdout target uses McpClient without
   * an audit logger when no workflow is in scope.
   */
  auditLogger?: AuditLogger;
  /**
   * Factory used to build a connection on first use of a server name.
   * Tests inject a stub; production uses the SDK-backed default.
   */
  connectionFactory?: McpConnectionFactory;
  /** Product version reported during the MCP handshake. */
  clientVersion?: string;
  /** Child stderr policy. Deep machine diagnostics use `ignore` to preserve stdout-only JSON. */
  serverStderr?: 'inherit' | 'ignore';
  /**
   * Workflow id stamped onto audit events. When absent, audits are
   * skipped (auditLogger requires a workflowId per its contract).
   */
  workflowId?: string;
  /**
   * Skill id stamped onto `tool.*` audit events for traceability.
   * When absent the events still fire with `skillId: null`.
   */
  skillId?: string;
}

export interface CallToolArgs {
  /** Server name as registered in the config. */
  server: string;
  /** Tool name as the server reports it. */
  tool: string;
  /** Arguments — JSON-serialisable; the SDK enforces Schema at the server side. */
  args?: unknown;
  /**
   * The caller's `allowedTools` list. Format: `server:tool` per
   * Architecture §10.2. Required: callTool refuses any (server, tool) pair
   * that isn't in the list, including every call with an empty list, with an
   * audited `tool.denied` event (hard rule 8). It must come from a skill's
   * declaration or the user's per-server allowlist, never from the request.
   */
  allowedTools: readonly string[];
  /**
   * Override the McpClient-level skillId for this call (when one
   * client serves multiple skills).
   */
  skillId?: string;
}

/**
 * MCP client per Architecture §10.2. Lazy-connects to servers on
 * first use, enforces `allowedTools` per call, and audits every
 * meaningful event for the trust ceremony.
 *
 * Lifecycle:
 *   - Constructor takes the registry; no IO.
 *   - First `callTool`/`listTools`/`listResources` for a given
 *     server name spins up the connection via `connectionFactory`.
 *   - `close()` tears down every live connection. Idempotent.
 *
 * The client does NOT do automatic reconnect on failure (the BuildPlan
 * mentions it but it's a v0.5 line item). A failed callTool surfaces
 * the error immediately + drops the cached connection so the next
 * call retries from scratch.
 */
export class McpClient {
  private readonly registry = new Map<string, McpServerConfig>();
  private readonly liveConnections = new Map<string, McpServerConnection>();
  private readonly connectionFactory: McpConnectionFactory;
  private readonly auditLogger?: AuditLogger;
  private readonly workflowId?: string;
  private readonly skillId?: string;

  constructor(opts: McpClientOptions) {
    for (const s of opts.servers) {
      if (s.enabled !== false) this.registry.set(s.name, s);
    }
    this.connectionFactory =
      opts.connectionFactory ??
      createDefaultConnectionFactory(opts.clientVersion ?? '0.0.0', opts.serverStderr ?? 'inherit');
    if (opts.auditLogger !== undefined) this.auditLogger = opts.auditLogger;
    if (opts.workflowId !== undefined) this.workflowId = opts.workflowId;
    if (opts.skillId !== undefined) this.skillId = opts.skillId;
  }

  /** True when a server with this name is registered + enabled. */
  hasServer(name: string): boolean {
    return this.registry.has(name);
  }

  /** Names of every registered (enabled) server, in registration order. */
  serverNames(): readonly string[] {
    return Array.from(this.registry.keys());
  }

  /**
   * Per Architecture §10.2: discover the tool catalogue a server
   * exposes. Skills typically don't call this (their `allowedTools`
   * declaration replaces dynamic discovery), but `qaira doctor` and
   * the explore skill use it for setup.
   */
  async listTools(serverName: string): Promise<readonly McpTool[]> {
    const conn = await this.ensureConnected(serverName);
    return conn.listTools();
  }

  /**
   * Per Architecture §10.2: invoke a tool on a server. Enforces the
   * caller's `allowedTools` list before the network round trip — a
   * denied call NEVER reaches the server. Both denials and successful
   * calls are audited (when an auditLogger + workflowId are in scope).
   */
  async callTool(call: CallToolArgs): Promise<McpToolResult> {
    const fullName = `${call.server}:${call.tool}`;

    // Enforce allowedTools BEFORE we connect — denial should not
    // require any IO, and we don't want to spin up a server just to
    // tell the skill it can't talk to it.
    if (!Array.isArray(call.allowedTools) || !call.allowedTools.includes(fullName)) {
      this.audit(
        'tool.denied',
        {
          server: call.server,
          tool: call.tool,
          reason: 'not in allowedTools',
          allowedTools: call.allowedTools ?? [],
        },
        call.skillId,
      );
      throw new McpError(
        'qaira.mcp.tool_denied',
        `Tool ${fullName} is not in the allowedTools (${(call.allowedTools ?? []).join(', ') || '(empty)'}).`,
        { serverName: call.server, toolName: call.tool },
      );
    }

    const conn = await this.ensureConnected(call.server);
    let result: McpToolResult;
    try {
      result = await conn.callTool(call.tool, call.args ?? {});
    } catch (err) {
      // Drop the cached connection so the next call retries from a
      // fresh transport. Most MCP failures here are transport-level
      // (server crashed, stdin closed) — keeping a dead connection
      // alive guarantees the next call also fails.
      this.liveConnections.delete(call.server);
      try {
        await conn.close();
      } catch {
        /* swallow secondary close error */
      }
      this.audit(
        'tool.failed',
        {
          server: call.server,
          tool: call.tool,
          errorMessage: (err as Error).message ?? String(err),
        },
        call.skillId,
      );
      throw new McpError(
        'qaira.mcp.tool_call_failed',
        `MCP tool ${fullName} failed: ${(err as Error).message}`,
        { serverName: call.server, toolName: call.tool, cause: err },
      );
    }

    this.audit(
      'tool.called',
      {
        server: call.server,
        tool: call.tool,
        // Server-reported isError is preserved here so the audit log
        // shows tool failures the server reported (e.g. "issue not
        // found") distinctly from transport failures (caught above).
        isError: result.isError === true,
      },
      call.skillId,
    );
    return result;
  }

  /** Per Architecture §10.2: list resources a server exposes. */
  async listResources(serverName: string): Promise<readonly McpResource[]> {
    const conn = await this.ensureConnected(serverName);
    return conn.listResources();
  }

  /**
   * Tear down every live connection. Safe to call multiple times.
   * Errors during close are swallowed; the goal is to free resources,
   * not to surface server-shutdown bugs.
   */
  async close(): Promise<void> {
    const conns = Array.from(this.liveConnections.values());
    this.liveConnections.clear();
    await Promise.all(
      conns.map(async (c) => {
        try {
          await c.close();
        } catch {
          /* swallow */
        }
      }),
    );
  }

  // ── Internals ────────────────────────────────────────────────────

  private async ensureConnected(serverName: string): Promise<McpServerConnection> {
    const cached = this.liveConnections.get(serverName);
    if (cached !== undefined) return cached;

    const config = this.registry.get(serverName);
    if (config === undefined) {
      throw new McpError(
        'qaira.mcp.server_not_found',
        `MCP server "${serverName}" is not registered (or disabled). Known: ${this.serverNames().join(', ') || '(none)'}.`,
        { serverName },
      );
    }

    let conn: McpServerConnection;
    try {
      conn = await this.connectionFactory(config);
    } catch (err) {
      this.audit('mcp.connection_failed', {
        server: serverName,
        errorMessage: (err as Error).message ?? String(err),
      });
      throw new McpError(
        'qaira.mcp.connection_failed',
        `Failed to connect to MCP server "${serverName}": ${(err as Error).message}`,
        { serverName, cause: err },
      );
    }
    this.liveConnections.set(serverName, conn);
    this.audit('mcp.connected', { server: serverName, transport: config.type });
    return conn;
  }

  private audit(
    event:
      | 'tool.called'
      | 'tool.denied'
      | 'tool.failed'
      | 'mcp.connected'
      | 'mcp.connection_failed',
    payload: Record<string, unknown>,
    skillIdOverride?: string,
  ): void {
    if (!this.auditLogger || !this.workflowId) return;
    this.auditLogger.append({
      workflowId: this.workflowId,
      phase: 'EXECUTION',
      skillId: skillIdOverride ?? this.skillId ?? null,
      event,
      payload,
      actor: 'agent',
    });
  }
}

// ── Default factory: lazy SDK import ────────────────────────────────

/**
 * Default connection factory backed by `@modelcontextprotocol/sdk`.
 * Imported lazily so the test path (which always passes a stub
 * factory) doesn't pay the SDK's load cost or transitively depend on
 * Node's `child_process` semantics.
 *
 * Stdio is the only transport currently wired. HTTP/SSE registration is
 * disabled by the CLI until implementations and contract tests ship.
 */
export function createDefaultConnectionFactory(
  clientVersion: string,
  serverStderr: 'inherit' | 'ignore' = 'inherit',
): McpConnectionFactory {
  return async (config) => connectDefault(config, clientVersion, serverStderr);
}

export const defaultConnectionFactory: McpConnectionFactory =
  createDefaultConnectionFactory('0.0.0');

async function connectDefault(
  config: McpServerConfig,
  clientVersion: string,
  serverStderr: 'inherit' | 'ignore',
): Promise<McpServerConnection> {
  if (config.type !== 'stdio') {
    throw new McpError(
      'qaira.mcp.transport_not_supported',
      `MCP transport "${config.type}" is not supported by this release — only stdio is available.`,
      { serverName: config.name },
    );
  }
  if (!config.command) {
    throw new McpError(
      'qaira.mcp.missing_command',
      `MCP server "${config.name}" has transport=stdio but no command — set \`command\` in config.`,
      { serverName: config.name },
    );
  }

  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');

  // Resolve any $VAR references from the parent env, then hand the child a
  // MINIMAL base env + the resolved values — never the whole parent env
  // (which would leak ANTHROPIC_API_KEY etc. into every MCP server).
  const { resolved, missing } = resolveEnvReferences(config.env);
  if (missing.length > 0) {
    // Surface, don't silently drop (hard rule #9): a reference whose target
    // isn't set means the server likely won't authenticate.
    process.stderr.write(
      `⚠ MCP server "${config.name}": env reference(s) unresolved (target var not set): ` +
        `${missing.join(', ')}\n`,
    );
  }
  const transport = new StdioClientTransport({
    command: config.command,
    args: [...config.args],
    env: buildSubprocessEnv(resolved),
    stderr: serverStderr,
  });
  const client = new Client({ name: 'qaira', version: clientVersion }, { capabilities: {} });
  await client.connect(transport);

  // Adapter: shape the SDK's responses to McpServerConnection's tiny
  // contract. The SDK's CallToolResult.content has a wider type than
  // our McpToolResult.content — we drop content blocks we don't yet
  // support (audio, embedded resource) rather than failing the call.
  return {
    name: config.name,
    async listTools(): Promise<McpTool[]> {
      const r = await client.listTools();
      return r.tools.map((t) => {
        const out: McpTool = { name: t.name };
        if (t.description !== undefined) out.description = t.description;
        if (t.inputSchema !== undefined) out.inputSchema = t.inputSchema;
        return out;
      });
    },
    async callTool(toolName, args) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = await client.callTool({ name: toolName, arguments: args as any });
      const content = Array.isArray(r.content)
        ? r.content
            .map((c) => narrowContent(c))
            .filter((c): c is McpToolResult['content'][number] => c !== null)
        : [];
      const out: McpToolResult = { content };
      if (typeof r.isError === 'boolean') out.isError = r.isError;
      return out;
    },
    async listResources(): Promise<McpResource[]> {
      const r = await client.listResources();
      return r.resources.map((res) => {
        const out: McpResource = { uri: res.uri };
        if (res.name !== undefined) out.name = res.name;
        if (res.description !== undefined) out.description = res.description;
        if (res.mimeType !== undefined) out.mimeType = res.mimeType;
        return out;
      });
    },
    async close() {
      await client.close();
    },
  };
}

/**
 * Shape an SDK content block into McpToolResult's narrow contract.
 * Exported for unit testing — drops unsupported block types (audio,
 * malformed) rather than failing the whole tool call.
 */
export function narrowContent(block: unknown): McpToolResult['content'][number] | null {
  if (typeof block !== 'object' || block === null) return null;
  const b = block as Record<string, unknown>;
  if (b['type'] === 'text' && typeof b['text'] === 'string') {
    return { type: 'text', text: b['text'] };
  }
  if (b['type'] === 'image' && typeof b['data'] === 'string' && typeof b['mimeType'] === 'string') {
    return { type: 'image', data: b['data'], mimeType: b['mimeType'] };
  }
  if (b['type'] === 'resource' && typeof b['resource'] === 'object' && b['resource'] !== null) {
    const res = b['resource'] as Record<string, unknown>;
    if (typeof res['uri'] === 'string') {
      const out: McpToolResult['content'][number] = {
        type: 'resource',
        resource: { uri: res['uri'] },
      };
      if (typeof res['mimeType'] === 'string') {
        out.resource.mimeType = res['mimeType'];
      }
      if (typeof res['text'] === 'string') {
        out.resource.text = res['text'];
      }
      return out;
    }
  }
  return null;
}
