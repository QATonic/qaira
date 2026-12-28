/**
 * More agent tools backed by Qaira's commands (design §5.2): `check_visual`
 * (qaira snapshot check) and `explore_page` (qaira explore, charter and
 * hypotheses only). Like the workflow tools, each runs as its own workflow,
 * whose spend the session counts.
 */
import { z } from 'zod';
import {
  appUrl,
  capturePageSnapshot,
  fenceAppContent,
  type AgentTool,
  type LlmClientLike,
  type ProjectFacts,
  type Storage,
} from '@qaira/runtime';
import type { ConfigSelection } from '../config-loader.js';
import { runExplore, type ExploreCommandResult } from '../commands/explore.js';
import { runSnapshotCheck, type SnapshotCheckResult } from '../commands/snapshot.js';

export interface QaToolDeps {
  cwd: string;
  storage: Storage;
  llm: LlmClientLike;
  facts: ProjectFacts;
  configSelection?: ConfigSelection;
  // Test seams.
  snapshotCheck?: typeof runSnapshotCheck;
  explore?: typeof runExplore;
}

const OUTCOME_TEXT: Record<string, string> = {
  no_diff: 'no change',
  regression: 'REGRESSION',
  intentional: 'looks intentional (baseline not updated)',
  noise: 'noise',
  ambiguous: 'unclear, needs review',
  pending_review: 'needs review',
};

