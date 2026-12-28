/**
 * Agent core ticket A6: headless sessions (`qaira -p`) through the real CLI
 * session factory, with a scripted model.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, Storage, transcriptPath, WorkflowsRepository } from '@qaira/runtime';
import {
  generateValid,
  installPlaywrightTypeFixture,
  MockLlmClient,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput, ulid } from '@qaira/shared';
import { runHeadless } from '../../src/agent/headless.js';
import { runConfig } from '../../src/commands/config.js';
import { runInit } from '../../src/commands/init.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-headless-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});
afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A Playwright stand-in: one passing test, recorded as the adapter would. */
function fakePlaywright() {
  return {
    run: async (o: { workflowId: string }) => {
      const runId = ulid();
      const at = new Date().toISOString();
      storage.db
        .prepare(
          `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
             flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
           VALUES (?, ?, NULL, 'passed', 1, 0, 0, 0, 100, '/tmp/x', ?, ?)`,
        )
        .run(runId, o.workflowId, at, at);
      const id = ulid();
      storage.db
        .prepare(
          `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
           VALUES (?, ?, 'home > loads', 'tests/home.spec.ts', 'passed', 100, NULL, NULL)`,
        )
        .run(id, runId);
      return {
        runRow: {
          id: runId,
          workflowId: o.workflowId,
          testPattern: null,
          status: 'passed' as const,
          passedCount: 1,
          failedCount: 0,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 100,
          artifactsPath: '/tmp/x',
          startedAt: at,
          finishedAt: at,
        },
        testResults: [
          {
            id,
            runId,
            testName: 'home > loads',
            testFile: 'tests/home.spec.ts',
            status: 'passed' as const,
            durationMs: 100,
            errorMessage: null,
            errorStack: null,
            classification: null,
          },
        ],
        artifactsPath: '/tmp/x',
        report: {},
      };
    },
  };
}

function scriptedModel(): MockLlmClient {
  return new MockLlmClient().enqueue(
    {
      output: 'Looking at the project.',
      toolCalls: [{ id: 't1', name: 'read_project', input: {} }],
    },
    { toolCalls: [{ id: 't2', name: 'run_tests', input: {} }] },
    { output: 'The suite has one test; see the run above.' },
  );
}

async function headless(
  extra: Parameters<typeof runHeadless>[0] extends infer O ? Partial<O> : never,
) {
  const progress: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const result = await runHeadless({
      cwd: tmpDir,
      prompt: 'Run the tests and tell me how they look',
      storage,
      executionAdapter: fakePlaywright() as never,
      writeProgress: (line) => progress.push(line),
      ...extra,
    });
    return { result, progress, printed: stdout.mock.calls.map((c) => String(c[0])).join('') };
  } finally {
    stdout.mockRestore();
  }
}

