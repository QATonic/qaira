import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type DefectCreateOutput, type McpServerConfig } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { McpClient } from '../../../src/mcp/index.js';
import type { McpServerConnection, McpToolResult } from '../../../src/mcp/types.js';
import { Storage } from '../../../src/storage/db.js';
import { createDefectFilingKey, fileDefect } from '../../../src/defects/file-defect.js';

class StubServer implements McpServerConnection {
  readonly name: string;
  callLog: Array<{ tool: string; args: unknown }> = [];
  constructor(
    name: string,
    private response?: McpToolResult,
  ) {
    this.name = name;
  }
  async listTools() {
    return [];
  }
  async callTool(toolName: string, args: unknown): Promise<McpToolResult> {
    this.callLog.push({ tool: toolName, args });
    if (this.response === undefined) {
      throw new Error('stub: no response configured');
    }
    return this.response;
  }
  async listResources() {
    return [];
  }
  async close() {
    /* noop */
  }
}

function cfg(name: string): McpServerConfig {
  return {
    name,
    type: 'stdio',
    command: 'echo',
    args: [],
    env: {},
    enabled: true,
    installedAt: '2026-05-08T00:00:00Z',
  };
}

const sampleDefect: DefectCreateOutput['defect'] = {
  title: '[HIGH] thing is broken',
  body: '## Summary\nbroken\n\n## Steps to Reproduce\n1. do thing\n',
  labels: ['qaira', 'auto-filed', 'severity:high', 'bug'],
  severity: 'high',
};

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'fix', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

// ── stdout target ─────────────────────────────────────────────────

describe('fileDefect — stdout target (no MCP needed)', () => {
  it('writes the title + body + labels to stdout and returns success=true', async () => {
    const chunks: string[] = [];
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'stdout' },
      stdoutWrite: (s) => chunks.push(s),
    });
    expect(filed.success).toBe(true);
    expect(filed.target).toBe('stdout');
    expect(filed.url).toBeUndefined();
    expect(filed.id).toBeUndefined();
    const out = chunks.join('');
    expect(out).toContain(sampleDefect.title);
    expect(out).toContain(sampleDefect.body);
    expect(out).toContain('Labels: qaira, auto-filed, severity:high, bug');
  });

  it('audits artifact.created (kind=defect, target=stdout) when an audit logger is present', async () => {
    await fileDefect({
      defect: sampleDefect,
      target: { integration: 'stdout' },
      stdoutWrite: () => {
        /* swallow */
      },
      auditLogger: logger,
      workflowId,
    });
    const rows = storage.db
      .prepare(
        `SELECT event, payload_json FROM audit_log
         WHERE workflow_id = ? AND skill_id = 'defect.create'`,
      )
      .all(workflowId) as Array<{ event: string; payload_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event).toBe('artifact.created');
    const payload = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    expect(payload['kind']).toBe('defect');
    expect(payload['target']).toBe('stdout');
  });

  it('skips audit when no logger is configured (defect.create CLI use case)', async () => {
    await fileDefect({
      defect: sampleDefect,
      target: { integration: 'stdout' },
      stdoutWrite: () => {
        /* swallow */
      },
    });
    const count = (
      storage.db.prepare('SELECT COUNT(*) as count FROM audit_log').get() as { count: number }
    ).count;
    expect(count).toBe(0);
  });
});

// ── github target ─────────────────────────────────────────────────

