/**
 * Integration: full qaira explore chain end-to-end (W8-T5).
 *
 * Wires up the REAL exploreCharterSkill + REAL defectCreateSkill +
 * REAL fileDefect + REAL Storage + REAL AuditLogger with:
 *   - MockLlmClient (deterministic skill outputs)
 *   - Stub capturePageSnapshot (synthetic HTML)
 *   - Stub McpClient (no real github/jira required)
 *
 * What this proves:
 *   1. `qaira explore` initializes a workflow row + writes
 *      Charter.json + SessionNotes.md to .qaira/specs/<workflow-id>/.
 *   2. --charter-only short-circuits before defect filing.
 *   3. Hypotheses are never filed by default; --file-hypotheses walks each
 *      one through defect.create and prints it to stdout, titled and
 *      labelled as a hypothesis.
 *   4. External targets (github) stay blocked for unverified hypotheses.
 *   5. Elapsed time is measured by the runtime, never taken from the model.
 *   6. The audit chain stays valid end-to-end.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLogger,
  McpClient,
  Storage,
  type McpServerConnection,
  type McpToolResult,
} from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import {
  type DefectCreateOutput,
  type ExploreCharterOutput,
  type McpServerConfig,
} from '@qaira/shared';
import { runExplore } from '../../src/commands/explore.js';
import { runInit } from '../../src/commands/init.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-explore-int-'));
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

const exploreOutputWithFindings: ExploreCharterOutput = {
  charter: {
    mission: 'Probe the staging signup flow for input + auth bugs.',
    areasToProbe: ['email input', 'password input', 'submit button'],
    oraclesToWatch: ['form accepts whitespace', 'submit fires multiple POSTs', 'console errors'],
    techniques: ['input_attack', 'double_click_chaos', 'back_button_torture'],
    outOfScope: [],
  },
  sessionNotes: [
    {
      timestamp: '2026-05-08T10:00:00Z',
      area: 'submit',
      observation: 'Submit triggers double POST',
      isFinding: true,
      findingSeverity: 'high',
      reproSteps: ['Navigate to /signup', 'Double-click submit'],
    },
  ],
  findings: [
    {
      id: 'F1',
      title: 'Submit fires duplicate POST on double-click',
      severity: 'high',
      description:
        'The submit button does not disable on first click; second click fires another POST.',
      reproSteps: ['Navigate to /signup', 'Fill the form', 'Double-click submit'],
      expectedBehavior: 'Only one POST fires',
      actualBehavior: 'Two POSTs fire; second returns 409',
      attachments: [],
    },
  ],
  selfReportedConfidence: 0.82,
};

const exploreOutputCharterOnly: ExploreCharterOutput = {
  ...exploreOutputWithFindings,
  sessionNotes: [],
  findings: [],
};

const sampleDefectOutput: DefectCreateOutput = {
  defect: {
    title: '[HIGH] Submit fires duplicate POST on double-click',
    body: '## Summary\nDouble-click → 2 POSTs.\n\n## Steps to Reproduce\n1. Navigate to /signup\n\n## Expected Behavior\nOne POST.\n\n## Actual Behavior\nTwo POSTs.\n\n## Environment\n(unknown)\n\n## Severity\nhigh — reproducible.\n\n## Traceability\n- Workflow: x\n',
    labels: ['qaira', 'auto-filed', 'severity:high'],
    severity: 'high',
  },
  filed: { target: 'stdout', success: true },
  selfReportedConfidence: 0.85,
};

function llmWithFindings(): MockLlmClient {
  // Two LLM calls expected when findings + filing happen:
  //   1. explore.charter → exploreOutputWithFindings
  //   2. defect.create  → sampleDefectOutput  (1 finding × 1 defect)
  const llm = new MockLlmClient();
  llm.enqueue(
    {
      toolCalls: [{ id: 't_explore', name: 'submit', input: exploreOutputWithFindings }],
    },
    {
      toolCalls: [{ id: 't_defect', name: 'submit', input: sampleDefectOutput }],
    },
  );
  return llm;
}

function llmCharterOnly(): MockLlmClient {
  const llm = new MockLlmClient();
  llm.enqueue({
    toolCalls: [{ id: 't_explore', name: 'submit', input: exploreOutputCharterOnly }],
  });
  return llm;
}

const stubCapturePageSnapshot = async (): Promise<{
  url: string;
  html: string;
  consoleErrors: string[];
}> => ({
  url: 'https://staging.example.com/signup',
  html: '<form><input name="email"/></form>',
  consoleErrors: ['Failed to load resource: 404 /api/v1/csrf-token'],
});

// ── Charter-only path ─────────────────────────────────────────────

describe('runExplore — --charter-only short-circuits before findings', () => {
  it('runs explore.charter, persists Charter.json, exits SUCCESS without filing defects', async () => {
    const restore = quietStdout();
    try {
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        charterOnly: true,
        llm: llmCharterOnly(),
        storage,
        // Charter-only captures the page too (V6-22); never a real browser here.
        capturePageSnapshot: async () => null,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.workflowId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(result.findings).toEqual([]);
      expect(result.defectsFiled).toBe(0);
      // Charter.json is persisted under .qaira/specs/<workflow>/.
      const charterPath = path.join(tmpDir, '.qaira', 'specs', result.workflowId!, 'Charter.json');
      expect(existsSync(charterPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(charterPath, 'utf-8')) as {
        mission: string;
        areasToProbe: string[];
      };
      expect(parsed.mission).toBe(exploreOutputCharterOnly.charter.mission);
      expect(parsed.areasToProbe).toEqual(exploreOutputCharterOnly.charter.areasToProbe);
    } finally {
      restore();
    }
  });

  // V6-22: a charter written from the URL alone is guesswork.
  it('still captures the page once when --charter-only is set', async () => {
    const restore = quietStdout();
    let captureCalls = 0;
    try {
      await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        charterOnly: true,
        llm: llmCharterOnly(),
        storage,
        capturePageSnapshot: async () => {
          captureCalls++;
          return null;
        },
      });
      expect(captureCalls).toBe(1);
    } finally {
      restore();
    }
  });
});

// ── Hypotheses: listed, not filed unless explicitly requested ─────

function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
    chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
    return true;
  });
  return { chunks, restore: () => spy.mockRestore() };
}

function defectCreateEvents(workflowId: string): number {
  const row = storage.db
    .prepare(
      `SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ? AND skill_id = 'defect.create'`,
    )
    .get(workflowId) as { n: number };
  return row.n;
}

describe('runExplore — unverified hypotheses (defect 10)', () => {
  it('with defaults, lists hypotheses honestly and makes zero defect.create calls', async () => {
    const { chunks, restore } = captureStdout();
    try {
      const llm = llmWithFindings();
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        llm,
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.findings?.length).toBe(1);
      expect(result.findingsVerification).toBe('unverified');
      expect(result.defectsFiled).toBe(0);
      expect(llm.callCount()).toBe(1);
      expect(defectCreateEvents(result.workflowId!)).toBe(0);

      const out = chunks.join('');
      expect(out).toContain('Exploration charter and hypotheses');
      expect(out).toContain('No browser session was run');
      expect(out).not.toContain('Session complete');
      expect(out).not.toContain('## Steps to Reproduce');
      expect(out).toContain('--file-hypotheses');

      const notesPath = path.join(tmpDir, '.qaira', 'specs', result.workflowId!, 'SessionNotes.md');
      const md = readFileSync(notesPath, 'utf-8');
      expect(md).toContain('# Exploration charter and hypotheses');
      expect(md).toContain('No browser session was run');
      expect(md).toContain('## Hypotheses (unverified)');
      expect(md).toContain('Submit fires duplicate POST');
      expect(md).not.toContain('## Findings');
    } finally {
      restore();
    }
  });

  it('reports runtime-measured elapsed time and ignores any duration or timestamps from the model', async () => {
    const { chunks, restore } = captureStdout();
    try {
      // The model claims a 2h46m session with a synthesized timeline.
      const invented = {
        ...exploreOutputWithFindings,
        sessionNotes: exploreOutputWithFindings.sessionNotes.map((n) => ({
          ...n,
          timestamp: 't=57s',
        })),
        durationActual: 9999,
      };
      const llm = new MockLlmClient();
      llm.enqueue({ toolCalls: [{ id: 't_explore', name: 'submit', input: invented }] });

      const started = Date.now();
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        llm,
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      const wallSeconds = (Date.now() - started) / 1000;

      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.durationActual).toBeGreaterThanOrEqual(0);
      expect(result.durationActual).toBeLessThanOrEqual(wallSeconds + 0.05);

      const out = chunks.join('');
      expect(out).not.toContain('2h');
      expect(out).not.toContain('46m');

      const md = readFileSync(
        path.join(tmpDir, '.qaira', 'specs', result.workflowId!, 'SessionNotes.md'),
        'utf-8',
      );
      expect(md).not.toContain('t=57s');
      expect(md).not.toContain('Duration (actual)');
      expect(md).toContain('Elapsed (measured by Qaira)');

      const completed = storage.db
        .prepare(
          `SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'workflow.completed'`,
        )
        .get(result.workflowId) as { payload_json: string };
      const payload = JSON.parse(completed.payload_json) as { elapsedMs?: number };
      expect(payload.elapsedMs).toBe(Math.round(result.durationActual! * 1000));
    } finally {
      restore();
    }
  });

  it('--file-hypotheses files each one to stdout, titled and labelled as a hypothesis', async () => {
    const { chunks, restore } = captureStdout();
    try {
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        fileHypotheses: true,
        llm: llmWithFindings(),
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.defectsFiled).toBe(1);
      expect(defectCreateEvents(result.workflowId!)).toBeGreaterThan(0);

      const out = chunks.join('');
      expect(out).toContain('[Hypothesis] [HIGH] Submit fires duplicate POST on double-click');
      expect(out).toMatch(/Labels: .*hypothesis.*unverified/);
    } finally {
      restore();
    }
  });

  it('--no-defects wins over --file-hypotheses', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient();
      llm.enqueue({
        toolCalls: [{ id: 't_explore', name: 'submit', input: exploreOutputWithFindings }],
      });
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        noDefects: true,
        fileHypotheses: true,
        defectTarget: 'stdout',
        llm,
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.findings?.length).toBe(1);
      expect(result.defectsFiled).toBe(0);
      // Only ONE LLM call (explore.charter); no defect.create.
      expect(llm.callCount()).toBe(1);
    } finally {
      restore();
    }
  });

  it('audit chain remains valid after a successful explore + file run', async () => {
    const restore = quietStdout();
    try {
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        defectTarget: 'stdout',
        fileHypotheses: true,
        llm: llmWithFindings(),
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);
    } finally {
      restore();
    }
  });
});

// ── github target via stub McpClient ──────────────────────────────

describe('runExplore — findings + github target via stub MCP', () => {
  function githubStubClient(): McpClient {
    const stub: McpServerConnection = {
      name: 'github',
      async listTools() {
        return [];
      },
      async callTool(): Promise<McpToolResult> {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                id: 7,
                number: 7,
                html_url: 'https://github.com/acme/web-app/issues/7',
              }),
            },
          ],
        };
      },
      async listResources() {
        return [];
      },
      async close() {
        /* noop */
      },
    };
    const cfg: McpServerConfig = {
      name: 'github',
      type: 'stdio',
      command: 'echo',
      args: [],
      env: {},
      enabled: true,
      installedAt: '2026-05-08T00:00:00Z',
    };
    return new McpClient({ servers: [cfg], connectionFactory: async () => stub });
  }

  it('does not file an unverified finding via the github MCP, even with --file-hypotheses', async () => {
    const restore = quietStdout();
    try {
      const result = await runExplore({
        cwd: tmpDir,
        url: 'https://staging.example.com/signup',
        fileHypotheses: true,
        defectTarget: 'github',
        defectRepo: 'acme/web-app',
        mcpClient: githubStubClient(),
        llm: llmWithFindings(),
        storage,
        capturePageSnapshot: stubCapturePageSnapshot,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.findingsVerification).toBe('unverified');
      expect(result.defectsFiled).toBe(0);
      // No defect artifact is created because external filing is blocked before
      // defect.create or the injected MCP client can run.
      const events = storage.db
        .prepare(
          `SELECT event, payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'defect.create' ORDER BY id`,
        )
        .all(result.workflowId) as Array<{ event: string; payload_json: string }>;
      const filed = events.find(
        (e) =>
          e.event === 'artifact.created' &&
          (JSON.parse(e.payload_json) as { kind?: string }).kind === 'defect',
      );
      expect(filed).toBeUndefined();
    } finally {
      restore();
    }
  });
});

// ── Argument validation ──────────────────────────────────────────

describe('runExplore — argument validation', () => {
  it('errors on uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-explore-uninit-'));
    try {
      const result = await runExplore({
        cwd: otherDir,
        url: 'https://x.example.com',
        llm: new MockLlmClient(),
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.explore.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('errors on empty url', async () => {
    const result = await runExplore({
      cwd: tmpDir,
      url: '   ',
      llm: new MockLlmClient(),
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.explore.no_url');
  });

  it('rejects --duration below 60s WITHOUT creating a workflow row', async () => {
    const before = storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as {
      n: number;
    };
    const result = await runExplore({
      cwd: tmpDir,
      url: 'https://x.example.com',
      duration: 30,
      llm: new MockLlmClient(),
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.explore.invalid_duration');
    // No orphaned "running" workflow may be left behind for invalid input.
    const after = storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number };
    expect(after.n).toBe(before.n);
  });

  it('rejects a non-integer --duration', async () => {
    const result = await runExplore({
      cwd: tmpDir,
      url: 'https://x.example.com',
      duration: 90.5,
      llm: new MockLlmClient(),
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.explore.invalid_duration');
  });
});
