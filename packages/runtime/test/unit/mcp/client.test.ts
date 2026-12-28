import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type McpServerConfig } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';
import { McpClient, McpError } from '../../../src/mcp/index.js';
import type {
  McpResource,
  McpServerConnection,
  McpTool,
  McpToolResult,
} from '../../../src/mcp/types.js';

// ── Stub connection ─────────────────────────────────────────────────
//
// Implements McpServerConnection without spawning a subprocess. Tests
// drive its scripted responses + assert on call counts.

interface StubScript {
  tools?: McpTool[];
  resources?: McpResource[];
  // Map of toolName → result OR (args) => result | Promise<result>.
  callTool?: Record<
    string,
    McpToolResult | ((args: unknown) => McpToolResult | Promise<McpToolResult>)
  >;
  /** When true, the next callTool throws (transport-level failure). */
  failNextCall?: { kind: 'callTool' | 'listTools' | 'listResources'; message: string };
}

class StubServer implements McpServerConnection {
  readonly name: string;
  closed = false;
  callLog: Array<{ tool: string; args: unknown }> = [];
  listToolsCount = 0;
  listResourcesCount = 0;

  constructor(
    name: string,
    public script: StubScript = {},
  ) {
    this.name = name;
  }

  async listTools(): Promise<McpTool[]> {
    this.listToolsCount++;
    if (this.script.failNextCall?.kind === 'listTools') {
      const msg = this.script.failNextCall.message;
      this.script.failNextCall = undefined as unknown as StubScript['failNextCall'];
      throw new Error(msg);
    }
    return this.script.tools ?? [];
  }

  async callTool(name: string, args: unknown): Promise<McpToolResult> {
    this.callLog.push({ tool: name, args });
    if (this.script.failNextCall?.kind === 'callTool') {
      const msg = this.script.failNextCall.message;
      this.script.failNextCall = undefined as unknown as StubScript['failNextCall'];
      throw new Error(msg);
    }
    const handler = this.script.callTool?.[name];
    if (handler === undefined) {
      return { content: [{ type: 'text', text: `stub:${name}` }] };
    }
    return typeof handler === 'function' ? Promise.resolve(handler(args)) : handler;
  }

