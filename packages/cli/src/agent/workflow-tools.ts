/**
 * Agent tools that do QA work through Qaira's own commands (design §5.2):
 * `run_tests` (qaira run), `generate_tests` (qaira test) and `heal_test`
 * (qaira fix), called in-process and quietly. Reusing the commands keeps every
 * guarantee they give: verdicts that match Playwright, the validator and the
 * DesignSpec-first pipeline, locator-only healing with re-verification, audit
 * and evidence. Each runs as its own workflow, whose spend the session counts.
 */
import { z } from 'zod';
import {
  fenceAppContent,
  resolveReadablePath,
  type AgentTool,
  type LlmClientLike,
  type PlaywrightSubprocessAdapter,
  type Storage,
} from '@qaira/runtime';
import type { ConfigSelection } from '../config-loader.js';
import { runFix, type FixCommandResult } from '../commands/fix.js';
import { runRun, type RunCommandResult } from '../commands/run.js';
import { runTest, type TestCommandResult } from '../commands/test.js';

export interface WorkflowToolDeps {
  cwd: string;
  storage: Storage;
  llm: LlmClientLike;
  configSelection?: ConfigSelection;
  /** Replaces the Playwright subprocess (tests). */
  executionAdapter?: PlaywrightSubprocessAdapter;
}

const STATUS_GLYPH: Record<string, string> = {
  passed: '✓',
  failed: '✗',
  flaky: '~',
  skipped: '○',
  blocked: '⏸',
};

/**
 * A test file, folder or title pattern. It reaches Playwright's command line,
 * so it may not look like an option (`--output=src` would delete `src/`).
 */
const selector = z
  .string()
  .min(1)
  .max(500)
  .refine((v) => !/^\s*-/u.test(v), 'A pattern cannot start with "-".')
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u001f]/u.test(v), 'A pattern cannot contain control characters.');

