import { z } from 'zod';
import {
  ClassifyResultOutput as ClassifyResultOutputSchema,
  deriveClassificationSignals,
  describeClassificationSignals,
  type ClassifyResultOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import { untrusted, withUntrustedRule } from '../untrusted.js';

/**
 * Input schema for the `classify.result` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §9.
 *
 *   testResult:
 *     file, name, status, durationMs (required)
 *     error      — optional Playwright error block (message + stack)
 *     attachments — paths to screenshots/traces (default [])
 *     historicalRuns — last N runs of this test, most recent first
 *                      (default [])
 *   designSpec — optional pointer back to the originating Scenario
 *                (scenarioId + oracle help disambiguate
 *                expectation_outdated vs real_failure)
 */
export const ClassifyResultInput = z.object({
  testResult: z.object({
    file: z.string(),
    name: z.string(),
    status: z.enum(['passed', 'failed', 'flaky', 'skipped', 'blocked']),
    error: z
      .object({
        message: z.string(),
        stack: z.string().optional(),
      })
      .optional(),
    attachments: z.array(z.string()).default([]),
    // Accessibility snapshot of the page the test was on when it failed
    // (Playwright's error-context), when available.
    pageAtFailure: z.string().optional(),
    durationMs: z.number(),
    historicalRuns: z
      .array(
        z.object({
          runId: z.string(),
          status: z.string(),
          timestamp: z.string(),
        }),
      )
      .default([]),
  }),
  designSpec: z
    .object({
      scenarioId: z.string().optional(),
      oracle: z.string().optional(),
    })
    .optional(),
  // xray (v0.4): a compact, deterministic summary of how this test's network
  // traffic diverged from its baseline contract. Present only when xray ran.
  // Lets the classifier reach `backend_divergence` when the UI error (or even a
  // UI pass) is explained by a backend 4xx/5xx / status / shape change.
  networkDiff: z
    .object({
      summary: z.string(), // already truncated ≤~1,500 tokens by the diff engine
      hasFailSignal: z.boolean(),
    })
    .optional(),
});
export type ClassifyResultInput = z.infer<typeof ClassifyResultInput>;

function buildSystemPrompt(projectMemory: string): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §9 with `{project_memory}`
  // substituted.
  return `You are a senior test triage engineer. You classify the cause of a failed Playwright
test based on the error, stack trace, and historical pattern.

Classification rubric:
- real_failure: oracle was violated; app behavior is wrong. Cues: assertion failure
  with semantic error ("expected X to equal Y"), reproducible across runs, screenshot
  shows app in unexpected state.
- flaky: same test alternates pass/fail across runs without code changes.
  Flaky requires at least one pass: a passing retry or a passed/flaky entry in historicalRuns.
  A timeout on its own is not evidence of flakiness; a test that has never passed is
  not flaky.
- environmental: infra-level failure unrelated to code. Cues: network error, port
  collision, DB connection refused, browser launch failed, OOM.
- locator_broken: selector no longer matches anything. Cues: "locator resolved to 0
  elements", "element(s) not found", "Timeout exceeded waiting for locator" with no
  "locator resolved to <element>" line, DOM changed shape.
- expectation_outdated: app intentionally changed but test wasn't updated. Cues:
  app screenshot looks correct/intentional but assertion checks old text/structure.
  Difficult to detect without app context — be cautious here.
- backend_divergence: the UI may look fine but the BACKEND diverged from its known-good
  baseline. Cues: the "Network divergence" section below shows an ERROR_RESPONSE (a
  4xx/5xx or failed request) or STATUS_CHANGED on a call this test made — especially
  when the UI assertions passed. This is the class for "the page rendered but the API
  broke". Prefer this over real_failure when a network fail-signal explains the result.
- unknown: cannot classify with confidence. Default if multiple categories plausible.

The user message lists deterministic signals Qaira computed from the error and the
test's history. Your category must be consistent with them: Qaira overrides a category
that breaks them (for example "flaky" for a test that has never passed) and records why.

Suggested action mapping:
- real_failure → create_defect
- flaky → retry first; if persistent over recent runs, quarantine
- environmental → investigate_env (do not file as defect against the app)
- locator_broken → heal_locator
- expectation_outdated → update_test (but flag for human review)
- backend_divergence → create_defect (cite the offending identity key + diff class)
- unknown → needs_human_review

Project context:
${projectMemory}

Output via the \`submit\` tool.`;
}