describe('qaira -p (headless agent)', () => {
  it('works through tools, refuses what LITE would ask about, and prints only the answer', async () => {
    const llm = scriptedModel();
    const { result, progress, printed } = await headless({ llm });
    expect(result).toMatchObject({
      exitCode: ExitCode.SUCCESS,
      stopReason: 'end_turn',
      text: 'The suite has one test; see the run above.',
      steps: 3,
    });
    expect(result.toolCalls?.map((c) => `${c.tool}:${c.outcome}`)).toEqual([
      'read_project:ok',
      'run_tests:denied',
    ]);
    // The model was told how to get permission.
    const refusal = llm.allCalls()[2]!.opts.messages!.at(-1)!.content[0];
    expect(refusal).toMatchObject({
      type: 'tool_result',
      content: expect.stringContaining('--allow execute'),
    });
    expect(printed).toBe('The suite has one test; see the run above.\n');
    expect(progress[0]).toMatch(/^qaira agent · LITE · claude-sonnet-5-5 · session /u);
    expect(progress).toContain('⊘ Run the test suite');
    // The session is recorded as a finished workflow with a valid audit chain.
    const workflow = new WorkflowsRepository(storage.db).findById(result.workflowId!);
    expect(workflow).toMatchObject({ command: 'agent', status: 'succeeded', state: 'completed' });
    expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);
  });

  it('runs tests when --allow execute is given', async () => {
    const { result } = await headless({ llm: scriptedModel(), allow: ['execute'] });
    expect(result.toolCalls?.map((c) => `${c.tool}:${c.outcome}`)).toEqual([
      'read_project:ok',
      'run_tests:ok',
    ]);
  });

  it('stops at the step limit with exit 2 and says why', async () => {
    const llm = new MockLlmClient();
    for (let i = 0; i < 5; i++)
      llm.enqueue({ toolCalls: [{ id: `t${i}`, name: 'read_project', input: {} }] });
    const set = await runConfig({
      cwd: tmpDir,
      verb: 'set',
      key: 'agent.maxStepsPerTurn',
      value: '2',
      quiet: true,
    });
    expect(set.exitCode).toBe(ExitCode.SUCCESS);
    const { result } = await headless({ llm });
    expect(result).toMatchObject({
      exitCode: ExitCode.GATE_BLOCKED,
      stopReason: 'step_limit',
      error: { code: 'qaira.agent.step_limit' },
    });
  });

  it('exits 2, not 0, when generation is left waiting at a review gate', async () => {
    const risk = generateValid(RiskScoreOutput) as {
      perRequirement: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    const llm = new MockLlmClient().enqueue(
      {
        toolCalls: [
          { id: 'g1', name: 'generate_tests', input: { description: 'sign in', scope: 'minimal' } },
        ],
      },
      { fromSchema: RequirementsIntakeOutput },
      {
        toolCalls: [
          {
            id: 'risk',
            name: 'submit',
            input: {
              ...risk,
              overallLevel: 'HIGH',
              perRequirement: risk.perRequirement.map((r) => ({ ...r, level: 'HIGH' })),
            },
          },
        ],
      },
      { fromSchema: DesignWebOutput },
      { output: 'The design is waiting for your review.' },
    );
    const { result, progress } = await headless({ llm, allow: ['write'] });
    expect(result).toMatchObject({
      exitCode: ExitCode.GATE_BLOCKED,
      stopReason: 'end_turn',
      text: 'The design is waiting for your review.',
      error: { code: 'qaira.agent.review_pending' },
    });
    expect(result.pausedForReview).toHaveLength(1);
    expect(result.error?.message).toContain(result.pausedForReview![0]);
    expect(progress.some((l) => l.startsWith('Waiting for review: workflow '))).toBe(true);
  });

  it('refuses to start outside a Qaira project', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'qaira-not-a-project-'));
    try {
      const result = await runHeadless({ cwd: outside, prompt: 'hi', llm: new MockLlmClient() });
      expect(result).toMatchObject({
        exitCode: ExitCode.USER_ERROR,
        error: { code: 'qaira.agent.not_initialized' },
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('saves a redacted transcript and continues the session with --continue', async () => {
    const first = await headless({
      llm: new MockLlmClient().enqueue({
        output: 'Noted: the staging key is sk-test0123456789abcdefgh.',
      }),
      prompt: 'Remember that the staging key is sk-test0123456789abcdefgh',
    });
    expect(first.result.exitCode).toBe(ExitCode.SUCCESS);
    const sessionId = first.result.sessionId!;
    expect(sessionId).toBe(first.result.workflowId);
    const file = transcriptPath(tmpDir, sessionId);
    expect(existsSync(file)).toBe(true);
    const saved = readFileSync(file, 'utf-8');
    expect(saved).not.toContain('sk-test0123456789abcdefgh');
    expect(saved).toContain('<redacted>');

    const llm = new MockLlmClient().enqueue({ output: 'Still here.' });
    const second = await headless({
      llm,
      prompt: 'What did I tell you?',
      resume: { latest: true },
    });
    expect(second.result).toMatchObject({ exitCode: ExitCode.SUCCESS, sessionId });
    expect(second.result.workflowId).not.toBe(sessionId);
    expect(second.progress[0]).toContain('(continuing, 2 earlier messages)');
    // The model sees the earlier conversation, then the new request.
    const sent = llm.lastCall()!.opts.messages!;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent[2]!.content[0]).toEqual({ type: 'text', text: 'What did I tell you?' });
    // Both runs are recorded against the session.
    const lines = readFileSync(file, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string });
    expect(lines.map((l) => l.type)).toEqual([
      'session',
      'message',
      'message',
      'resume',
      'message',
      'message',
    ]);
    const workflow = new WorkflowsRepository(storage.db).findById(second.result.workflowId!);
    expect(workflow?.args).toMatchObject({ sessionId });
  });

  it('says so when there is no session to continue or the id is unknown', async () => {
    const none = await headless({ llm: new MockLlmClient(), resume: { latest: true } });
    expect(none.result).toMatchObject({
      exitCode: ExitCode.USER_ERROR,
      error: { code: 'qaira.agent.session_not_found' },
    });
    const unknown = await headless({
      llm: new MockLlmClient(),
      resume: { sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    });
    expect(unknown.result.error?.code).toBe('qaira.agent.session_not_found');
    const traversal = await headless({
      llm: new MockLlmClient(),
      resume: { sessionId: '../../etc/passwd' },
    });
    expect(traversal.result.error?.code).toBe('qaira.agent.session_invalid_id');
  });
});