describe('fileDefect — github target (MCP)', () => {
  function clientWithGithub(response: McpToolResult): { client: McpClient; stub: StubServer } {
    const stub = new StubServer('github', response);
    const client = new McpClient({
      servers: [cfg('github')],
      auditLogger: logger,
      workflowId,
      connectionFactory: async () => stub,
    });
    return { client, stub };
  }

  it('calls github:create_issue with owner/repo split, captures URL + id', async () => {
    const { client, stub } = clientWithGithub({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            // GitHub returns BOTH the internal numeric id (large) and the
            // human-facing issue number. We must surface the latter.
            id: 1885002391,
            number: 42,
            html_url: 'https://github.com/acme/web-app/issues/42',
          }),
        },
      ],
    });
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
    });
    expect(filed.success).toBe(true);
    expect(filed.target).toBe('github');
    expect(filed.url).toBe('https://github.com/acme/web-app/issues/42');
    // The HUMAN issue number (#42), not the internal db id.
    expect(filed.id).toBe('#42');

    expect(stub.callLog).toHaveLength(1);
    expect(stub.callLog[0]?.tool).toBe('create_issue');
    const args = stub.callLog[0]?.args as Record<string, unknown>;
    expect(args['owner']).toBe('acme');
    expect(args['repo']).toBe('web-app');
    expect(args['title']).toBe(sampleDefect.title);
    expect(args['body']).toBe(sampleDefect.body);
    expect(args['labels']).toEqual(sampleDefect.labels);
  });

  it('redacts secrets in the title and body before they leave for the tracker', async () => {
    const { client, stub } = clientWithGithub({
      content: [{ type: 'text', text: JSON.stringify({ number: 1, html_url: 'https://x/1' }) }],
    });
    await fileDefect({
      defect: {
        ...sampleDefect,
        title: 'Login fails for https://app.test/cb?token=abc123SECRET',
        body:
          '## Error\nGET https://app.test/api?access_token=tok_live_SECRET failed\n' +
          'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.SECRET.sig\n',
      },
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
    });
    const args = stub.callLog[0]?.args as Record<string, unknown>;
    expect(JSON.stringify(args)).not.toContain('SECRET');
    expect(String(args['body'])).toContain('<redacted>');
    // The audit log never held the unredacted title either.
    expect(JSON.stringify(logger.listEntries({ workflowId }))).not.toContain('SECRET');
  });

  it('journals a stable key and replays the committed result without another MCP call', async () => {
    const { client, stub } = clientWithGithub({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            number: 42,
            html_url: 'https://github.com/acme/web-app/issues/42',
          }),
        },
      ],
    });
    const idempotencyKey = createDefectFilingKey({
      workflowId,
      sourceId: 'test-result-1',
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const first = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });
    const replayed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });

    expect(first).toMatchObject({ success: true, id: '#42' });
    expect(replayed).toMatchObject({ success: true, id: '#42', recovered: true });
    expect(stub.callLog).toHaveLength(1);
    expect((stub.callLog[0]!.args as Record<string, unknown>)['body']).toContain(
      `<!-- qaira-idempotency:${idempotencyKey} -->`,
    );
    const keyed = logger
      .listEntries({ workflowId })
      .filter(
        (entry) => (entry.payload as Record<string, unknown>)['idempotencyKey'] === idempotencyKey,
      );
    expect(keyed.map((entry) => (entry.payload as Record<string, unknown>)['kind'])).toEqual([
      'defect.filing_prepared',
      'defect',
    ]);
  });

  it('does not retry a prepared filing whose remote outcome is ambiguous', async () => {
    const idempotencyKey = createDefectFilingKey({
      workflowId,
      sourceId: 'test-result-2',
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    logger.append({
      workflowId,
      phase: 'EXECUTION',
      skillId: 'defect.create',
      event: 'skill.completed',
      payload: {
        kind: 'defect.filing_prepared',
        target: 'github',
        idempotencyKey,
      },
      actor: 'agent',
    });

    const recovered = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });

    expect(recovered).toMatchObject({
      success: false,
      recovered: true,
      reconciliationRequired: true,
    });
    expect(recovered.error).toMatch(/may already have succeeded/i);
    const reconciliationRows = logger
      .listEntries({ workflowId })
      .filter(
        (entry) =>
          entry.event === 'execution.failed' &&
          (entry.payload as Record<string, unknown>)['reconciliationRequired'] === true,
      );
    expect(reconciliationRows).toHaveLength(1);
  });

  it('does not retry an ambiguous tool-call failure', async () => {
    const stub = new StubServer('github');
    const client = new McpClient({
      servers: [cfg('github')],
      auditLogger: logger,
      workflowId,
      connectionFactory: async () => stub,
    });
    const idempotencyKey = createDefectFilingKey({
      workflowId,
      sourceId: 'test-result-ambiguous',
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const first = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });
    const replayed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });

    expect(first).toMatchObject({ success: false, reconciliationRequired: true });
    expect(first.error).toMatch(/remote outcome is uncertain/i);
    expect(replayed).toMatchObject({
      success: false,
      recovered: true,
      reconciliationRequired: true,
    });
    expect(stub.callLog).toHaveLength(1);
  });

  it('treats a server-reported tool error as ambiguous and does not retry it', async () => {
    const { client, stub } = clientWithGithub({
      content: [{ type: 'text', text: 'Upstream timed out while creating the issue' }],
      isError: true,
    });
    const idempotencyKey = createDefectFilingKey({
      workflowId,
      sourceId: 'test-result-server-error',
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const first = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });
    const replayed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });

    expect(first).toMatchObject({ success: false, reconciliationRequired: true });
    expect(first.error).toMatch(/upstream timed out/i);
    expect(replayed).toMatchObject({
      success: false,
      recovered: true,
      reconciliationRequired: true,
    });
    expect(stub.callLog).toHaveLength(1);
  });

  it('derives the same key for the same source and different keys across destinations', () => {
    const base = { workflowId, sourceId: 'test-result-3' };
    const first = createDefectFilingKey({
      ...base,
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const same = createDefectFilingKey({
      ...base,
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const other = createDefectFilingKey({
      ...base,
      target: { integration: 'jira', project: 'QA' },
    });
    expect(first).toBe(same);
    expect(first).not.toBe(other);
  });

  it('falls back to plain-text scraping when the MCP server returns "Filed #42 → https://…"', async () => {
    const { client } = clientWithGithub({
      content: [
        { type: 'text', text: 'Filed issue #99 → https://github.com/acme/web-app/issues/99' },
      ],
    });
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
    });
    expect(filed.success).toBe(true);
    expect(filed.url).toBe('https://github.com/acme/web-app/issues/99');
    expect(filed.id).toBe('#99');
  });

  it('returns success=true with url+id undefined when the server returns an empty content list', async () => {
    const { client } = clientWithGithub({ content: [] });
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
    });
    expect(filed.success).toBe(true);
    expect(filed.url).toBeUndefined();
    expect(filed.id).toBeUndefined();
  });

  it('returns success=false with error message when the MCP call fails', async () => {
    const stub = new StubServer('github'); // no response → throws
    const client = new McpClient({
      servers: [cfg('github')],
      connectionFactory: async () => stub,
    });
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
    });
    expect(filed.success).toBe(false);
    expect(filed.error).toMatch(/no response configured/);
    // Audit logged the failure as execution.failed (kind=defect).
    const rows = storage.db
      .prepare(
        `SELECT event, payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'defect.create'`,
      )
      .all(workflowId) as Array<{ event: string; payload_json: string }>;
    const failed = rows.filter((r) => r.event === 'execution.failed');
    expect(failed).toHaveLength(1);
    expect(JSON.parse(failed[0]!.payload_json)['kind']).toBe('defect');
  });

  it('throws when target.repo is missing', async () => {
    const { client } = clientWithGithub({ content: [{ type: 'text', text: '{}' }] });
    await expect(
      fileDefect({
        defect: sampleDefect,
        target: { integration: 'github' },
        mcpClient: client,
      }),
    ).rejects.toThrow(/repo is required/);
  });

  it('throws when mcpClient is missing for non-stdout targets', async () => {
    await expect(
      fileDefect({
        defect: sampleDefect,
        target: { integration: 'github', repo: 'acme/web-app' },
      }),
    ).rejects.toThrow(/mcpClient is required/);
  });

  it('respects the allowedTools enforcement at the McpClient layer', async () => {
    const { client } = clientWithGithub({ content: [{ type: 'text', text: '{}' }] });
    // Caller passes an allowedTools list that DOESN'T include
    // github:create_issue → the call is denied + filed.success=false.
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      allowedTools: ['playwright:run'],
    });
    expect(filed.success).toBe(false);
    expect(filed.error).toMatch(/tool_denied|allowedTools/i);
  });

  it('retries safely after a definitive pre-call denial', async () => {
    const { client, stub } = clientWithGithub({
      content: [{ type: 'text', text: '{"number":43}' }],
    });
    const idempotencyKey = createDefectFilingKey({
      workflowId,
      sourceId: 'test-result-denied',
      target: { integration: 'github', repo: 'acme/web-app' },
    });
    const denied = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
      allowedTools: [],
    });
    const retried = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'github', repo: 'acme/web-app' },
      mcpClient: client,
      auditLogger: logger,
      workflowId,
      idempotencyKey,
    });

    expect(denied).toMatchObject({ success: false });
    expect(denied.reconciliationRequired).toBeUndefined();
    expect(retried).toMatchObject({ success: true, id: '#43' });
    expect(stub.callLog).toHaveLength(1);
  });
});

