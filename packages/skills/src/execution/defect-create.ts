import { z } from 'zod';
import {
  DefectCreateOutput as DefectCreateOutputSchema,
  type DefectCreateOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import { untrusted, withUntrustedRule } from '../untrusted.js';

/**
 * Input schema for the `defect.create` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §13.
 *
 * Two source kinds:
 *   - "test_failure"        → triggered by classify.result on a real-failure
 *   - "exploratory_finding" → triggered by explore.charter on a flagged
 *                             session note
 *
 * The `target.integration` value drives where the defect ends up:
 *   - "github" / "jira" — filed via MCP (handled by `fileDefect()`,
 *     NOT by the skill itself; the LLM only produces the body)
 *   - "stdout"          — printed to the operator's terminal; no MCP
 */
export const DefectCreateInput = z.object({
  source: z.enum(['test_failure', 'exploratory_finding']),
  context: z.object({
    workflowId: z.string(),
    testFile: z.string().optional(),
    testName: z.string().optional(),
    scenarioId: z.string().optional(),
    requirementIds: z.array(z.string()).default([]),
    failingError: z.string().optional(),
    // Defect 19: the failing test's own code, and what its assertion
    // expected and received (parsed from the error), so the report's steps
    // and expected/actual come from the test instead of imagination.
    testSource: z.string().optional(),
    assertion: z
      .object({
        matcher: z.string().optional(),
        locator: z.string().optional(),
        expected: z.string().optional(),
        received: z.string().optional(),
      })
      .optional(),
    findingDescription: z.string().optional(),
    reproSteps: z.array(z.string()),
    expectedBehavior: z.string(),
    actualBehavior: z.string(),
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    attachments: z.array(z.string()).default([]),
    environment: z
      .object({
        url: z.string().optional(),
        browser: z.string().optional(),
        os: z.string().optional(),
      })
      .optional(),
  }),
  target: z.object({
    integration: z.enum(['github', 'jira', 'stdout']),
    repo: z.string().optional(),
    project: z.string().optional(),
    labels: z.array(z.string()).default([]),
  }),
});
export type DefectCreateInput = z.infer<typeof DefectCreateInput>;

function buildSystemPrompt(projectMemory: string): string {
  // Verbatim from §13 with ${projectMemory} substituted. Filing
  // section is descriptive — the LLM doesn't actually invoke MCP;
  // `fileDefect()` does that AFTER this skill returns.
  return `You are a QA engineer filing a defect. You produce a well-structured defect report
and file it via the configured tool.

Title format:
[<severity>] <one-line summary>
Examples:
  [HIGH] Signup submit button does nothing when password contains a space
  [MEDIUM] Validation error message overlaps with input on mobile

Body format (markdown):
## Summary
<one paragraph>

## Steps to Reproduce
1. ...
2. ...
3. ...

## Expected Behavior
<what should happen>

## Actual Behavior
<what happens>

## Environment
<browser / OS / URL if available>

## Severity
<critical | high | medium | low> — <brief justification>

## Traceability
- Workflow: <workflowId>
- Test: <testFile> · <testName> (if applicable)
- Scenario: <scenarioId> (if applicable)
- Requirements: <requirementIds joined>

## Attachments
<list of attachment paths>

Grounding rule (strict):
- Every fact in Steps to Reproduce, Expected Behavior and Actual Behavior must come from
  the inputs: the test code (context.testSource),
  the assertion's expected and received values (context.assertion),
  the error (context.failingError), the captured page, or the other context fields. Do not add routes, URLs, selectors, credentials, cookies, user
  names, UI text or post-conditions that are not in them.
- Steps to Reproduce: use context.reproSteps in order (they are derived from the test's
  own statements when a test exists). You may reword them, not add to them.
- Expected Behavior is what the assertion expected; Actual Behavior is what it received.
  Do not imagine what a correct app would also do.
- Quote URLs, selectors and UI strings exactly as they appear in the inputs. Qaira checks
  every URL, path, selector and quoted string in your report against the inputs and marks
  the report for review if any is missing.
- Project context is background only (e.g. for severity); it is not a source of facts
  about this failure.

Labels:
- Always include: ["qaira", "auto-filed"]
- Severity label: "severity:<level>"
- Category label if known
- Plus user-provided labels.

Filing:
- The runtime performs the actual filing via MCP after you return —
  produce the title, body, labels, severity, and a placeholder
  filed.{ target, success: true } block. Do NOT make up url/id; the
  runtime will populate those after the MCP call.
- If target.integration is "stdout", set filed.success=true; the
  runtime will print the body to stdout.

Project context:
${projectMemory}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: DefectCreateInput): string {
  const contextJson = JSON.stringify(input.context, null, 2);
  const targetLines = [
    `Target integration: ${input.target.integration}`,
    input.target.repo !== undefined ? `Repo: ${input.target.repo}` : null,
    input.target.project !== undefined ? `Jira project: ${input.target.project}` : null,
    input.target.labels.length > 0 ? `Extra labels: ${input.target.labels.join(', ')}` : null,
  ].filter((l): l is string => l !== null);
  return `Source: ${input.source}

Context:
${untrusted('failure-context', contextJson)}

${targetLines.join('\n')}

Generate the defect record. The runtime will file it after you return.`;
}

/**
 * The required markdown sections the doc §13 calls out for the
 * confidence function. Exported so tests + the runtime's preview
 * surface can reference the canonical list.
 */
export const REQUIRED_DEFECT_BODY_SECTIONS = [
  '## Summary',
  '## Steps to Reproduce',
  '## Expected Behavior',
  '## Actual Behavior',
  '## Severity',
  '## Traceability',
] as const;

/**
 * The `defect.create` skill — verbatim from §13. Confidence function:
 *
 *   reported       = output.selfReportedConfidence
 *   filedOk        = filed.success ? 1 : 0.5
 *   sectionCoverage= |present sections| / |required sections|
 *   confidence     = clamp01(reported * filedOk * sectionCoverage)
 *
 * The LLM never actually calls MCP; `fileDefect()` (in the runtime)
 * is responsible for filing and overwrites filed.{url,id,success,error}
 * post-hoc. The skill's confidence function nonetheless reads filed
 * because it runs after fileDefect has populated the field.
 */
export const defectCreateSkill: Skill<DefectCreateInput, DefectCreateOutput> = {
  id: 'defect.create',
  phase: 'EXECUTION',
  description:
    'Generate a structured defect record (title + markdown body + labels) for the runtime to file via MCP.',
  // Tier 3 (Haiku) per doc — formatting task. v0.1 still routes to
  // Sonnet (DEFAULT_LLM_MODEL); the modelTier is recorded in the
  // audit log so v0.5 routing can swap it without re-tagging.
  modelTier: 3,
  inputSchema: DefectCreateInput,
  outputSchema: DefectCreateOutputSchema,
  // Tools this skill MAY invoke per the doc. The actual MCP call
  // happens in fileDefect() — the allowedTools advert here is so
  // McpClient's enforcement layer recognises the call as permitted.
  allowedTools: ['github:create_issue', 'jira:create_issue'],
  systemPrompt: (ctx) => withUntrustedRule(buildSystemPrompt(ctx.projectMemory)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output) => {
    const reported = output.selfReportedConfidence;
    // NOTE: we deliberately do NOT factor in output.filed.success. The
    // real filing happens in fileDefect() AFTER this skill returns, so
    // output.filed is the model's own (hallucinated) guess, not a real
    // outcome — gating confidence on it was dead/misleading. The command
    // layer tracks the actual filing result.
    const sectionCount = REQUIRED_DEFECT_BODY_SECTIONS.filter((s) =>
      output.defect.body.includes(s),
    ).length;
    const sectionCoverage = sectionCount / REQUIRED_DEFECT_BODY_SECTIONS.length;
    return Math.max(0, Math.min(1, reported * sectionCoverage));
  },
};