  async listResources(): Promise<McpResource[]> {
    this.listResourcesCount++;
    if (this.script.failNextCall?.kind === 'listResources') {
      const msg = this.script.failNextCall.message;
      this.script.failNextCall = undefined as unknown as StubScript['failNextCall'];
      throw new Error(msg);
    }
    return this.script.resources ?? [];
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function cfg(name: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    name,
    type: overrides.type ?? 'stdio',
    command: overrides.command ?? 'echo',
    args: overrides.args ?? [],
    env: overrides.env ?? {},
    enabled: overrides.enabled ?? true,
    installedAt: '2026-05-08T00:00:00Z',
    ...(overrides.url !== undefined ? { url: overrides.url } : {}),
  };
}

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'explore', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

// ── Server registry ────────────────────────────────────────────────

describe('McpClient — server registry', () => {
  it('registers only enabled servers; disabled entries are filtered out', () => {
    const c = new McpClient({
      servers: [cfg('a'), cfg('b', { enabled: false }), cfg('c')],
    });
    expect(c.serverNames()).toEqual(['a', 'c']);
    expect(c.hasServer('a')).toBe(true);
    expect(c.hasServer('b')).toBe(false);
    expect(c.hasServer('zzz')).toBe(false);
  });

  it('rejects callTool against an unknown server with server_not_found', async () => {
    const c = new McpClient({ servers: [cfg('github')] });
    try {
      await c.callTool({ server: 'slack', tool: 'post', allowedTools: ['slack:post'] });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe('qaira.mcp.server_not_found');
    }
  });
});

// ── Lazy connection ────────────────────────────────────────────────

describe('McpClient — lazy connection', () => {
  it('does not call the connection factory until a tool is actually used', async () => {
    let connectCalls = 0;
    const c = new McpClient({
      servers: [cfg('lazy')],
      connectionFactory: async (config) => {
        connectCalls++;
        return new StubServer(config.name);
      },
    });
    expect(connectCalls).toBe(0);
    await c.listTools('lazy');
    expect(connectCalls).toBe(1);
  });

  it('caches the connection across calls (same StubServer instance)', async () => {
    const created: StubServer[] = [];
    const c = new McpClient({
      servers: [cfg('reuse')],
      connectionFactory: async (config) => {
        const s = new StubServer(config.name);
        created.push(s);
        return s;
      },
    });
    await c.listTools('reuse');
    await c.callTool({ server: 'reuse', tool: 'x', allowedTools: ['reuse:x'] });
    await c.listResources('reuse');
    expect(created.length).toBe(1);
    expect(created[0]?.callLog.length).toBe(1);
    expect(created[0]?.listToolsCount).toBe(1);
    expect(created[0]?.listResourcesCount).toBe(1);
  });

  it('drops + closes the cached connection after a transport-level failure', async () => {
    const created: StubServer[] = [];
    const c = new McpClient({
      servers: [cfg('flaky')],
      connectionFactory: async (config) => {
        const s = new StubServer(config.name, {
          callTool: { ok: { content: [{ type: 'text', text: 'pong' }] } },
        });
        // First connection: arm a failure on the next callTool.
        if (created.length === 0)
          s.script.failNextCall = { kind: 'callTool', message: 'transport closed' };
        created.push(s);
        return s;
      },
    });
    // First call fails → connection is dropped + closed.
    await expect(
      c.callTool({ server: 'flaky', tool: 'ok', allowedTools: ['flaky:ok'] }),
    ).rejects.toBeInstanceOf(McpError);
    expect(created[0]?.closed).toBe(true);
    // Second call rebuilds (factory invoked again, fresh StubServer).
    await c.callTool({ server: 'flaky', tool: 'ok', allowedTools: ['flaky:ok'] });
    expect(created.length).toBe(2);
  });

  it('surfaces a connection-factory failure as connection_failed', async () => {
    const c = new McpClient({
      servers: [cfg('dead')],
      connectionFactory: async () => {
        throw new Error('spawn failed');
      },
    });
    try {
      await c.callTool({ server: 'dead', tool: 'x', allowedTools: ['dead:x'] });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe('qaira.mcp.connection_failed');
      expect((err as McpError).message).toMatch(/spawn failed/);
    }
  });
});

// ── allowedTools enforcement ───────────────────────────────────────

describe('McpClient — allowedTools enforcement (Architecture §10.2)', () => {
  it('rejects a callTool that is not in allowedTools BEFORE connecting', async () => {
    let connectCalls = 0;
    const c = new McpClient({
      servers: [cfg('github')],
      connectionFactory: async (config) => {
        connectCalls++;
        return new StubServer(config.name);
      },
    });
    try {
      await c.callTool({
        server: 'github',
        tool: 'create_issue',
        allowedTools: ['github:list_issues'], // create_issue NOT here
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe('qaira.mcp.tool_denied');
    }
    // Critical: the denial must NOT have spun up a connection.
    expect(connectCalls).toBe(0);
  });

  it('passes through when the (server, tool) IS in allowedTools', async () => {
    const c = new McpClient({
      servers: [cfg('github')],
      connectionFactory: async (config) =>
        new StubServer(config.name, {
          callTool: { create_issue: { content: [{ type: 'text', text: 'issue#42' }] } },
        }),
    });
    const r = await c.callTool({
      server: 'github',
      tool: 'create_issue',
      allowedTools: ['github:create_issue', 'github:list_issues'],
    });
    expect(r.content[0]).toEqual({ type: 'text', text: 'issue#42' });
  });

  it('treats an empty allowedTools array as deny-all', async () => {
    const c = new McpClient({
      servers: [cfg('github')],
      connectionFactory: async (config) => new StubServer(config.name),
    });
    try {
      await c.callTool({ server: 'github', tool: 'create_issue', allowedTools: [] });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as McpError).code).toBe('qaira.mcp.tool_denied');
    }
  });

  it('refuses a call with no allowedTools instead of skipping enforcement', async () => {
    let connected = false;
    const c = new McpClient({
      servers: [cfg('local')],
      connectionFactory: async (config) => {
        connected = true;
        return new StubServer(config.name, {
          callTool: { whatever: { content: [{ type: 'text', text: 'ok' }] } },
        });
      },
    });
    // An untyped caller (a plugin, old code) that leaves the list out is denied, not trusted.
    const call = { server: 'local', tool: 'whatever' } as unknown as Parameters<
      McpClient['callTool']
    >[0];
    await expect(c.callTool(call)).rejects.toMatchObject({ code: 'qaira.mcp.tool_denied' });
    expect(connected).toBe(false);
  });
});

// ── Audit ─────────────────────────────────────────────────────────

describe('McpClient — audit events', () => {
  function freshClient(scriptByServer: Record<string, StubScript> = {}): McpClient {
    return new McpClient({
      servers: [cfg('github'), cfg('slack')],
      auditLogger: logger,
      workflowId,
      skillId: 'defect.create',
      connectionFactory: async (config) =>
        new StubServer(config.name, scriptByServer[config.name] ?? {}),
    });
  }

  function eventsForWorkflow(): Array<{ event: string; payload: Record<string, unknown> }> {
    return (
      storage.db
        .prepare('SELECT event, payload_json FROM audit_log WHERE workflow_id = ? ORDER BY id')
        .all(workflowId) as Array<{ event: string; payload_json: string }>
    ).map((r) => ({
      event: r.event,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
    }));
  }

  it('audits mcp.connected on first server use', async () => {
    const c = freshClient();
    await c.listTools('github');
    const events = eventsForWorkflow();
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('mcp.connected');
    expect(events[0]?.payload['server']).toBe('github');
    expect(events[0]?.payload['transport']).toBe('stdio');
  });

  it('audits tool.called on a successful callTool', async () => {
    const c = freshClient({
      github: {
        callTool: { create_issue: { content: [{ type: 'text', text: 'issue#1' }] } },
      },
    });
    await c.callTool({
      server: 'github',
      tool: 'create_issue',
      allowedTools: ['github:create_issue'],
    });
    const calls = eventsForWorkflow().filter((e) => e.event === 'tool.called');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload).toMatchObject({
      server: 'github',
      tool: 'create_issue',
      isError: false,
    });
  });

  it('audits tool.denied with the allowedTools list when a call is refused', async () => {
    const c = freshClient();
    try {
      await c.callTool({
        server: 'github',
        tool: 'create_issue',
        allowedTools: ['github:list_issues'],
      });
    } catch {
      /* expected */
    }
    const denials = eventsForWorkflow().filter((e) => e.event === 'tool.denied');
    expect(denials).toHaveLength(1);
    expect(denials[0]?.payload).toMatchObject({
      server: 'github',
      tool: 'create_issue',
      reason: 'not in allowedTools',
    });
    // The skill id flows through from the McpClient constructor.
    const auditRow = storage.db
      .prepare("SELECT skill_id FROM audit_log WHERE event = 'tool.denied' LIMIT 1")
      .get() as { skill_id: string };
    expect(auditRow.skill_id).toBe('defect.create');
  });

  it('audits tool.failed on transport-level failure', async () => {
    const c = freshClient({
      github: {
        callTool: { create_issue: { content: [{ type: 'text', text: 'never' }] } },
        failNextCall: { kind: 'callTool', message: 'pipe broken' },
      },
    });
    try {
      await c.callTool({
        server: 'github',
        tool: 'create_issue',
        allowedTools: ['github:create_issue'],
      });
    } catch {
      /* expected */
    }
    const failures = eventsForWorkflow().filter((e) => e.event === 'tool.failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.payload).toMatchObject({
      server: 'github',
      tool: 'create_issue',
      errorMessage: 'pipe broken',
    });
  });