function buildUserPrompt(input: ClassifyResultInput): string {
  const tr = input.testResult;
  const errorMessage = tr.error?.message ?? '(none)';
  const errorStack = tr.error?.stack ?? '(none)';
  const attachments = tr.attachments.length === 0 ? '(none)' : tr.attachments.join(', ');
  const historicalJson = JSON.stringify(tr.historicalRuns, null, 2);
  const oracle = input.designSpec?.oracle ?? '(unspecified)';
  const signals = describeClassificationSignals(
    deriveClassificationSignals({
      status: tr.status,
      error: tr.error,
      historicalRuns: tr.historicalRuns,
      networkDiff: input.networkDiff,
    }),
  ).join('\n');
  const networkSection =
    input.networkDiff !== undefined
      ? `\n\nNetwork divergence (vs baseline contract${input.networkDiff.hasFailSignal ? ', FAIL-SIGNAL present' : ''}):\n${untrusted('network-diff', input.networkDiff.summary)}`
      : '';
  return `Test that failed:
File: ${tr.file}
Test: ${tr.name}
Status: ${tr.status}
Duration: ${tr.durationMs} ms

Error message:
${untrusted('error-message', errorMessage)}

Stack trace:
${untrusted('stack-trace', errorStack)}

Attachments: ${attachments}
${tr.pageAtFailure !== undefined ? `\nPage the test was on when it failed (accessibility snapshot) — use it to tell whether the test reached the page it expected:\n${untrusted('page-at-failure', tr.pageAtFailure)}\n` : ''}
Historical runs (most recent first):
${historicalJson}

Oracle (if available): ${oracle}${networkSection}

Deterministic signals (computed by Qaira from the error and history; respect them):
${signals}

Classify this failure.`;
}

/**
 * The `classify.result` skill — verbatim from QAIRA_SkillPromptLibrary.md
 * §9, with the A5 confidence-function signature `(output, ctx)` per
 * Architecture §6.1.
 *
 * Confidence function (faithfully reproduced from §9):
 *   reported = output.selfReportedConfidence
 *   c        = output.classification.confidence
 *   sanity   = (category === 'unknown' && c > 0.5) ? 0.6 : 1
 *   confidence = clamp01(reported * c * sanity)
 *
 * The `unknown` sanity check is the BuildPlan W4-T2 exit criterion: a
 * classifier hedging to "unknown" but claiming >0.5 confidence is
 * incoherent — penalise so the gate engine treats it as low-confidence.
 */
export const classifyResultSkill: Skill<ClassifyResultInput, ClassifyResultOutput> = {
  id: 'classify.result',
  phase: 'EXECUTION',
  description:
    'Classify the cause of a failed Playwright test (real_failure / flaky / locator_broken / environmental / expectation_outdated / unknown).',
  modelTier: 2,
  // Deterministic sampling: the same failure must get the same answer from
  // `qaira run` and `qaira test --run` (defect 18).
  temperature: 0,
  inputSchema: ClassifyResultInput,
  outputSchema: ClassifyResultOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx) => withUntrustedRule(buildSystemPrompt(ctx.projectMemory)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output) => {
    const reported = output.selfReportedConfidence;
    const c = output.classification.confidence;
    const sanity = output.classification.category === 'unknown' && c > 0.5 ? 0.6 : 1;
    return Math.max(0, Math.min(1, reported * c * sanity));
  },
};
