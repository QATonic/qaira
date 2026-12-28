import { z } from 'zod';
import { A11yAuditOutput as A11yAuditOutputSchema, type A11yAuditOutput } from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import { untrusted, withUntrustedRule } from '../untrusted.js';

/**
 * Input for the `audit.a11y` skill.
 *
 * The deterministic axe-core scan (run by the runtime's axe-runner
 * subprocess) is the SOURCE OF TRUTH for *what's* wrong. This skill is
 * the TRIAGE layer: it takes axe's raw violations and prioritizes them
 * by real user impact, maps each to a WCAG success criterion, and writes
 * a plain-English remediation. It must NOT invent violations — exactly
 * one triaged issue per axe violation provided.
 *
 * Fields:
 *   url        — the page that was scanned (context only)
 *   wcagLevel  — the conformance target the scan ran against
 *   pageTitle  — optional page title for nicer issue titles
 *   violations — axe-core's raw `violations[]` (the authoritative input)
 */
export const A11yAuditInput = z.object({
  url: z.string().url(),
  wcagLevel: z.enum(['A', 'AA', 'AAA']).default('AA'),
  pageTitle: z.string().optional(),
  findings: z.array(
    z.object({
      // The axe bucket this came from (the source of truth for whether
      // it's a hard defect vs needs-review vs a recommendation).
      kind: z.enum(['violation', 'incomplete', 'best_practice']).default('violation'),
      id: z.string(),
      impact: z.enum(['critical', 'serious', 'moderate', 'minor']).nullable().optional(),
      description: z.string(),
      help: z.string().optional(),
      helpUrl: z.string().optional(),
      tags: z.array(z.string()).default([]),
      nodes: z
        .array(
          z.object({
            html: z.string().optional(),
            target: z.array(z.string()).default([]),
            failureSummary: z.string().optional(),
          }),
        )
        .default([]),
    }),
  ),
});
export type A11yAuditInput = z.infer<typeof A11yAuditInput>;

/** Per-violation HTML budget injected into the prompt. */
export const A11Y_NODE_HTML_MAX_CHARS = 400;