// ── jira target ───────────────────────────────────────────────────

describe('fileDefect — jira target (MCP)', () => {
  function clientWithJira(response: McpToolResult): { client: McpClient; stub: StubServer } {
    const stub = new StubServer('jira', response);
    const client = new McpClient({
      servers: [cfg('jira')],
      connectionFactory: async () => stub,
    });
    return { client, stub };
  }

  it('calls jira:create_issue with the project key + summary/description args', async () => {
    const { client, stub } = clientWithJira({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            key: 'QA-123',
            self: 'https://acme.atlassian.net/rest/api/3/issue/QA-123',
          }),
        },
      ],
    });
    const filed = await fileDefect({
      defect: sampleDefect,
      target: { integration: 'jira', project: 'QA' },
      mcpClient: client,
    });
    expect(filed.success).toBe(true);
    expect(filed.id).toBe('QA-123');
    expect(filed.url).toBe('https://acme.atlassian.net/rest/api/3/issue/QA-123');

    const args = stub.callLog[0]?.args as Record<string, unknown>;
    expect(args['project']).toBe('QA');
    expect(args['summary']).toBe(sampleDefect.title);
    expect(args['description']).toBe(sampleDefect.body);
    expect(args['labels']).toEqual(sampleDefect.labels);
  });

  it('throws when target.project is missing', async () => {
    const { client } = clientWithJira({ content: [{ type: 'text', text: '{}' }] });
    await expect(
      fileDefect({
        defect: sampleDefect,
        target: { integration: 'jira' },
        mcpClient: client,
      }),
    ).rejects.toThrow(/project is required/);
  });
});