/** `run_tests`, `generate_tests` and `heal_test`. */
export function createWorkflowTools(deps: WorkflowToolDeps): AgentTool[] {
  const common = {
    cwd: deps.cwd,
    storage: deps.storage,
    llm: deps.llm,
    quiet: true,
    ...(deps.configSelection !== undefined ? { configSelection: deps.configSelection } : {}),
    ...(deps.executionAdapter !== undefined ? { executionAdapter: deps.executionAdapter } : {}),
  };

  const runTests: AgentTool<{ pattern?: string | undefined }, RunCommandResult> = {
    name: 'run_tests',
    description:
      'Run Playwright tests and return each test’s verdict (from Playwright, never guessed), the ' +
      'first line of each failure and the result ids for read_test_result. Optionally limit to a ' +
      'file, folder or title pattern. Does not classify, heal or file defects: investigate the ' +
      'failures yourself.',
    input: z.object({
      pattern: selector
        .optional()
        .describe('A spec file, folder or test title pattern; omit to run the whole suite'),
    }),
    permission: 'execute',
    timeoutMs: 20 * 60_000,
    summarize: (i) =>
      i.pattern === undefined ? 'Run the test suite' : `Run tests matching ${i.pattern}`,
    run: (i, ctx) =>
      runRun({
        ...common,
        ...(i.pattern !== undefined ? { pattern: i.pattern } : {}),
        noClassify: true,
        noHeal: true,
        noDefect: true,
        cancelSignal: ctx.signal,
      }),
    present: (r) => {
      const lines: string[] = [];
      const results = r.testResults ?? [];
      if (r.error !== undefined && results.length === 0) {
        return {
          content: `The run did not complete (exit ${r.exitCode}): ${r.error.message}`,
          isError: true,
          ...childOf(r.workflowId),
        };
      }
      const count = (s: string): number => results.filter((t) => t.status === s).length;
      lines.push(
        `Run ${r.runId ?? '(no run)'} · exit ${r.exitCode} · ${count('passed')} passed, ` +
          `${count('failed')} failed, ${count('flaky')} flaky, ${count('blocked')} blocked, ` +
          `${count('skipped')} skipped`,
      );
      if (r.error !== undefined) lines.push(`Run problem: ${r.error.message}`);
      for (const t of results) {
        lines.push(`${STATUS_GLYPH[t.status] ?? ' '} ${t.testName} [${t.id}]`);
      }
      const errors = results
        .filter((t) => t.error !== undefined)
        .map((t) => `${t.testName}: ${t.error}`)
        .join('\n');
      if (errors.length > 0) lines.push('', fenceAppContent('test-errors', errors, 6_000));
      return { content: lines.join('\n'), ...childOf(r.workflowId) };
    },
  };

  const generateTests: AgentTool<
    {
      description: string;
      type: 'web' | 'api';
      scope?: 'minimal' | 'standard' | 'exhaustive' | undefined;
      apiSpec?: string | undefined;
    },
    TestCommandResult
  > = {
    name: 'generate_tests',
    description:
      'Generate Playwright tests for a feature through Qaira’s full pipeline: requirements, risk, ' +
      'a DesignSpec of scenarios and oracles, then validated test code grounded on the live pages. ' +
      'Writes the spec files to the test directory. Review gates still apply; if one pauses for ' +
      'review, report it and how to approve it (`qaira review`).',
    input: z.object({
      description: z
        .string()
        .min(3)
        .describe('What to test, in the user’s words, with any explicit cases'),
      type: z.enum(['web', 'api']).default('web'),
      scope: z.enum(['minimal', 'standard', 'exhaustive']).optional(),
      apiSpec: z
        .string()
        .min(1)
        .optional()
        .describe('Project-relative OpenAPI file, for API tests'),
    }),
    permission: 'write',
    timeoutMs: 15 * 60_000,
    summarize: (i) =>
      `Generate ${i.type} tests: ${i.description.slice(0, 80)}` +
      (i.apiSpec !== undefined ? ` (from ${i.apiSpec})` : ''),
    run: (i, ctx) => {
      // The spec is read like any project file: inside the project, never a secret.
      if (i.apiSpec !== undefined) resolveReadablePath(deps.cwd, i.apiSpec);
      return runTest({
        ...common,
        description: i.description,
        testType: i.type,
        nonInteractive: true,
        cancelSignal: ctx.signal,
        ...(i.scope !== undefined ? { scope: i.scope } : {}),
        ...(i.apiSpec !== undefined ? { apiSpec: i.apiSpec } : {}),
      });
    },
    present: (r) => {
      const files = r.filesWritten ?? [];
      if (r.exitCode === 2) {
        return {
          content:
            `Paused for review (workflow ${r.workflowId ?? '?'}): ${r.error?.message ?? 'a review gate is waiting'}. ` +
            'The user approves it with `qaira review`, then the files are written.',
          ...childOf(r.workflowId),
          ...pausedOf(r.workflowId),
        };
      }
      if (r.error !== undefined) {
        return {
          content: `Generation failed (exit ${r.exitCode}, ${r.error.code}): ${r.error.message}`,
          isError: true,
          ...childOf(r.workflowId),
        };
      }
      return {
        content:
          `Generated ${files.length} file(s) (workflow ${r.workflowId ?? '?'}):\n` +
          files.map((f) => `  ${f}`).join('\n') +
          '\nRead them with read_file and run them with run_tests.',
        ...childOf(r.workflowId),
      };
    },
  };

  const healTest: AgentTool<
    { target?: string | undefined; lastFailure?: boolean | undefined },
    FixCommandResult
  > = {
    name: 'heal_test',
    description:
      'Repair a broken locator in a failing test: Qaira proposes a locator-only patch, validates ' +
      'it (assertions and control flow cannot change), applies it and re-runs the test, rolling ' +
      'back if it still fails. Use only for locator failures, never to make a real bug pass.',
    input: z.object({
      target: selector.optional().describe('The failing spec file or test name'),
      lastFailure: z.boolean().optional().describe('Heal the most recent failure'),
    }),
    permission: 'write',
    timeoutMs: 15 * 60_000,
    summarize: (i) =>
      i.target !== undefined ? `Heal the locator in ${i.target}` : 'Heal the most recent failure',
    run: (i, ctx) =>
      runFix({
        ...common,
        auto: true,
        agentSession: ctx.workflowId,
        ...(i.target !== undefined ? { target: i.target } : {}),
        ...(i.lastFailure === true || i.target === undefined ? { lastFailure: true } : {}),
      }),
    present: (r) => {
      if (r.error !== undefined && r.heal === undefined) {
        return {
          content: `No heal (exit ${r.exitCode}, ${r.error.code}): ${r.error.message}`,
          isError: true,
          ...childOf(r.workflowId),
        };
      }
      const lines = [`Heal workflow ${r.workflowId ?? '?'}`];
      if (r.heal !== undefined) {
        const fix = r.heal.fix;
        lines.push(
          fix.fixKind === 'no_fix_found'
            ? `No locator fix found: ${fix.reasoning}`
            : `Proposal: ${fix.oldLocator} → ${fix.newLocator} (${fix.fixKind}, confidence ${fix.confidence.toFixed(2)})`,
        );
      }
      if (r.validation !== undefined) lines.push(`Validation: ${r.validation.status}`);
      if (r.apply !== undefined)
        lines.push(
          `Applied: ${r.apply.applied ? 'yes' : `no (${r.apply.reason ?? 'not applied'})`}`,
        );
      if (r.reverified !== undefined)
        lines.push(`Re-run: ${r.reverified ? 'passed' : 'still failing'}`);
      if (r.rolledBack === true) lines.push('The patch was rolled back.');
      if (r.error !== undefined) lines.push(`Problem: ${r.error.message}`);
      // Exit 2: the patch is queued for `qaira review` (LITE/FULL propose, not apply).
      const paused = r.exitCode === 2 ? pausedOf(r.workflowId) : {};
      return { content: lines.join('\n'), ...childOf(r.workflowId), ...paused };
    },
  };

  return [runTests, generateTests, healTest] as unknown as AgentTool[];
}

function childOf(workflowId: string | undefined): { childWorkflowIds?: string[] } {
  return workflowId !== undefined ? { childWorkflowIds: [workflowId] } : {};
}

/** Marks a result whose workflow waits at a review gate; headless `-p` then exits 2. */
function pausedOf(workflowId: string | undefined): { pausedForReview: string[] } {
  return { pausedForReview: [workflowId ?? 'unknown'] };
}