function buildSystemPrompt(projectMemory: string): string {
  return `You are an accessibility (a11y) triage specialist. You are given a list of
findings from axe-core — a deterministic, authoritative rules engine. axe-core
already determined WHAT is wrong. Your job is to TRIAGE, not to detect.

Each finding carries a \`kind\` (its axe bucket). PRESERVE this kind verbatim on the
triaged issue, and let it shape your priority:
- "violation"     — an UNDENIABLE WCAG defect. These break assistive technology and
                    must be fixed. Prioritize on real user impact (often high/critical).
- "incomplete"    — axe could not be CERTAIN; this NEEDS MANUAL REVIEW (e.g. contrast
                    over a background image axe can't sample). Frame the remediation
                    as "verify whether…". Cap priority at 'medium' — it may not be a
                    real defect. Never call an incomplete a confirmed violation.
- "best_practice" — a RECOMMENDATION, not a WCAG break. Low priority. Frame as a
                    suggestion, not a defect.

CRITICAL CONSTRAINT: Do NOT invent, add, merge away, or drop findings. Produce
EXACTLY ONE triaged issue per finding you are given, in the same order. If a finding
is unclear, still triage it — never omit it.

For each finding, produce a triaged issue with:
- kind: copy the finding's kind verbatim ('violation' | 'incomplete' | 'best_practice').
- ruleId: the axe rule id, verbatim.
- axeImpact: axe's own impact ('critical'|'serious'|'moderate'|'minor'); 'unknown' only
  when axe provided none.
- priority: YOUR judgement of real user impact ('low'|'medium'|'high'|'critical'),
  bounded by kind as above (incomplete ≤ medium; best_practice usually low). Weigh
  axeImpact + how many users + whether it blocks a task. Don't just copy axeImpact.
- wcagCriterion: the WCAG 2.1/2.2 success criterion number this maps to (e.g. "1.4.3"
  for contrast, "4.1.2" for name/role/value). Derive from the rule + tags (e.g.
  "wcag143" → "1.4.3"). Omit only for best_practice (no WCAG criterion) or if unmappable.
- title: a short, specific, human-readable headline.
- affectedSelectors: the CSS selectors from the finding's nodes[].target (cap ~10).
- remediation: ONE or TWO concrete sentences a developer can act on (for incomplete,
  phrase as what to manually verify).

Then a summary with: total + priority counts (critical/high/medium/low across ALL
issues) + bucket counts (violations/incomplete/bestPractice). Counts MUST be
internally consistent with your issues array.

Hallucination guardrail: every field traces back to the provided axe data. Do not
speculate about findings axe did not report.

Project context:
${projectMemory}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: A11yAuditInput): string {
  const lines = input.findings.map((v, i) => {
    const nodes = v.nodes
      .slice(0, 5)
      .map((n) => {
        const html = (n.html ?? '').slice(0, A11Y_NODE_HTML_MAX_CHARS);
        const target = n.target.join(' ');
        const summary = (n.failureSummary ?? '').replace(/\s*\n\s*/g, ' ').trim();
        return `    - target: ${target}\n      html: ${html}\n      why: ${summary}`;
      })
      .join('\n');
    return `${i + 1}. [${v.kind}] rule=${v.id} impact=${v.impact ?? '(none)'} tags=[${v.tags.join(', ')}]
   description: ${v.description}
   help: ${v.help ?? ''} (${v.helpUrl ?? ''})
   nodes (${v.nodes.length}, showing up to 5):
${nodes || '    (none)'}`;
  });

  const counts = { violation: 0, incomplete: 0, best_practice: 0 };
  for (const f of input.findings) counts[f.kind] += 1;

  return (
    `Page scanned: ${input.url}
Page title: ${untrusted('page-title', input.pageTitle ?? '(unknown)')}
WCAG conformance target: ${input.wcagLevel}

axe-core reported ${input.findings.length} finding(s) — ${counts.violation} violation(s), ` +
    `${counts.incomplete} needs-review (incomplete), ${counts.best_practice} best-practice.
Triage EACH one, preserving its kind:

${untrusted('axe-findings', lines.join('\n\n'))}

Produce one triaged issue per finding above (same order, same kind), plus the summary.`
  );
}

/**
 * The `audit.a11y` skill — triages deterministic axe-core findings
 * (violations + incomplete + best-practice), preserving each finding's
 * bucket so only real violations gate the build downstream.
 * Confidence:
 *   reported     = output.selfReportedConfidence
 *   oneToOne     = issues.length === findings.length ? 1 : 0.5
 *   kindKept     = bucket counts match the input buckets ? 1 : 0.6
 *   tallyOk      = priority counts match the issues ? 1 : 0.8
 *   wcagMapped   = every VIOLATION carries a wcagCriterion ? 1 : 0.9
 */
export const auditA11ySkill: Skill<A11yAuditInput, A11yAuditOutput> = {
  id: 'audit.a11y',
  phase: 'SPECIALIZED',
  description:
    'Triage axe-core accessibility findings (violations / needs-review / best-practice): prioritize by user impact, map to WCAG, suggest remediation.',
  modelTier: 2,
  inputSchema: A11yAuditInput,
  outputSchema: A11yAuditOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx) => withUntrustedRule(buildSystemPrompt(ctx.projectMemory)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;

    // One triaged issue per axe finding.
    const oneToOne = output.issues.length === ctx.input.findings.length ? 1 : 0.5;

    // The kind buckets must be preserved (only real violations should gate).
    const inputKinds = { violation: 0, incomplete: 0, best_practice: 0 };
    for (const f of ctx.input.findings) inputKinds[f.kind] += 1;
    const outKinds = { violation: 0, incomplete: 0, best_practice: 0 };
    for (const i of output.issues) outKinds[i.kind] += 1;
    const kindKept =
      inputKinds.violation === outKinds.violation &&
      inputKinds.incomplete === outKinds.incomplete &&
      inputKinds.best_practice === outKinds.best_practice
        ? 1
        : 0.6;

    const byPriority = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const issue of output.issues) byPriority[issue.priority] += 1;
    const tallyOk =
      output.summary.total === output.issues.length &&
      output.summary.critical === byPriority.critical &&
      output.summary.high === byPriority.high &&
      output.summary.medium === byPriority.medium &&
      output.summary.low === byPriority.low
        ? 1
        : 0.8;

    // Violations should map to WCAG (incomplete/best-practice may not).
    const violations = output.issues.filter((i) => i.kind === 'violation');
    const wcagMapped =
      violations.length === 0 || violations.every((i) => (i.wcagCriterion ?? '').trim().length > 0)
        ? 1
        : 0.9;

    return Math.max(0, Math.min(1, reported * oneToOne * kindKept * tallyOk * wcagMapped));
  },
};
