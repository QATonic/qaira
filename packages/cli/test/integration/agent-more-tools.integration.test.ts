/**
 * Qaira 0.2: the last agent tools — file_defect, the MCP tools, check_visual
 * and explore_page — through the real executor.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLogger,
  executeToolCall,
  McpClient,
  McpServersRepository,
  Storage,
  ToolRegistry,
  type AgentTool,
  type McpServerConnection,
  type PermissionRequest,
} from '@qaira/runtime';
import { installPlaywrightTypeFixture, MockLlmClient } from '@qaira/runtime/test-helpers';
import { type QairaConfig, ulid } from '@qaira/shared';
import { createDefectTool, createMcpTools } from '../../src/agent/external-tools.js';
import { createQaTools } from '../../src/agent/qa-tools.js';
import { runInit } from '../../src/commands/init.js';

let tmpDir: string;
let storage: Storage;
let sessionId: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-agent-more-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
  sessionId = ulid();
  insertWorkflow(sessionId);
});
afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function insertWorkflow(id: string): void {
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'agent', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(id, '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z');
}

/** Record one result of `name` in a new run started at `at`; returns the result id. */
function result(name: string, status: 'passed' | 'failed', at: string): string {
  const workflowId = ulid();
  insertWorkflow(workflowId);
  const runId = ulid();
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, ?, 0, 0, 0, 0, 100, '/tmp/x', ?, ?)`,
    )
    .run(runId, workflowId, status, at, at);
  const id = ulid();
  storage.db
    .prepare(
      `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
       VALUES (?, ?, ?, 'tests/cart.spec.ts', ?, 100, ?, NULL)`,
    )
    .run(
      id,
      runId,
      name,
      status,
      status === 'failed'
        ? 'Expected total "$20.00", got "$NaN" token=sk-abcdefghijklmnop1234'
        : null,
    );
  return id;
}

async function call(tools: AgentTool[], name: string, input: unknown) {
  const asked: PermissionRequest[] = [];
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const report = await executeToolCall({
    call: { id: 'c1', name, input },
    registry,
    broker: {
      decide: async (r) => {
        asked.push(r);
        return { allowed: true };
      },
    },
    ctx: {
      projectRoot: tmpDir,
      workflowId: sessionId,
      auditLogger: new AuditLogger(storage.db),
      signal: new AbortController().signal,
    },
  });
  return { report, asked };
}

const defects = (over: Partial<QairaConfig['defects']> = {}): QairaConfig['defects'] => ({
  target: 'stdout',
  labels: ['qaira', 'auto-filed'],
  reproduceBeforeFiling: true,
  ...over,
});

const defectInput = (resultId: string) => ({
  resultId,
  title: 'Cart total shows $NaN',
  summary: 'Adding two items should show $20.00; the total shows $NaN.',
  severity: 'high',
});

/** A GitHub MCP server stand-in that records create_issue calls. */
function fakeServer(name: string, calls: Array<{ tool: string; args: unknown }>): McpClient {
  const connection: McpServerConnection = {
    name,
    listTools: async () => [
      { name: 'create_issue', description: 'Open an issue', inputSchema: { type: 'object' } },
    ],
    callTool: async (tool, args) => {
      calls.push({ tool, args });
      return {
        content: [
          { type: 'text', text: '{"html_url":"https://github.com/o/r/issues/7","number":7}' },
        ],
      };
    },
    listResources: async () => [],
    close: async () => {},
  };
  return new McpClient({
    servers: [
      { name, type: 'stdio', command: 'x', args: [], env: {}, enabled: true, installedAt: '' },
    ],
    connectionFactory: async () => connection,
  });
}

describe('file_defect', () => {
  it('files a failure to the terminal target with its reproduction, asking first', async () => {
    const id = result('cart > total', 'failed', '2026-10-26T01:00:00Z');
    const { report, asked } = await call(
      [createDefectTool({ storage, defects: defects() })],
      'file_defect',
      defectInput(id),
    );
    expect(asked[0]).toMatchObject({
      permission: 'external',
      summary: 'File a defect to the terminal (no tracker configured): Cart total shows $NaN',
    });
    expect(asked[0]!.preview).toContain('Backed by result');
    expect(report.outcome).toBe('ok');
    const text = report.result.content;
    expect(text).toContain('No tracker is configured');
    expect(text).toContain('Cart total shows $NaN');
    expect(text).toContain('## Reproduction');
    expect(text).toContain('npx playwright test tests/cart.spec.ts -g "cart > total"');
    expect(text).not.toContain('sk-abcdefghijklmnop1234');
  });

  it('refuses a result that did not fail or that passed since', async () => {
    const tool = createDefectTool({ storage, defects: defects() });
    const passed = result('cart > total', 'passed', '2026-10-26T01:00:00Z');
    expect((await call([tool], 'file_defect', defectInput(passed))).report.result.content).toMatch(
      /only a failed test result can back a defect/u,
    );
    const failed = result('cart > badge', 'failed', '2026-10-26T01:00:00Z');
    result('cart > badge', 'passed', '2026-10-26T02:00:00Z');
    const r = await call([tool], 'file_defect', defectInput(failed));
    expect(r.report.outcome).toBe('error');
    expect(r.report.result.content).toMatch(/passed in a later run/u);
  });

  it('needs two failures in a row for GitHub, then files once through the MCP server', async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    const tool = createDefectTool({
      storage,
      defects: defects({ target: 'github', repo: 'o/r' }),
      mcpClient: fakeServer('github', calls),
    });
    const first = result('cart > total', 'failed', '2026-10-26T01:00:00Z');
    expect((await call([tool], 'file_defect', defectInput(first))).report.result.content).toMatch(
      /has failed only once/u,
    );
    const second = result('cart > total', 'failed', '2026-10-26T02:00:00Z');
    const filed = await call([tool], 'file_defect', defectInput(second));
    expect(filed.report.result.content).toMatch(/^Filed to github/u);
    expect(filed.report.result.content).toContain('Reproduced: also failed in run');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tool).toBe('create_issue');
    // Asking again for the same failure does not open a second issue.
    const again = await call([tool], 'file_defect', defectInput(second));
    expect(again.report.result.content).toMatch(/^Already filed to github/u);
    expect(calls).toHaveLength(1);
  });
});

describe('MCP tools', () => {
  it('registers nothing when no servers are configured', () => {
    expect(createMcpTools({ storage }).tools).toEqual([]);
  });

  it('lists and calls a server’s allowed tools, each an external call, with results fenced', async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    new McpServersRepository(storage.db).upsert({
      name: 'github',
      type: 'stdio',
      command: 'x',
      args: [],
      env: {},
      enabled: true,
      installedAt: '',
      allowedTools: ['create_issue'],
    });
    const mcp = createMcpTools({ storage, client: fakeServer('github', calls) });
    expect(mcp.tools.map((t) => t.name)).toEqual(['list_mcp_tools', 'call_mcp_tool']);
    const listed = await call(mcp.tools, 'list_mcp_tools', { server: 'github' });
    expect(listed.asked[0]?.permission).toBe('external');
    expect(listed.report.result.content).toContain('create_issue (allowed): Open an issue');
    const called = await call(mcp.tools, 'call_mcp_tool', {
      server: 'github',
      tool: 'create_issue',
      args: { title: 'x' },
    });
    expect(called.asked[0]).toMatchObject({
      summary: 'Call github:create_issue',
      permission: 'external',
    });
    expect(called.asked[0]!.preview).toContain('"title": "x"');
    expect(called.report.result.content).toContain('<untrusted-content source="mcp-result">');
    expect(calls).toEqual([{ tool: 'create_issue', args: { title: 'x' } }]);
    const unknown = await call(mcp.tools, 'call_mcp_tool', { server: 'jira', tool: 'x' });
    expect(unknown.report.outcome).toBe('invalid_input');
    await mcp.close();
  });

  it('refuses a tool the user did not allow for that server, before it reaches the server', async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    // Registered without --allow-tool: the model asking for a tool is not permission to call it.
    new McpServersRepository(storage.db).upsert({
      name: 'github',
      type: 'stdio',
      command: 'x',
      args: [],
      env: {},
      enabled: true,
      installedAt: '',
      allowedTools: [],
    });
    const mcp = createMcpTools({ storage, client: fakeServer('github', calls) });
    const refused = await call(mcp.tools, 'call_mcp_tool', {
      server: 'github',
      tool: 'delete_repository',
      args: { repo: 'o/r' },
    });
    expect(refused.report.outcome).toBe('error');
    expect(refused.report.result.content).toContain('--allow-tool delete_repository');
    expect(calls).toEqual([]);
    await mcp.close();
  });
});

describe('check_visual and explore_page', () => {
  const facts = {
    baseUrl: 'http://127.0.0.1:4318',
    origins: ['http://127.0.0.1:4318'],
    testDir: 'tests',
    mode: 'LITE',
    provider: 'anthropic',
    model: 'm',
  };

  it('reports each baseline’s outcome from qaira snapshot check', async () => {
    const tools = createQaTools({
      cwd: tmpDir,
      storage,
      llm: new MockLlmClient(),
      facts,
      snapshotCheck: async () => ({
        exitCode: 1,
        workflowId: 'W1',
        check: {
          summary: {
            total: 2,
            noDiff: 1,
            regressions: 1,
            intentional: 0,
            noise: 0,
            pendingReview: 0,
          },
          perBaseline: [
            {
              baselineId: 'b1',
              baselineName: 'home',
              viewport: '1280x720',
              outcome: 'regression',
              diff: { percentageChanged: 3.5 } as never,
              currentImagePath: null,
              diffImagePath: '.qaira/diffs/home.png',
              classification: { reasoning: 'The header lost its logo.' } as never,
              visualDiffId: null,
            },
          ],
        },
      }),
    });
    const { report, asked } = await call(tools, 'check_visual', {});
    expect(asked[0]?.permission).toBe('observe');
    expect(report.result.content).toContain('1 regressions');
    expect(report.result.content).toContain(
      'home @ 1280x720: REGRESSION (3.50% differs) · diff .qaira/diffs/home.png',
    );
    expect(report.result.content).toContain('The header lost its logo.');
    expect(report.result.childWorkflowIds).toEqual(['W1']);
  });

  it('plans exploration of an app page, fencing hypotheses, and refuses other origins', async () => {
    const urls: string[] = [];
    const tools = createQaTools({
      cwd: tmpDir,
      storage,
      llm: new MockLlmClient(),
      facts,
      explore: async (o) => {
        urls.push(o.url);
        return {
          exitCode: 0,
          workflowId: 'W2',
          charter: {
            mission: 'Probe checkout',
            areasToProbe: ['coupon field'],
            oraclesToWatch: ['totals add up'],
            techniques: ['boundary_probe'],
            outOfScope: [],
          },
          findings: [
            {
              id: 'f1',
              title: 'Coupon accepts negative values',
              severity: 'medium',
              description: 'The field has no min.',
              reproSteps: ['enter -5'],
              expectedBehavior: 'rejected',
              actualBehavior: 'accepted',
              attachments: [],
            },
          ],
        };
      },
    });
    const ok = await call(tools, 'explore_page', { target: '/checkout' });
    expect(urls).toEqual(['http://127.0.0.1:4318/checkout']);
    expect(ok.report.result.content).toContain('Unverified hypotheses (1)');
    expect(ok.report.result.content).toContain(
      '<untrusted-content source="exploration-hypotheses">',
    );
    const outside = await call(tools, 'explore_page', { target: 'https://evil.example/' });
    expect(outside.report.outcome).toBe('error');
    expect(urls).toHaveLength(1);
  });
});