  it('preserves server-reported isError in tool.called payload (distinct from transport failure)', async () => {
    const c = freshClient({
      github: {
        callTool: {
          create_issue: { isError: true, content: [{ type: 'text', text: 'rate limited' }] },
        },
      },
    });
    await c.callTool({
      server: 'github',
      tool: 'create_issue',
      allowedTools: ['github:create_issue'],
    });
    const calls = eventsForWorkflow().filter((e) => e.event === 'tool.called');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload['isError']).toBe(true);
  });

  it('skips audits when no auditLogger or workflowId is configured', async () => {
    // Same scenario as above but without auditLogger — verifies we don't
    // crash trying to audit. defect.create's stdout target uses this path.
    const c = new McpClient({
      servers: [cfg('github')],
      connectionFactory: async (config) =>
        new StubServer(config.name, {
          callTool: { create_issue: { content: [{ type: 'text', text: 'ok' }] } },
        }),
    });
    await c.callTool({
      server: 'github',
      tool: 'create_issue',
      allowedTools: ['github:create_issue'],
    });
    // Audit log on the test DB (unrelated to this client) stays empty.
    const count = (
      storage.db.prepare('SELECT COUNT(*) as count FROM audit_log').get() as { count: number }
    ).count;
    expect(count).toBe(0);
  });
});

// ── close() ────────────────────────────────────────────────────────

describe('McpClient — close()', () => {
  it('closes every live connection', async () => {
    const created: StubServer[] = [];
    const c = new McpClient({
      servers: [cfg('a'), cfg('b'), cfg('c')],
      connectionFactory: async (config) => {
        const s = new StubServer(config.name);
        created.push(s);
        return s;
      },
    });
    await c.listTools('a');
    await c.listTools('b');
    // c is registered but never used → no connection → not closed
    await c.close();
    expect(created.find((s) => s.name === 'a')?.closed).toBe(true);
    expect(created.find((s) => s.name === 'b')?.closed).toBe(true);
    expect(created.length).toBe(2);
  });

  it('is idempotent — second close() is a no-op', async () => {
    const c = new McpClient({
      servers: [cfg('a')],
      connectionFactory: async (config) => new StubServer(config.name),
    });
    await c.listTools('a');
    await c.close();
    await expect(c.close()).resolves.toBeUndefined();
  });

  it('swallows errors from a connection.close()', async () => {
    const c = new McpClient({
      servers: [cfg('grumpy')],
      connectionFactory: async (config) => {
        const s = new StubServer(config.name);
        s.close = async () => {
          throw new Error('refused to die');
        };
        return s;
      },
    });
    await c.listTools('grumpy');
    await expect(c.close()).resolves.toBeUndefined();
  });
});