/** `check_visual` and `explore_page`. */
export function createQaTools(deps: QaToolDeps): AgentTool[] {
  const common = {
    cwd: deps.cwd,
    storage: deps.storage,
    llm: deps.llm,
    quiet: true,
    ...(deps.configSelection !== undefined ? { configSelection: deps.configSelection } : {}),
  };
  const snapshotCheck = deps.snapshotCheck ?? runSnapshotCheck;
  const explore = deps.explore ?? runExplore;

  const checkVisual: AgentTool<
    { feature?: string | undefined; viewport?: string | undefined },
    SnapshotCheckResult
  > = {
    name: 'check_visual',
    description:
      'Compare the app’s pages with their approved visual baselines (qaira snapshot check): ' +
      'captures each page, diffs it pixel by pixel and classifies real differences. Returns each ' +
      'baseline’s outcome and the diff image paths. Needs baselines (`qaira snapshot capture`). ' +
      'It never updates a baseline; the user accepts changes with `qaira snapshot review`.',
    input: z.object({
      feature: z.string().min(1).optional().describe('Only the baselines of this feature'),
      viewport: z.string().min(1).optional().describe('Only this viewport, e.g. 1280x720'),
    }),
    permission: 'observe',
    timeoutMs: 15 * 60_000,
    summarize: (i) =>
      `Check visual baselines${i.feature !== undefined ? ` for ${i.feature}` : ''}` +
      (i.viewport !== undefined ? ` at ${i.viewport}` : ''),
    run: (i) =>
      snapshotCheck({
        ...common,
        ...(i.feature !== undefined ? { feature: i.feature } : {}),
        ...(i.viewport !== undefined ? { viewport: i.viewport } : {}),
      }),
    present: (r) => {
      if (r.check === undefined) {
        return {
          content: `The visual check did not run (exit ${r.exitCode}): ${r.error?.message ?? 'unknown error'}`,
          isError: true,
          ...childOf(r.workflowId),
        };
      }
      const s = r.check.summary;
      const lines = [
        `Visual check (workflow ${r.workflowId ?? '?'}) · exit ${r.exitCode} · ${s.total} baselines: ` +
          `${s.noDiff} unchanged, ${s.regressions} regressions, ${s.pendingReview} need review, ` +
          `${s.intentional} intentional, ${s.noise} noise`,
      ];
      for (const b of r.check.perBaseline) {
        const pct = b.diff !== null ? ` (${b.diff.percentageChanged.toFixed(2)}% differs)` : '';
        lines.push(
          `- ${b.baselineName} @ ${b.viewport}: ${OUTCOME_TEXT[b.outcome] ?? b.outcome}${pct}` +
            (b.diffImagePath !== null ? ` · diff ${b.diffImagePath}` : '') +
            (b.redirectedTo !== undefined ? ` · redirected to ${b.redirectedTo}` : ''),
        );
        if (b.classification !== null) lines.push(`  ${b.classification.reasoning}`);
        if (b.untrustedReason !== undefined) lines.push(`  Sent to review: ${b.untrustedReason}`);
        if (b.classifyError !== undefined) lines.push(`  Not classified: ${b.classifyError}`);
      }
      return { content: lines.join('\n'), ...childOf(r.workflowId) };
    },
  };

  const explorePage: AgentTool<
    { target: string; focus?: string | undefined },
    ExploreCommandResult
  > = {
    name: 'explore_page',
    description:
      'Plan exploratory testing of one page (qaira explore): captures the page, then returns a ' +
      'charter (mission, areas to probe, oracles, techniques) and hypotheses about possible ' +
      'defects. Hypotheses come from one snapshot and are unverified: check each one (capture_page, ' +
      'http_get, run_tests) before reporting it as a bug. Files nothing.',
    input: z.object({
      target: z.string().min(1).describe('A path on the app ("/checkout") or a full URL on it'),
      focus: z.string().min(1).optional().describe('What to concentrate on, e.g. "payment form"'),
    }),
    permission: 'observe',
    timeoutMs: 10 * 60_000,
    summarize: (i) =>
      `Plan exploration of ${i.target}${i.focus !== undefined ? ` (${i.focus})` : ''}`,
    run: (i, ctx) =>
      explore({
        ...common,
        // The page must be on the app's origin, like every observe tool.
        url: appUrl(i.target, deps.facts).toString(),
        noDefects: true,
        cancelSignal: ctx.signal,
        // A redirect off the app's origin yields no snapshot, like capture_page.
        capturePageSnapshot: (o) =>
          capturePageSnapshot({ ...o, allowedOrigins: deps.facts.origins }),
        ...(i.focus !== undefined ? { focus: i.focus } : {}),
      }),
    present: (r) => {
      if (r.charter === undefined) {
        return {
          content: `Exploration planning failed (exit ${r.exitCode}): ${r.error?.message ?? 'unknown error'}`,
          isError: true,
          ...childOf(r.workflowId),
        };
      }
      const c = r.charter;
      const charter = [
        `Mission: ${c.mission}`,
        `Areas to probe: ${c.areasToProbe.join('; ')}`,
        `Oracles: ${c.oraclesToWatch.join('; ')}`,
        `Techniques: ${c.techniques.join(', ')}`,
        ...(c.outOfScope.length > 0 ? [`Out of scope: ${c.outOfScope.join('; ')}`] : []),
      ].join('\n');
      const findings = (r.findings ?? [])
        .map(
          (f) =>
            `[${f.severity}] ${f.title}\n  ${f.description}\n  Expected: ${f.expectedBehavior}\n` +
            `  Actual (from the snapshot): ${f.actualBehavior}\n  Steps: ${f.reproSteps.join(' → ')}`,
        )
        .join('\n');
      return {
        content:
          `Exploration charter (workflow ${r.workflowId ?? '?'}):\n` +
          // The charter and hypotheses are derived from the page, so they are data.
          fenceAppContent('exploration-charter', charter, 4_000) +
          '\n' +
          (findings.length > 0
            ? `Unverified hypotheses (${r.findings!.length}):\n` +
              fenceAppContent('exploration-hypotheses', findings, 8_000)
            : 'No hypotheses.'),
        ...childOf(r.workflowId),
      };
    },
  };

  return [checkVisual, explorePage] as unknown as AgentTool[];
}

function childOf(workflowId: string | undefined): { childWorkflowIds?: string[] } {
  return workflowId !== undefined ? { childWorkflowIds: [workflowId] } : {};
}
