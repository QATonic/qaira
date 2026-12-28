/**
 * Per-state handler functions. Extracted from the original monolithic
 * state-handlers.ts (A3 in IMPROVEMENT_PLAN.md). One handler per
 * WorkflowState; the `STATE_HANDLERS` registry in `./index.ts` wires
 * them up.
 *
 * Phases covered, in FSM order:
 *   - Pre-design:  created, requirements_intake, risk_scoring
 *   - Design:      design, design_gate
 *   - Writing:     writing, writing_gate
 *   - Pre-exec:    ready_to_run
 *   - Execution:   running, classifying
 *   - Remediation: healing (W5-T1), defect_triage (W8-T3)
 *   - Terminals:   completed, failed, cancelled
 *
 * `classifying` routes to healing / defect_triage based on the
 * classifier's suggestedAction; both reuse the same runtime helpers as
 * `qaira fix` / `qaira explore`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  checkDefectGrounding,
  deriveClassificationSignals,
  enforceClassificationRules,
  extractPathHints,
  markDefectForReview,
  parseAssertionError,
  ResultClassification,
  testStepsFromSource,
  verifyLocatorsAcrossSnapshots,
  summarizeLocatorProblems,
  type AssertionFacts,
  type HealingEvidenceManifest,
  type RunRow,
  type TestResultRow,
} from '@qaira/shared';
import type { PlaywrightSubprocessAdapter } from '../../execution/playwright-adapter.js';
import type { networkDiffForTest as NetworkDiffForTest } from '../../xray/classify-bridge.js';
import { OrchestratorError } from '../errors.js';
import { applyLocatorFix } from '../../healing/apply-locator-fix.js';
import {
  commitPreparedHealingEvidence,
  completeHealingEvidence,
  discardPreparedHealingEvidence,
  findLatestHealingEvidence,
  findPendingHealingEvidence,
  findPreparedHealingEvidence,
  prepareHealingEvidence,
  recoverPreparedHealingPatch,
  rollbackHealingPatch,
} from '../../healing/evidence-manifest.js';
import { extractLocatorFromError } from '../../healing/extract-locator.js';
import { healSourceFiles, locatorSourceFile } from '../../healing/heal-sources.js';
import { resolveTestFile } from '../../healing/resolve-test-file.js';
import { validateLocatorPatch } from '../../healing/validate-locator-patch.js';
import { createDefectFilingKey, fileDefect } from '../../defects/file-defect.js';
import { RunsRepository } from '../../storage/repositories/runs.js';
import {
  buildAppContext,
  pickDesignSkill,
  pickWriteSkill,
  requireSkill,
  runGateEngine,
  runSkill,
  stringArrayArg,
} from './helpers.js';
import type { Handler, HandlerDeps, HandlerResult, SkillExecution } from './types.js';
import { validateWorkflowGeneration } from '../../generation/prepare.js';
import { generatedSpecFiles, isGeneratedTestFile } from '../../generation/selection.js';
import { healedTestGrep, judgeHealedTest } from '../../healing/verify-target.js';
import { findPageAtFailure } from '../../execution/failure-context.js';
import { captureGroundingPages } from '../../generation/grounding.js';
import { attestRunResults } from '../../audit/results-attestation.js';
import { writeWithRepair } from './write-repair.js';
import { providerUnavailableReason } from '../../llm/provider-errors.js';
import { projectModuleArgs } from '../../validation/paths.js';
import { groundingWarningLines } from './grounding-warnings.js';

/**
 * Shape of the `classify.result` output we key routing + triage on.
 * Mirrors `ResultClassification` in @qaira/shared (kept local + loose
 * to avoid a hard import cycle through the skills package).
 */
interface StoredClassification {
  category?: string;
  confidence?: number;
  reasoning?: string;
  suggestedAction?: string;
}

function readClassification(value: unknown): StoredClassification | null {
  if (!value || typeof value !== 'object') return null;
  // classify.result output is `{ classification: {...}, selfReportedConfidence }`.
  const c = (value as Record<string, unknown>)['classification'];
  if (c && typeof c === 'object') return c as StoredClassification;
  return null;
}

/** A DesignSpec scenario, loosely typed (avoids a skills import cycle). */
interface PriorScenario {
  id: string;
  name: string;
  steps: string[];
  oracle: string;
  requirementIds: string[];
}

/**
 * Find the DesignSpec scenario that produced a given failing test, by
 * matching the test name against the scenario id or name. Returns null for
 * run-only workflows (no design phase in prior) or when no scenario
 * matches — callers fall back to boilerplate.
 */
function findScenarioForTest(
  prior: Record<string, unknown>,
  testName: string,
): PriorScenario | null {
  const designKey = Object.keys(prior).find((k) => k.startsWith('design.'));
  if (designKey === undefined) return null;
  const designOutput = prior[designKey] as { designSpec?: { scenarios?: unknown[] } } | undefined;
  const scenarios = designOutput?.designSpec?.scenarios;
  if (!Array.isArray(scenarios)) return null;
  const candidates = scenarios.filter(
    (s): s is PriorScenario =>
      typeof s === 'object' && s !== null && typeof (s as { id?: unknown }).id === 'string',
  );
  // Test names commonly embed the scenario id ("S1: logs in") or the
  // scenario name verbatim. Prefer an id match, then a name match.
  return (
    candidates.find((s) => testName.includes(s.id)) ??
    candidates.find((s) => s.name.length > 0 && testName.includes(s.name)) ??
    null
  );
}

// ── Pre-design ──────────────────────────────────────────────────────

export const created: Handler = async () => ({ nextState: 'requirements_intake' });

export const requirementsIntake: Handler = async (deps) => {
  const args = deps.args;
  const input: Record<string, unknown> = {
    description: String(args['description'] ?? ''),
    command: deps.workflow.command,
    testType: typeof args['testType'] === 'string' ? args['testType'] : 'web',
  };
  if (typeof args['apiSpec'] === 'string') input['apiSpec'] = args['apiSpec'];
  return runSkill(deps, 'requirements.intake', input, 'risk_scoring');
};

export const riskScoring: Handler = async (deps) => {
  // risk.score consumes the intake output's requirements list and a small
  // projectContext slice (riskHotspots from QAIRA.md, domainSensitivity
  // from config). Both are sourced from workflow.args so the CLI is the
  // single place that pulls them out of QAIRA.md / config.yaml.
  const intake = (deps.prior['requirements.intake'] ?? {}) as Record<string, unknown>;
  const input = {
    requirements: intake['requirements'] ?? [],
    projectContext: {
      riskHotspots: stringArrayArg(deps.args, 'riskHotspots'),
      domainSensitivity:
        typeof deps.args['domainSensitivity'] === 'string'
          ? (deps.args['domainSensitivity'] as 'low' | 'medium' | 'high' | 'regulated')
          : 'medium',
    },
  };
  return runSkill(deps, 'risk.score', input, 'design');
};

// ── Design + writing ────────────────────────────────────────────────

export const design: Handler = async (deps) => {
  const intake = (deps.prior['requirements.intake'] ?? {}) as Record<string, unknown>;
  const risk = deps.prior['risk.score'] ?? null;
  // testType drives which design.* skill is picked. v0.1 wires web + api
  // through the FSM end-to-end. Visual snapshots are produced via
  // `qaira snapshot capture --spec` (which drives design.visual outside
  // the FSM, since visual outputs `{snapshots}` rather than a
  // `designSpec` and there's no visual writer skill in v0.1). Reject
  // testType=visual loudly here rather than letting it silently die at
  // the writing step with a confusing Zod error.
  const testType = typeof deps.args['testType'] === 'string' ? deps.args['testType'] : 'web';
  if (testType === 'visual') {
    throw new OrchestratorError(
      'qaira.orchestrator.testtype_unsupported',
      'testType="visual" is not supported through the test FSM in v0.1 — use `qaira snapshot capture --spec <file>` to produce visual baselines.',
      { workflowId: deps.workflow.id, context: { testType } },
    );
  }
  const skillId = pickDesignSkill(testType);

  // design.api takes a different shape: instead of `appContext` (UI
  // hints) it takes `apiContext` (baseUrl, authScheme, endpoints — all
  // pre-parsed by parseOpenApi at the CLI layer and passed in via
  // workflow.args.apiContext). When testType=api but the CLI didn't
  // populate apiContext, fail fast with a clear code rather than
  // letting Zod surface a hard-to-read schema error.
  if (testType === 'api') {
    const apiContext = deps.args['apiContext'];
    if (!apiContext || typeof apiContext !== 'object') {
      throw new OrchestratorError(
        'qaira.orchestrator.api_context_missing',
        'testType="api" requires `apiContext` in workflow.args (pass --api-spec at the CLI layer).',
        { workflowId: deps.workflow.id },
      );
    }
    const apiInput: Record<string, unknown> = {
      requirements: intake['requirements'] ?? [],
      riskScore: risk,
      featureName: featureNameFor(deps.args, intake),
      apiContext,
      // F4: thread the CLI --scope flag (when set) into the skill
      // input. design.{web,api} default to 'standard' when omitted.
      ...(typeof deps.args['scope'] === 'string' &&
      (deps.args['scope'] === 'minimal' ||
        deps.args['scope'] === 'standard' ||
        deps.args['scope'] === 'exhaustive')
        ? { scope: deps.args['scope'] }
        : {}),
    };
    return runSkill(deps, skillId, apiInput, 'design_gate');
  }

  const input: Record<string, unknown> = {
    requirements: intake['requirements'] ?? [],
    riskScore: risk,
    featureName: featureNameFor(deps.args, intake),
    appContext: buildAppContext(deps.args),
    ...(typeof deps.args['scope'] === 'string' &&
    (deps.args['scope'] === 'minimal' ||
      deps.args['scope'] === 'standard' ||
      deps.args['scope'] === 'exhaustive')
      ? { scope: deps.args['scope'] }
      : {}),
  };
  return runSkill(deps, skillId, input, 'design_gate');
};

/** `qaira test --feature-name` wins over the name requirements.intake detected. */
function featureNameFor(args: Record<string, unknown>, intake: Record<string, unknown>): string {
  if (typeof args['featureName'] === 'string' && args['featureName'].trim().length > 0) {
    return args['featureName'].trim();
  }
  return typeof intake['detectedFeatureName'] === 'string' ? intake['detectedFeatureName'] : '';
}

export const designGate: Handler = async (deps) => {
  // Find the design output that fed the gate (design.web / design.api).
  const designKey = Object.keys(deps.prior).find((k) => k.startsWith('design.'));
  const designOutput = designKey !== undefined ? deps.prior[designKey] : null;
  return runGateEngine({
    deps,
    gateType: 'design_review',
    triggeringSkill: designKey ?? 'design.web',
    phase: 'DESIGN',
    output: designOutput,
    nextStateOnPass: 'writing',
  });
};

export const writing: Handler = async (deps) => {
  // Pull the design output regardless of which design.* skill ran.
  const designKey = Object.keys(deps.prior).find((k) => k.startsWith('design.'));
  const designOutput = (designKey ? deps.prior[designKey] : null) as Record<string, unknown> | null;
  const testType = typeof deps.args['testType'] === 'string' ? deps.args['testType'] : 'web';
  const skillId = pickWriteSkill(testType);

  // write.api takes apiContext (baseUrl + authScheme + optional
  // authConfig) instead of write.web's appContext. testDir defaults
  // to 'tests/api' to keep API specs out of the UI specs folder.
  if (testType === 'api') {
    const apiContextSource = deps.args['apiContext'];
    if (!apiContextSource || typeof apiContextSource !== 'object') {
      throw new OrchestratorError(
        'qaira.orchestrator.api_context_missing',
        'testType="api" requires `apiContext` in workflow.args (pass --api-spec at the CLI layer).',
        { workflowId: deps.workflow.id },
      );
    }
    const ctx = apiContextSource as Record<string, unknown>;
    const apiContext: Record<string, unknown> = {
      baseUrl: typeof ctx['baseUrl'] === 'string' ? ctx['baseUrl'] : '',
      authScheme: typeof ctx['authScheme'] === 'string' ? ctx['authScheme'] : 'none',
    };
    if (ctx['authConfig'] !== undefined) apiContext['authConfig'] = ctx['authConfig'];
    const input: Record<string, unknown> = {
      designSpec: designOutput?.['designSpec'] ?? null,
      apiContext,
      testDir: typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : 'tests/api',
    };
    return writeWithRepair(deps, skillId, input, 'writing_gate');
  }

  const appContext = buildAppContext(deps.args);
  // write.* schemas require framework: 'playwright' literal + pomMode.
  appContext['pomMode'] =
    typeof deps.args['pomMode'] === 'string' &&
    (deps.args['pomMode'] === 'off' ||
      deps.args['pomMode'] === 'auto' ||
      deps.args['pomMode'] === 'on')
      ? deps.args['pomMode']
      : 'auto';
  appContext['framework'] = 'playwright';

  // 0.5 DOM grounding: capture the live page once and thread it into
  // write.web so the writer generates locators against REAL elements
  // (the same headless snapshot heal.locator uses). Gated on a
  // configured baseUrl + an available capture fn, and strictly
  // best-effort — capture failure logs a heal-style skip and falls back
  // to blind generation, never sinking the workflow. Opt out with
  // --no-ground (deps.args.noGround).
  const groundUrl = baseUrlFromArgs(deps.args);
  // Opt out via `qaira test --no-ground` or `testing.groundLocators:
  // false` (the CLI threads the config flag into args.noGround).
  const groundDisabled = deps.args['noGround'] === true;
  const groundTimeoutMs =
    typeof deps.args['groundCaptureTimeoutMs'] === 'number'
      ? deps.args['groundCaptureTimeoutMs']
      : 60_000;
  // Ground on every same-origin page the scenarios reach, not just the start
  // page (defect 17): DesignSpec-mentioned pages first, then links, form
  // actions and inline-script targets, bounded by testing.groundMaxPages and a
  // total budget of testing.groundCaptureTimeoutMs.
  const groundingNotes: string[] = [];
  // Set when no page could be captured; reported, not only audited (live test).
  let groundingSkipped: string | undefined;
  let groundPages: Array<Record<string, unknown> & { url: string }> = [];
  if (!groundDisabled && groundUrl.length > 0 && deps.capturePageSnapshot !== undefined) {
    const cwd = typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd();
    const capture = deps.capturePageSnapshot;
    const maxPages =
      typeof deps.args['groundMaxPages'] === 'number' ? deps.args['groundMaxPages'] : 5;
    // Signed-in grounding: the CLI checked testing.groundStorageState and
    // passes its absolute path; the capture browser starts with it.
    const storageState =
      typeof deps.args['groundStorageState'] === 'string'
        ? deps.args['groundStorageState']
        : undefined;
    const walk = await captureGroundingPages({
      baseUrl: groundUrl,
      hints: extractPathHints(JSON.stringify(designOutput?.['designSpec'] ?? ''), groundUrl),
      capture: (o) => capture(storageState !== undefined ? { ...o, storageState } : o),
      cwd,
      maxPages,
      budgetMs: groundTimeoutMs,
    });
    groundPages = walk.pages;
    if (walk.pages.length > 0) {
      appContext['pageSnapshot'] = walk.pages[0];
      appContext['pageSnapshots'] = walk.pages;
      auditGrounding(deps, 'grounding_captured', {
        url: groundUrl,
        pages: walk.pages.map((p) => p.url),
        ...(walk.failed.length > 0 ? { failed: walk.failed } : {}),
        ...(walk.redirected.length > 0 ? { redirected: walk.redirected } : {}),
        ...(walk.notCaptured.length > 0
          ? { notCaptured: walk.notCaptured, stoppedBy: walk.stoppedBy }
          : {}),
      });
      for (const r of walk.redirected) {
        groundingNotes.push(
          storageState !== undefined
            ? `${r.url} redirected to ${r.to} even with testing.groundStorageState, so it was not grounded; the saved sign-in may have expired.`
            : `${r.url} redirected to ${r.to}; it likely needs a setup step such as signing in, so it was not grounded. To ground signed-in pages, set testing.groundStorageState.`,
        );
      }
      for (const f of walk.failed)
        groundingNotes.push(`${f.url} could not be captured: ${f.reason}`);
      if (walk.notCaptured.length > 0) {
        groundingNotes.push(
          `Stopped at the ${walk.stoppedBy === 'page_limit' ? `page limit (testing.groundMaxPages = ${maxPages})` : `time budget (testing.groundCaptureTimeoutMs = ${groundTimeoutMs})`}; not grounded: ${walk.notCaptured.join(', ')}`,
        );
      }
    } else {
      const reason = walk.failed[0]?.reason;
      groundingSkipped =
        reason !== undefined && reason !== 'capture returned no snapshot'
          ? `page capture failed: ${reason}`
          : 'page capture returned no snapshot';
      auditGrounding(deps, 'grounding_skipped', { reason: groundingSkipped, url: groundUrl });
    }
  }

  const input: Record<string, unknown> = {
    designSpec: designOutput?.['designSpec'] ?? null,
    appContext,
    testDir: typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : 'tests',
  };
  const result = await writeWithRepair(deps, skillId, input, 'writing_gate');

  // 0.5 DOM grounding: when we captured a snapshot, verify the generated
  // locators against the real page and audit any that match zero
  // (broken) or many (ambiguous) elements — the failure mode grounding
  // exists to kill. Records a `write.grounding_warning` audit entry the
  // CLI surfaces; the confidence dent inside write.web already routes a
  // bad suite toward the writing gate. Read-only + best-effort: a
  // verification error must never sink the workflow.
  if (groundPages.length > 0) {
    try {
      const out = result.skillExecution?.output as { files?: unknown } | undefined;
      const files = Array.isArray(out?.files)
        ? (out.files as Array<{ contents?: unknown; kind?: unknown }>)
        : [];
      const specText = files
        .filter((f) => f.kind === 'spec' && typeof f.contents === 'string')
        .map((f) => f.contents as string)
        .join('\n');
      const verification = verifyLocatorsAcrossSnapshots(
        specText,
        groundPages as Array<{ html?: string; accessibilityTree?: unknown }>,
      );
      const warnings: string[] = [];
      if (verification.problems.length > 0) {
        const summary = summarizeLocatorProblems(verification, groundPages.length);
        auditGrounding(deps, 'grounding_warning', {
          problems: summary,
          okCount: verification.okCount,
          uncheckedCount: verification.uncheckedCount,
        });
        // Name the scenario each ungrounded locator belongs to, so the user
        // knows which steps were written without a real element.
        const lines = groundingWarningLines(specText, verification.problems, summary);
        warnings.push(
          `${lines.length} generated locator(s) don't cleanly match any captured page:`,
          ...lines,
        );
      }
      if (warnings.length > 0 || groundingNotes.length > 0) {
        // Say how many locators the check could not judge (CSS, chained…),
        // so "no warnings" is not read as "all verified" (OpenAI live run).
        const unchecked =
          verification.uncheckedCount > 0
            ? ` (${verification.uncheckedCount} locator(s) could not be checked)`
            : '';
        warnings.push(
          `Grounded on ${groundPages.length} page(s)${unchecked}: ${groundPages.map((p) => p.url).join(', ')}`,
          ...groundingNotes.map((n) => `  • ${n}`),
        );
        result.warnings = warnings;
      }
    } catch {
      /* verification is advisory — never fail the workflow over it */
    }
  }
  if (groundingSkipped !== undefined) {
    result.warnings = [
      ...(result.warnings ?? []),
      `Grounding skipped (${groundingSkipped}): locators were written without the live page at ${groundUrl}.`,
    ];
  }

  return result;
};

export const writingGate: Handler = async (deps) => {
  const writeKey = Object.keys(deps.prior).find((k) => k.startsWith('write.'));
  const writeOutput = writeKey !== undefined ? deps.prior[writeKey] : null;
  return runGateEngine({
    deps,
    gateType: 'writing_review',
    triggeringSkill: writeKey ?? 'write.web',
    phase: 'WRITING',
    output: writeOutput,
    nextStateOnPass: 'ready_to_run',
  });
};

// ── Pre-exec ────────────────────────────────────────────────────────

export const readyToRun: Handler = async (deps) => {
  await prepareGeneration(deps, 'generation');
  // --run flag (passed in workflow.args.run) advances to running; otherwise
  // the workflow completes after generation. Phase 5 states (running,
  // classifying, healing, defect_triage) ship in W4 + W5.
  if (deps.args['run'] === true) {
    return { nextState: 'running' };
  }
  return { nextState: 'completed' };
};

// ── Phase 5: execute → classify (W4-T1 + W4-T2 wired by W4-T3) ──────

/** The xray adapter-option shape, as threaded through `args['xray']`. */
type XrayArg = NonNullable<Parameters<PlaywrightSubprocessAdapter['run']>[0]['xray']>;

/** Narrow an untyped `args['xray']` to the adapter's xray option. */
function isXrayArg(v: unknown): v is XrayArg {
  if (v === null || typeof v !== 'object') return false;
  const level = (v as { level?: unknown }).level;
  return level === 'headers' || level === 'summary' || level === 'full' || level === 'off';
}

function executionResultFromRun(
  deps: HandlerDeps,
  runRow: RunRow,
  testResults: TestResultRow[],
  healingReverificationFailed: boolean,
): HandlerResult {
  const replayed = deps.prior['execute.playwright'] as { runId?: string } | undefined;
  if (replayed?.runId === runRow.id) return { nextState: 'classifying' };

  return {
    nextState: 'classifying',
    skillExecution: {
      skillId: 'execute.playwright',
      output: {
        runId: runRow.id,
        runStatus: runRow.status,
        passedCount: runRow.passedCount,
        failedCount: runRow.failedCount,
        flakyCount: runRow.flakyCount,
        skippedCount: runRow.skippedCount,
        durationMs: runRow.durationMs,
        artifactsPath: runRow.artifactsPath,
        testResults,
        healingReverificationFailed,
      },
      cost: { inputTokens: 0, outputTokens: 0, usdCents: 0 },
    },
  };
}

/** Append a durable rerun verdict and perform a digest-guarded rollback on failure. */
function finalizePendingHealingRerun(
  deps: HandlerDeps,
  cwd: string,
  pending: HealingEvidenceManifest,
  runRow: RunRow,
  testResults: readonly TestResultRow[],
): boolean {
  if (deps.storage === undefined) {
    throw new OrchestratorError(
      'HEALING_EVIDENCE_STORAGE_REQUIRED',
      'Healing evidence finalization requires durable storage',
    );
  }

  const rerunStatus = runRow.status === 'running' ? 'errored' : runRow.status;
  let passed: boolean;
  if (pending.testName !== undefined) {
    // Judge the heal on the healed test's own result: other failures in the
    // re-run are unrelated and must not undo a correct heal (defect 13). They
    // still flow on to classification as ordinary failures.
    const judgement = judgeHealedTest(testResults, pending.testName);
    passed = rerunStatus !== 'errored' && judgement.outcome === 'passed';
    auditHeal(deps, passed ? 'heal_verified' : 'heal_verification_failed', {
      testFile: pending.testFile,
      healedTest: pending.testName,
      healedTestOutcome: judgement.outcome,
      unrelatedFailures: judgement.unrelatedFailures.map((r) => r.testName),
    });
  } else {
    // Evidence recorded before the test name was captured: whole-run verdict.
    passed = runRow.failedCount === 0 && rerunStatus !== 'errored' && rerunStatus !== 'failed';
  }
  let verdict:
    | 'verified'
    | 'verification_failed_rolled_back'
    | 'verification_failed_patch_retained';
  let rollbackEvidence: { performed: boolean; restoredFileSha256: string | null };
  if (passed) {
    verdict = 'verified';
    rollbackEvidence = { performed: false, restoredFileSha256: null };
  } else {
    const rollback = rollbackHealingPatch({ projectRoot: cwd, evidence: pending });
    verdict = rollback.performed
      ? 'verification_failed_rolled_back'
      : 'verification_failed_patch_retained';
    rollbackEvidence = rollback.performed
      ? { performed: true, restoredFileSha256: rollback.restoredFileSha256 }
      : { performed: false, restoredFileSha256: null };
    auditHeal(deps, rollback.performed ? 'heal_rolled_back' : 'heal_rollback_rejected', {
      testFile: pending.testFile,
      ...(rollback.performed
        ? { restoredFileSha256: rollback.restoredFileSha256 }
        : { rejectReason: rollback.reason }),
    });
  }
  completeHealingEvidence({
    projectRoot: cwd,
    pending,
    rerun: {
      runId: runRow.id,
      status: rerunStatus,
      passedCount: runRow.passedCount,
      failedCount: runRow.failedCount,
      flakyCount: runRow.flakyCount,
      skippedCount: runRow.skippedCount,
      durationMs: runRow.durationMs,
    },
    verdict,
    rollback: rollbackEvidence,
    storage: deps.storage,
    auditLogger: deps.auditLogger,
  });
  return !passed;
}

/**
 * Whether the recorded execution output for `runId` was already consumed: the
 * workflow left `running` after it was recorded. Mirrors runSkill's rule for
 * durable skill outputs.
 */
function executionConsumed(deps: HandlerDeps, runId: string): boolean {
  const entries = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  let recorded = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const payload = e.payload as Record<string, unknown>;
    if (
      e.event === 'artifact.created' &&
      e.skillId === 'execute.playwright' &&
      payload['kind'] === 'skill_output' &&
      (payload['output'] as { runId?: unknown } | undefined)?.runId === runId
    ) {
      recorded = i;
      break;
    }
  }
  if (recorded < 0) return false;
  return entries
    .slice(recorded + 1)
    .some(
      (e) =>
        e.event === 'workflow.state_changed' &&
        (e.payload as Record<string, unknown>)['from'] === 'running',
    );
}

export const running: Handler = async (deps) => {
  const cwd = typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd();

  // The adapter and orchestrator persist a completed run plus execute.playwright output before the
  // running -> classifying transition. If the process stops in that narrow window, the durable
  // output proves the external execution already completed and must not be launched again.
  const durableExecution = deps.prior['execute.playwright'] as { runId?: unknown } | undefined;
  if (
    typeof durableExecution?.runId === 'string' &&
    deps.storage !== undefined &&
    // A transition out of `running` after that output means it was already
    // used; re-entering `running` then (to re-verify a heal) needs a new run.
    // Without this check the first, failing run was replayed forever
    // (benchmark finding, 2026-10-17).
    !executionConsumed(deps, durableExecution.runId)
  ) {
    const persistedRun = new RunsRepository(deps.storage.db).findById(durableExecution.runId);
    if (
      persistedRun !== null &&
      persistedRun.workflowId === deps.workflow.id &&
      persistedRun.status !== 'running' &&
      persistedRun.finishedAt !== null
    ) {
      return { nextState: 'classifying' };
    }
  }

  // A final evidence record can exist while the workflow row still says `running` if the process
  // stopped after finalization but before the state transition. Replay that durable result instead
  // of launching the external runner a second time.
  if (deps.storage !== undefined) {
    const latest = findLatestHealingEvidence({
      projectRoot: cwd,
      workflowId: deps.workflow.id,
      storage: deps.storage,
    });

    // The adapter commits a completed run before this handler appends the evidence verdict. If the
    // process stops in that interval, consume the post-evidence SQLite run instead of launching a
    // duplicate external rerun.
    if (latest?.verdict === 'pending_reverification') {
      const evidenceCreatedAt = Date.parse(latest.createdAt);
      const persistedRerun = new RunsRepository(deps.storage.db)
        .listByWorkflow(deps.workflow.id)
        .find(
          (run) =>
            run.status !== 'running' &&
            run.finishedAt !== null &&
            Date.parse(run.startedAt) >= evidenceCreatedAt &&
            Date.parse(run.finishedAt) >= evidenceCreatedAt,
        );
      if (persistedRerun !== undefined) {
        const testResults = deps.testResultsRepo.listByRun(persistedRerun.id);
        const healingReverificationFailed = finalizePendingHealingRerun(
          deps,
          cwd,
          latest,
          persistedRerun,
          testResults,
        );
        auditHeal(deps, 'heal_recovery_rerun_finalized', {
          evidenceId: latest.evidenceId,
          runId: persistedRerun.id,
          runStatus: persistedRerun.status,
        });
        return executionResultFromRun(
          deps,
          persistedRerun,
          testResults,
          healingReverificationFailed,
        );
      }
    }
    if (
      latest !== null &&
      latest.verdict !== 'pending_reverification' &&
      latest.verdict !== 'applied_unverified'
    ) {
      const rerun = latest.reruns.at(-1)!;
      auditHeal(deps, 'heal_recovery_finalized', {
        evidenceId: latest.evidenceId,
        runId: rerun.runId,
        verdict: latest.verdict,
      });
      return executionResultFromRun(
        deps,
        {
          id: rerun.runId,
          workflowId: deps.workflow.id,
          testPattern: null,
          status: rerun.status,
          passedCount: rerun.passedCount,
          failedCount: rerun.failedCount,
          flakyCount: rerun.flakyCount,
          skippedCount: rerun.skippedCount,
          durationMs: rerun.durationMs,
          artifactsPath: null,
          startedAt: latest.createdAt,
          finishedAt: latest.createdAt,
        },
        deps.testResultsRepo.listByRun(rerun.runId),
        latest.verdict !== 'verified',
      );
    }
  }

  // Recheck generation output or discover Qaira-authored files from a standalone run before
  // invoking the execution adapter. User-authored files remain Playwright's responsibility.
  if (deps.workflow.command === 'test' || deps.workflow.command === 'run') {
    await prepareGeneration(deps, 'execution');
  }
  // A generation workflow runs exactly the spec files it wrote — never the
  // user's other specs, which an unfiltered run would pick up (defect 11).
  let selection: { files: string[] } | { pattern: string } | Record<string, never> = {};
  if (deps.workflow.command === 'test') {
    const specs = generatedSpecFiles(deps.prior);
    if (specs === null || specs.length === 0) {
      throw new OrchestratorError(
        'qaira.orchestrator.no_generated_specs',
        'This workflow generated no runnable spec files, so there is nothing to run. ' +
          'Use `qaira run` to execute existing tests.',
        { workflowId: deps.workflow.id },
      );
    }
    selection = { files: specs };
  } else if (typeof deps.args['testPattern'] === 'string') {
    selection = { pattern: deps.args['testPattern'] };
  }
  // Drive the Playwright subprocess adapter. The adapter persists its
  // own runs + test_results rows and emits the execution.completed
  // audit event; we just store the result on `prior` so classifying
  // can read failed tests off the persisted rows.
  const adapterOpts: Parameters<typeof deps.executionAdapter.run>[0] = {
    cwd,
    workflowId: deps.workflow.id,
    ...selection,
    ...(Array.isArray(deps.args['executionCommand'])
      ? {
          command: (deps.args['executionCommand'] as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(deps.args['executionExtraArgs'])
      ? {
          extraArgs: (deps.args['executionExtraArgs'] as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          ),
        }
      : {}),
    ...(typeof deps.args['executionTimeoutMs'] === 'number'
      ? { timeoutMs: deps.args['executionTimeoutMs'] }
      : {}),
    ...(deps.skillCtx.cancelSignal !== undefined
      ? { cancelSignal: deps.skillCtx.cancelSignal }
      : {}),
    ...(isXrayArg(deps.args['xray'])
      ? {
          xray: {
            ...deps.args['xray'],
            // Anchor capture's testDir to the same dir healing/writing use.
            ...(typeof deps.args['testDir'] === 'string' ? { testDir: deps.args['testDir'] } : {}),
          },
        }
      : {}),
  };
  const adapterResult = await deps.executionAdapter.run(adapterOpts);
  let healingReverificationFailed = false;

  // A healing re-verification carries an immutable pending evidence record from the prior state.
  // Append the rerun verdict and reverse a failed patch only when its applied digest is unchanged.
  if (deps.storage !== undefined) {
    const pending = findPendingHealingEvidence({
      projectRoot: cwd,
      workflowId: deps.workflow.id,
      storage: deps.storage,
    });
    if (pending !== null) {
      healingReverificationFailed = finalizePendingHealingRerun(
        deps,
        cwd,
        pending,
        adapterResult.runRow,
        adapterResult.testResults,
      );
    }
  }

  // Forward to `classifying` regardless of result status — the
  // classifier handles failures; the handler skips the LLM step when
  // there are no failures, so a green run reaches `completed` with
  // zero LLM calls.
  return {
    nextState: 'classifying',
    skillExecution: {
      skillId: 'execute.playwright',
      output: {
        runId: adapterResult.runRow.id,
        runStatus: adapterResult.runRow.status,
        passedCount: adapterResult.runRow.passedCount,
        failedCount: adapterResult.runRow.failedCount,
        flakyCount: adapterResult.runRow.flakyCount,
        skippedCount: adapterResult.runRow.skippedCount,
        durationMs: adapterResult.runRow.durationMs,
        artifactsPath: adapterResult.runRow.artifactsPath,
        testResults: adapterResult.testResults,
        ...(adapterResult.failurePages !== undefined &&
        Object.keys(adapterResult.failurePages).length > 0
          ? { failurePages: adapterResult.failurePages }
          : {}),
        healingReverificationFailed,
      },
      cost: { inputTokens: 0, outputTokens: 0, usdCents: 0 },
    },
  };
};

async function prepareGeneration(
  deps: HandlerDeps,
  purpose: 'generation' | 'execution',
): Promise<void> {
  await (deps.prepareGeneratedTests ?? validateWorkflowGeneration)({
    workflow: deps.workflow,
    prior: deps.prior,
    auditLogger: deps.auditLogger,
    purpose,
    ...(deps.skillCtx.cancelSignal ? { signal: deps.skillCtx.cancelSignal } : {}),
    ...(deps.storage !== undefined ? { storage: deps.storage } : {}),
    onValidation: (report) => deps.events?.emitGenerationValidated?.(deps.workflow.id, report),
  });
}

/**
 * On a GREEN run with xray on, check each passing test for a backend fail-signal
 * divergence (ERROR_RESPONSE / STATUS_CHANGED on a non-background call). If any,
 * append an `xray.diff` audit event flagged `passWithDivergence` so the CLI can
 * warn and `--xray-strict` can return a distinct exit code. No LLM call.
 */
async function emitPassWithDivergence(
  deps: HandlerDeps,
  testResults: readonly TestResultRow[],
  networkDiffFor: typeof NetworkDiffForTest,
): Promise<void> {
  if (deps.storage === undefined) return;
  const passed = testResults.filter((t) => t.status === 'passed');
  const flagged: Array<{ test: string; summary: string }> = [];
  for (const tr of passed) {
    const diff = networkDiffFor(deps.storage.db, deps.workflow.id, tr.testFile, tr.testName, true);
    if (diff !== null && diff.hasFailSignal) {
      flagged.push({ test: tr.testName, summary: diff.summary });
    }
  }
  if (flagged.length === 0) return;
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: 'EXECUTION',
    skillId: null,
    event: 'xray.diff',
    payload: { passWithDivergence: true, count: flagged.length, flagged },
    actor: 'system',
  });
}

export const classifying: Handler = async (deps) => {
  const exec = deps.prior['execute.playwright'] as
    | {
        testResults?: TestResultRow[];
        healingReverificationFailed?: boolean;
        failurePages?: Record<string, string>;
      }
    | undefined;
  if (!exec || !Array.isArray(exec.testResults)) {
    return { nextState: 'completed' };
  }

  // xray (v0.4): if capture ran, lazy-load the diff bridge so each test's network
  // divergence vs baseline feeds the classifier (→ backend_divergence). Lazy
  // import keeps xray off the cold path.
  const xrayRan = isXrayArg(deps.args['xray']) && deps.storage !== undefined;
  const networkDiffFor = xrayRan ? (await import('../../xray/index.js')).networkDiffForTest : null;

  // The pass-with-divergence check is DETERMINISTIC + free (no LLM), so it runs
  // even under --no-classify: a UI-green run where xray caught a backend
  // divergence still warns (and --xray-strict still flips the exit code). The
  // headline case — page rendered, API 500'd — must not be silenced by
  // --no-classify, which only disables the LLM failure classifier.
  if (networkDiffFor !== null && deps.storage !== undefined) {
    await emitPassWithDivergence(deps, exec.testResults, networkDiffFor);
  }

  // The LLM failure classifier is what --no-classify opts out of.
  if (deps.args['noClassify'] === true) {
    return { nextState: 'completed' };
  }

  const failed = exec.testResults.filter((t) => t.status === 'failed');
  if (failed.length === 0) {
    return { nextState: 'completed' };
  }

  const classifySkill = requireSkill(deps.skills, 'classify.result', deps.workflow.id);
  const classifications: StoredClassification[] = [];
  // Classification rewrites test_results rows, so each write is re-attested
  // to keep `history --verify` able to tell it from tampering (defect 1).
  const attest = (runId: string): void => {
    if (deps.storage === undefined) return;
    attestRunResults({
      db: deps.storage.db,
      auditLogger: deps.auditLogger,
      workflowId: deps.workflow.id,
      runId,
      reason: 'classification',
    });
  };
  let resumedClassification: string | null = null;
  // Identical failures get one model call: the answer for the first is reused
  // for the rest, so the group is labelled consistently (OpenAI live run).
  // The deterministic rules still run per test (flaky needs that test's own
  // history). Not with xray, whose network evidence differs per test.
  const answered = new Map<string, unknown>();
  // Set when the model can't be used for the rest of the run: the cost cap was
  // reached, or the provider is unreachable or failing. The test results stand;
  // remaining failures stay unclassified (V6-05, V6-06).
  let aiStopped: string | undefined;
  const unclassified: string[] = [];

  for (const original of failed) {
    if (aiStopped !== undefined) {
      unclassified.push(original.testName);
      continue;
    }
    const tr = deps.testResultsRepo.findById(original.id) ?? original;
    const existingClassification = readClassification(tr.classification);
    if (existingClassification !== null) {
      classifications.push(existingClassification);
      resumedClassification = tr.runId;
      continue;
    }
    // Forward the error message AND stack (the parser captures both; the
    // classifier's prompt uses stack cues to tell a broken locator from an
    // environmental failure).
    const errorBlock =
      tr.errorMessage !== null
        ? {
            error: {
              message: tr.errorMessage,
              ...(tr.errorStack !== null ? { stack: tr.errorStack } : {}),
            },
          }
        : {};
    // Populate the test's prior runs so the classifier can spot a flaky
    // test (one that flips pass/fail across runs) instead of treating
    // every failure as real. Excludes the current run.
    const appUrl = baseUrlFromArgs(deps.args);
    const historicalRuns = deps.testResultsRepo.historyForTestName(tr.testName, {
      excludeRunId: tr.runId,
      limit: 10,
      ...(appUrl.length > 0 ? { baseUrl: appUrl } : {}),
    });
    // A failed test → UI did NOT pass; the diff still surfaces backend issues
    // that may explain the failure.
    const netDiff =
      networkDiffFor !== null && deps.storage !== undefined
        ? networkDiffFor(deps.storage.db, deps.workflow.id, tr.testFile, tr.testName, false)
        : null;
    const failurePage = exec.failurePages?.[tr.id];
    const classifyInput = {
      testResult: {
        file: tr.testFile,
        name: tr.testName,
        status: tr.status,
        durationMs: tr.durationMs,
        attachments: [] as string[],
        historicalRuns,
        ...errorBlock,
        ...(failurePage !== undefined ? { pageAtFailure: failurePage } : {}),
      },
      ...(netDiff !== null ? { networkDiff: netDiff } : {}),
    };
    const signature = failureSignature(tr);
    const reusable = netDiff === null && !signature.startsWith('row|');
    let modelOutput = reusable ? answered.get(signature) : undefined;
    if (modelOutput === undefined) {
      try {
        modelOutput = (await deps.skillRunner.run(classifySkill, deps.skillCtx, classifyInput))
          .output;
      } catch (err) {
        const capped =
          (err as { code?: unknown }).code === 'qaira.workflow.cost_cap_exceeded'
            ? (err as Error).message.replace(/^qaira\.workflow\.cost_cap_exceeded:\s*/u, '')
            : null;
        const reason = capped ?? providerUnavailableReason(err);
        if (reason === null) throw err;
        aiStopped = capped !== null ? `cost cap reached: ${reason}` : `AI unavailable: ${reason}`;
        unclassified.push(tr.testName);
        continue;
      }
      if (reusable) answered.set(signature, modelOutput);
    }
    const output = applyClassificationRules(deps, tr, classifyInput, modelOutput);
    deps.testResultsRepo.setClassification(tr.id, output);
    attest(tr.runId);
    const c = readClassification(output);
    if (c !== null) classifications.push(c);
  }
  // A crash between a classification write and its attestation leaves the row
  // classified but unattested; resume skips classified rows, so re-attest the
  // run here to cover it.
  if (resumedClassification !== null) attest(resumedClassification);

  if (aiStopped !== undefined) {
    deps.auditLogger.append({
      workflowId: deps.workflow.id,
      phase: 'EXECUTION',
      skillId: 'classify.result',
      event: 'skill.completed',
      payload: { kind: 'classification.stopped', reason: aiStopped, unclassified },
      actor: 'system',
    });
    // Healing and defect filing need the model too; skip them rather than
    // fail the run after its tests have already produced a verdict.
    return {
      nextState: 'completed',
      warnings: [`${aiStopped}. ${unclassified.length} failure(s) not classified.`],
    };
  }

  // Route to the appropriate remediation state based on the classifier's
  // suggestedAction. Healing takes priority over defect filing: a broken
  // locator is fixable in-place, so attempting a heal is strictly better
  // than filing a defect for it. Anything else (flaky, environmental,
  // real_failure with no auto-remedy) → completed; the classification is
  // persisted on the test_results row for the user to inspect.
  //
  // --no-heal / --no-defect (workflow.args) suppress the respective
  // remediation state so `qaira run --no-heal` classifies without
  // touching test files.
  // A failed heal was already rolled back (or deliberately retained because the source changed).
  // Do not immediately propose and apply the same locator again without another independent run.
  const healDisabled = deps.args['noHeal'] === true || exec.healingReverificationFailed === true;
  const defectDisabled = deps.args['noDefect'] === true;
  if (!healDisabled && classifications.some((c) => c.suggestedAction === 'heal_locator')) {
    return { nextState: 'healing' };
  }
  if (!defectDisabled && classifications.some((c) => c.suggestedAction === 'create_defect')) {
    return { nextState: 'defect_triage' };
  }
  return { nextState: 'completed' };
};

/**
 * Enforce the deterministic classification rules (defect 18) on the model's
 * answer: `flaky` needs a pass on record, and a 0-element locator or a value
 * mismatch is a strong signal the answer must agree with. Each override or
 * confidence cut is audited with its reason. Output that isn't a valid
 * classification is returned unchanged.
 */
function applyClassificationRules(
  deps: HandlerDeps,
  tr: TestResultRow,
  input: {
    testResult: {
      status: string;
      historicalRuns: Array<{ status: string }>;
      error?: { message: string; stack?: string };
    };
    networkDiff?: { hasFailSignal: boolean };
  },
  output: unknown,
): unknown {
  const parsed = ResultClassification.safeParse(
    (output as { classification?: unknown } | null)?.classification,
  );
  if (!parsed.success) return output;
  const signals = deriveClassificationSignals({
    status: input.testResult.status,
    error: input.testResult.error,
    historicalRuns: input.testResult.historicalRuns,
    networkDiff: input.networkDiff,
  });
  const { classification, applied } = enforceClassificationRules(parsed.data, signals);
  for (const rule of applied) {
    deps.auditLogger.append({
      workflowId: deps.workflow.id,
      phase: 'EXECUTION',
      skillId: 'classify.result',
      event: 'skill.completed',
      payload: {
        kind: 'classify.rule_applied',
        testResultId: tr.id,
        testName: tr.testName,
        testFile: tr.testFile,
        ...rule,
        signals,
      },
      actor: 'system',
    });
  }
  if (applied.length === 0) return output;
  return { ...(output as Record<string, unknown>), classification };
}

// ── Phase 5b: heal (W5-T1) ──────────────────────────────────────────

/**
 * Resolve the base URL the failing test exercised, for page capture.
 * Sourced from workflow.args.baseUrl (the CLI threads it from
 * .qaira/config.yaml app.baseUrl). Empty string when unset.
 */
function baseUrlFromArgs(args: Record<string, unknown>): string {
  return typeof args['baseUrl'] === 'string' ? args['baseUrl'] : '';
}

/**
 * `healing` — auto-heal a broken locator. Entered from `classifying`
 * when a failure was classified `suggestedAction: 'heal_locator'`.
 *
 * Mirrors the `qaira fix` flow (packages/cli/src/commands/fix.ts) but
 * inside the FSM: capture the page, run heal.locator, and apply the fix
 * when mode/confidence permit. Heals at most one locator per pass (the
 * first heal-flagged failure) — matching `qaira fix`'s single-target
 * model. On any precondition miss (no baseUrl, capture failure, no fix
 * found, low-confidence in a non-TRUST mode) it audits the reason and
 * completes gracefully rather than throwing — a failed heal must not
 * sink the whole workflow. After a successful apply it loops back to
 * `running` to re-verify the fix (bounded by MAX_HEAL_ATTEMPTS; opt out
 * with --no-heal-verify), so the workflow confirms the test now passes
 * rather than leaving that to a manual `qaira run`.
 */
export const healing: Handler = async (deps) => {
  const cwd = typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd();

  // If the process stopped after publishing an evidenced patch but before persisting the
  // healing -> running transition, resume from the durable pending record. Re-running the skill
  // would either duplicate cost or reject the already-applied locator and strand the evidence.
  if (deps.storage !== undefined) {
    const prepared = findPreparedHealingEvidence({
      projectRoot: cwd,
      workflowId: deps.workflow.id,
      storage: deps.storage,
    });
    if (prepared !== null) {
      const recovery = recoverPreparedHealingPatch({ projectRoot: cwd, prepared });
      if (recovery.status === 'rejected') {
        discardPreparedHealingEvidence({ projectRoot: cwd, prepared, storage: deps.storage });
        auditHeal(deps, 'heal_recovery_publication_rejected', {
          evidenceId: prepared.manifest.evidenceId,
          testFile: prepared.manifest.testFile,
          reason: recovery.reason,
        });
        return afterHealing(deps);
      }
      try {
        commitPreparedHealingEvidence({
          projectRoot: cwd,
          prepared,
          storage: deps.storage,
          auditLogger: deps.auditLogger,
        });
      } catch (error) {
        const rollback = rollbackHealingPatch({
          projectRoot: cwd,
          evidence: prepared.manifest,
        });
        discardPreparedHealingEvidence({ projectRoot: cwd, prepared, storage: deps.storage });
        auditHeal(deps, 'heal_recovery_publication_failed', {
          evidenceId: prepared.manifest.evidenceId,
          testFile: prepared.manifest.testFile,
          reason: (error as Error).message,
          rolledBack: rollback.performed,
        });
        return afterHealing(deps);
      }
      auditHeal(deps, 'heal_recovery_publication_committed', {
        evidenceId: prepared.manifest.evidenceId,
        testFile: prepared.manifest.testFile,
        sourceStatus: recovery.status,
      });
      return {
        nextState: prepared.manifest.verdict === 'pending_reverification' ? 'running' : 'completed',
      };
    }

    const latest = findLatestHealingEvidence({
      projectRoot: cwd,
      workflowId: deps.workflow.id,
      storage: deps.storage,
    });
    if (latest?.verdict === 'pending_reverification') {
      auditHeal(deps, 'heal_recovery_resumed', {
        evidenceId: latest.evidenceId,
        testFile: latest.testFile,
      });
      return { nextState: 'running' };
    }
    if (latest?.verdict === 'applied_unverified') {
      auditHeal(deps, 'heal_recovery_completed', {
        evidenceId: latest.evidenceId,
        testFile: latest.testFile,
        verdict: latest.verdict,
      });
      return afterHealing(deps);
    }
  }

  const exec = deps.prior['execute.playwright'] as
    | { testResults?: TestResultRow[]; failurePages?: Record<string, string> }
    | undefined;
  const failed = Array.isArray(exec?.testResults)
    ? exec.testResults.filter((t) => t.status === 'failed')
    : [];

  // Find the first failure the classifier flagged for healing. Re-read
  // the row so we get the classification persisted in `classifying`.
  let target: TestResultRow | null = null;
  for (const tr of failed) {
    const row = deps.testResultsRepo.findById(tr.id) ?? tr;
    const c = readClassification(row.classification);
    if (c?.suggestedAction === 'heal_locator') {
      target = row;
      break;
    }
  }
  if (target === null) {
    auditHeal(deps, 'heal_skipped', { reason: 'no heal_locator-classified failure found' });
    return afterHealing(deps);
  }

  const url = baseUrlFromArgs(deps.args);
  if (url.length === 0 || deps.capturePageSnapshot === undefined) {
    auditHeal(deps, 'heal_skipped', {
      reason:
        url.length === 0
          ? 'no app.baseUrl configured — cannot capture the page to heal against'
          : 'no page-capture function available in this context',
      testFile: target.testFile,
    });
    return afterHealing(deps);
  }

  // Playwright reports the spec path relative to its own testDir
  // (e.g. "login.spec.ts"), but applyLocatorFix resolves against cwd —
  // so resolve to the real on-disk path first, else the patch ENOENTs.
  const testDir = typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : undefined;
  const resolvedTestFile = resolveTestFile(target.testFile, cwd, testDir);
  let snapshot;
  try {
    snapshot = await deps.capturePageSnapshot({ url, cwd });
  } catch (err) {
    auditHeal(deps, 'heal_skipped', {
      reason: `page capture failed: ${(err as Error).message}`,
      testFile: target.testFile,
    });
    return afterHealing(deps);
  }
  if (snapshot === null) {
    auditHeal(deps, 'heal_skipped', {
      reason: 'page capture returned no snapshot',
      testFile: target.testFile,
    });
    return afterHealing(deps);
  }

  const locatorExpr = extractLocatorFromError(target.errorMessage ?? '');
  // The page the test was really on; base_url may be another page, e.g. the
  // login screen in front of it (OpenAI live run).
  const failurePage =
    exec?.failurePages?.[target.id] ?? findPageAtFailure(cwd, target.testName) ?? undefined;
  // A proposed locator may name an element only that page has.
  const pageEvidence = `${snapshot.html ?? ''}\n${failurePage ?? ''}`;
  // The spec and the page objects it imports: the model copies oldLocator from
  // where it is defined, and the patch goes to that file (live test H4).
  const sourceFiles = healSourceFiles(cwd, resolvedTestFile);
  const healInput = {
    testFile: target.testFile,
    failingTest: {
      name: target.testName,
      failingLine: 1,
      locatorExpression: locatorExpr ?? '(unknown)',
      errorMessage: target.errorMessage ?? '(no error message)',
    },
    pageSnapshot: {
      url: snapshot.url,
      html: snapshot.html,
      ...(snapshot.accessibilityTree !== undefined
        ? { accessibilityTree: snapshot.accessibilityTree }
        : {}),
    },
    locatorPreference: stringArrayArgOrDefault(deps.args, 'locatorPreference', [
      'data-testid',
      'role',
      'text',
    ]),
    ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
    ...(failurePage !== undefined ? { pageAtFailure: failurePage } : {}),
  };

  // runSkill records the heal.locator output to prior + audit and runs
  // the pre-flight cost-cap check. nextState here is provisional — we
  // override it below based on the apply decision, so request
  // 'completed' and read the skill output back off prior.
  const healResult = await runSkill(deps, 'heal.locator', healInput, 'completed');
  const heal = healResult.skillExecution?.output as
    | {
        fix?: { oldLocator?: string; newLocator?: string; fixKind?: string; confidence?: number };
        applyRecommendation?: string;
      }
    | undefined;

  const done = (): HandlerResult => afterHealing(deps, healResult.skillExecution);

  const fixKind = heal?.fix?.fixKind;
  // Raw, self-reported confidence from the skill output — kept for audit
  // visibility only. It must NOT drive the auto-apply gate (it bypasses
  // the runner's sanity adjustment).
  const rawConfidence = typeof heal?.fix?.confidence === 'number' ? heal.fix.confidence : 0;
  // The sanity-ADJUSTED confidence the runner computed via confidenceFn.
  // This is what gates the file write. Fall back to the raw value only if
  // the runner didn't surface one (older path / defensive).
  const gateConfidence =
    typeof healResult.skillExecution?.confidence === 'number'
      ? healResult.skillExecution.confidence
      : rawConfidence;
  if (heal?.fix === undefined || fixKind === 'no_fix_found') {
    auditHeal(deps, 'heal_no_fix', {
      testFile: target.testFile,
      testName: target.testName,
      reason: 'heal.locator returned no actionable fix',
    });
    return done();
  }
  // A "fix" that changes nothing is no fix (OpenAI live run).
  if (heal.fix.oldLocator !== undefined && heal.fix.oldLocator === heal.fix.newLocator) {
    auditHeal(deps, 'heal_no_fix', {
      testFile: target.testFile,
      testName: target.testName,
      reason: 'heal.locator proposed the same locator (no change)',
    });
    return done();
  }

  // Apply only when the workflow mode + skill confidence warrant an
  // automatic write. In TRUST mode with a confident auto_apply
  // recommendation we patch the file; otherwise we leave the fix for
  // `qaira fix` / `qaira review` and just record the proposal. This
  // honours CLAUDE.md hard-rule #4 (no surprise file edits).
  const patchFile = locatorSourceFile(sourceFiles, heal.fix.oldLocator ?? '') ?? resolvedTestFile;
  const shouldApply =
    deps.workflow.mode === 'TRUST' &&
    gateConfidence > 0.85 &&
    heal.applyRecommendation === 'auto_apply';
  if (!shouldApply) {
    auditHeal(deps, 'heal_proposed', {
      testFile: target.testFile,
      testName: target.testName,
      specPath: path.relative(cwd, path.resolve(cwd, resolvedTestFile)).split(path.sep).join('/'),
      ...(patchFile !== resolvedTestFile ? { patchFile } : {}),
      oldLocator: heal.fix.oldLocator ?? null,
      newLocator: heal.fix.newLocator ?? null,
      confidence: gateConfidence,
      rawConfidence,
      mode: deps.workflow.mode,
      reason:
        'fix recorded but not auto-applied (requires TRUST mode + adjusted confidence > 0.85)',
    });
    return done();
  }

  // Preview first, validate the exact proposed contents, then publish only if the source has not
  // changed. A crash before publication leaves the file untouched; a crash after publication
  // leaves a patch that already passed the differential compiler/static-policy boundary.
  let applied = false;
  try {
    const preview = applyLocatorFix({
      testFile: patchFile,
      cwd,
      fix: heal.fix as Parameters<typeof applyLocatorFix>[0]['fix'],
      pageSnapshotHtml: pageEvidence,
      workflowId: deps.workflow.id,
      auditLogger: deps.auditLogger,
      dryRun: true,
    });
    if (preview.reason !== null || preview.oldContents === null || preview.newContents === null) {
      auditHeal(deps, 'heal_apply_rejected', {
        testFile: target.testFile,
        rejectReason: preview.reason,
        detail: preview.detail,
      });
    } else {
      const validation = await validateLocatorPatch({
        cwd,
        testDir: testDir ?? 'tests',
        testFile: patchFile,
        beforeContents: preview.oldContents,
        afterContents: preview.newContents,
        ...projectModuleArgs(deps.args),
        ...(deps.skillCtx.cancelSignal ? { signal: deps.skillCtx.cancelSignal } : {}),
      });
      deps.auditLogger.append({
        workflowId: deps.workflow.id,
        phase: 'PREPARATION',
        skillId: 'heal.locator',
        event: 'generation.validated',
        payload: { purpose: 'healing', testFile: target.testFile, report: validation },
        actor: 'system',
      });
      if (validation.status === 'failed') {
        const first = validation.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
        auditHeal(deps, 'heal_apply_rejected', {
          testFile: target.testFile,
          rejectReason: 'semantic_validation_failed',
          detail: first?.message ?? 'healing patch introduced a validation error',
        });
      } else {
        if (deps.storage === undefined) throw new Error('workflow storage is unavailable');
        const willReverify =
          deps.args['noHealVerify'] !== true && healAttempts(deps) + 1 < MAX_HEAL_ATTEMPTS;
        const prepared = prepareHealingEvidence({
          projectRoot: cwd,
          workflowId: deps.workflow.id,
          testFile: patchFile,
          testName: target.testName,
          fix: heal.fix as Parameters<typeof applyLocatorFix>[0]['fix'],
          pageSnapshot: snapshot,
          beforeContents: preview.oldContents,
          afterContents: preview.newContents,
          validation,
          verdict: willReverify ? 'pending_reverification' : 'applied_unverified',
          storage: deps.storage,
          auditLogger: deps.auditLogger,
        });
        try {
          const apply = applyLocatorFix({
            testFile: patchFile,
            cwd,
            fix: heal.fix as Parameters<typeof applyLocatorFix>[0]['fix'],
            pageSnapshotHtml: pageEvidence,
            workflowId: deps.workflow.id,
            auditLogger: deps.auditLogger,
            expectedOldContents: preview.oldContents,
          });
          applied = apply.applied;
          auditHeal(deps, apply.applied ? 'heal_applied' : 'heal_apply_rejected', {
            testFile: target.testFile,
            oldLocator: heal.fix.oldLocator ?? null,
            newLocator: heal.fix.newLocator ?? null,
            ...(apply.applied ? {} : { rejectReason: apply.reason, detail: apply.detail }),
          });
          if (!apply.applied) {
            discardPreparedHealingEvidence({ projectRoot: cwd, prepared, storage: deps.storage });
          } else {
            commitPreparedHealingEvidence({
              projectRoot: cwd,
              prepared,
              storage: deps.storage,
              auditLogger: deps.auditLogger,
            });
          }
        } catch (evidenceError) {
          const absolute = path.isAbsolute(patchFile) ? patchFile : path.resolve(cwd, patchFile);
          writeFileSync(absolute, preview.oldContents, 'utf-8');
          discardPreparedHealingEvidence({ projectRoot: cwd, prepared, storage: deps.storage });
          applied = false;
          auditHeal(deps, 'heal_rolled_back', {
            testFile: target.testFile,
            reason: `evidence transaction failed: ${(evidenceError as Error).message}`,
          });
        }
      }
    }
  } catch (err) {
    auditHeal(deps, 'heal_apply_error', {
      testFile: target.testFile,
      reason: (err as Error).message,
    });
  }

  // Re-verify loop: after a successful apply, re-run the test to confirm
  // the heal worked (healing → running → classifying → …). Opt out with
  // --no-heal-verify. Bounded by MAX_HEAL_ATTEMPTS to stop a heal that
  // keeps "fixing" the same flaky failure from looping forever: once the
  // workflow has applied that many heals, complete instead of re-running.
  const verifyEnabled = deps.args['noHealVerify'] !== true;
  if (applied && verifyEnabled && healAttempts(deps) < MAX_HEAL_ATTEMPTS) {
    auditHeal(deps, 'heal_reverify', { testFile: target.testFile });
    return healResult.skillExecution !== undefined
      ? { nextState: 'running', skillExecution: healResult.skillExecution }
      : { nextState: 'running' };
  }

  return done();
};

/** Hard cap on heal→running re-verify loops per workflow. */
const MAX_HEAL_ATTEMPTS = 2;

/**
 * Count how many locator fixes this workflow has already applied, by
 * tallying `heal.heal_applied` audit entries. Bounds the re-verify loop.
 */
function healAttempts(deps: HandlerDeps): number {
  const rows = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  let n = 0;
  for (const r of rows) {
    const payload = r.payload as Record<string, unknown>;
    if (payload['kind'] === 'heal.heal_applied') n += 1;
  }
  return n;
}

// ── Phase 5c: defect triage (W8-T3) ─────────────────────────────────

/**
 * `defect_triage` — file a defect for failures the classifier flagged
 * `suggestedAction: 'create_defect'`. Entered from `classifying`.
 *
 * Reuses the runtime `defect.create` skill + `fileDefect` filer (the
 * same pair `qaira explore` uses). Target defaults to `stdout` — always
 * safe and MCP-free; github/jira are used only when the CLI supplies a
 * target + mcpClient via workflow.args. Files one defect per flagged
 * failure; a filing error for one is audited and does not abort the rest
 * or the workflow.
 */
export const defectTriage: Handler = async (deps) => {
  const exec = deps.prior['execute.playwright'] as { testResults?: TestResultRow[] } | undefined;
  const failed = Array.isArray(exec?.testResults)
    ? exec.testResults.filter((t) => t.status === 'failed')
    : [];

  // A generation workflow only files defects for tests it wrote. Execution
  // already selects exactly those files; this guards against any regression
  // there ever reporting on the user's own specs (defect 11).
  const generatedSpecs = deps.workflow.command === 'test' ? generatedSpecFiles(deps.prior) : null;
  const testDir = typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : 'tests';

  const targets: TestResultRow[] = [];
  for (const tr of failed) {
    const row = deps.testResultsRepo.findById(tr.id) ?? tr;
    const c = readClassification(row.classification);
    if (c?.suggestedAction !== 'create_defect') continue;
    if (generatedSpecs !== null && !isGeneratedTestFile(row.testFile, generatedSpecs, testDir)) {
      auditDefect(deps, 'defect_skipped_not_generated', {
        testName: row.testName,
        testFile: row.testFile,
        reason: 'failure is in a spec this workflow did not generate',
      });
      continue;
    }
    targets.push(row);
  }
  if (targets.length === 0) {
    auditDefect(deps, 'defect_skipped', { reason: 'no create_defect-classified failure found' });
    return { nextState: 'completed' };
  }

  const target = readDefectTarget(deps.args);
  const defectSkill = requireSkill(deps.skills, 'defect.create', deps.workflow.id);
  let filedCount = 0;
  let lastExecution: SkillExecution | undefined;
  const warnings: string[] = [];

  // One defect per distinct failure: tests that failed the same way are
  // listed on the first one's report instead of filed again (live test: six
  // reports for two root causes).
  const groups = groupBySignature(targets);
  for (const [first, ...rest] of groups) {
    if (rest.length > 0) {
      auditDefect(deps, 'defect_grouped', {
        testName: first!.testName,
        alsoAffects: rest.map((r) => r.testName),
      });
    }
  }

  for (const [tr, ...alsoAffected] of groups as Array<[TestResultRow, ...TestResultRow[]]>) {
    // Filed by an earlier run already (same test, same failure, same
    // tracker): don't open a duplicate, and don't pay for a report.
    const earlier = earlierFiling(deps, tr, target);
    if (earlier !== null) {
      auditDefect(deps, 'defect_already_filed', {
        testFile: tr.testFile,
        testName: tr.testName,
        target: target.integration,
        firstWorkflowId: earlier.workflowId,
        ...(earlier.url !== undefined ? { url: earlier.url } : {}),
        ...(earlier.id !== undefined ? { id: earlier.id } : {}),
        ...(earlier.title !== undefined ? { title: earlier.title } : {}),
      });
      continue;
    }
    // An external tracker only gets a failure that fails again (v0.6 exit
    // gate: no external defect without reproduction or explicit override).
    if (target.integration !== 'stdout') {
      const reproduction = await reproduceBeforeFiling(deps, tr, testDir);
      if (!reproduction.file) {
        auditDefect(deps, 'defect_not_reproduced', {
          testFile: tr.testFile,
          testName: tr.testName,
          target: target.integration,
          error: REPRODUCTION_NOTE[reproduction.outcome],
        });
        warnings.push(
          `Not filed to ${target.integration}: ${tr.testName} ${REPRODUCTION_NOTE[reproduction.outcome]}.`,
        );
        continue;
      }
    }
    const idempotencyKey = createDefectFilingKey({
      workflowId: deps.workflow.id,
      sourceId: tr.id,
      target,
    });
    const classification = readClassification(tr.classification);
    // A test that has never passed has an unverified expectation: its failure
    // may be the test's assumption, not a bug (live test: wrong oracles filed
    // as HIGH "regression" defects). A pass on any environment verifies it;
    // only the flaky rule is scoped to the current app (OpenAI live run).
    const passedBefore = deps.testResultsRepo
      .historyForTestName(tr.testName, { excludeRunId: tr.runId })
      .some((h) => h.status === 'passed' || h.status === 'flaky');
    const severity = severityFromClassification(classification, passedBefore);
    // Plumb the originating scenario's repro steps / requirement ids /
    // expected behaviour from the DesignSpec (when this workflow has one
    // in prior) so the filed defect has real "Steps to Reproduce" instead
    // of empty arrays + boilerplate. Falls back gracefully for run-only
    // workflows that never went through design.
    const scenario = findScenarioForTest(deps.prior, tr.testName);
    const grounded = groundedDefectFacts(deps, tr, scenario);
    const skillInput = {
      source: 'test_failure' as const,
      context: {
        workflowId: deps.workflow.id,
        testFile: tr.testFile,
        testName: tr.testName,
        requirementIds: scenario?.requirementIds ?? [],
        failingError: tr.errorMessage ?? '(no error message)',
        ...grounded,
        severity,
        attachments: [] as string[],
      },
      target: {
        integration: target.integration,
        ...(target.repo !== undefined ? { repo: target.repo } : {}),
        ...(target.project !== undefined ? { project: target.project } : {}),
        labels: [] as string[],
      },
    };

    let defectOutput = findGeneratedDefect(deps, idempotencyKey);
    if (defectOutput === null) {
      try {
        const result = await deps.skillRunner.run(defectSkill, deps.skillCtx, skillInput);
        defectOutput = result.output as {
          defect: { title: string; body: string; labels: string[]; severity: string };
        };
        // Every URL, path, selector and quoted string must trace back to the
        // inputs; otherwise the report is marked for review (defect 19).
        // Checked before the durable record, so a resumed triage files the
        // same marked report.
        const findings = checkDefectGrounding(defectOutput.defect, defectSources(skillInput));
        if (findings.length > 0) {
          defectOutput = {
            ...defectOutput,
            defect: markDefectForReview(defectOutput.defect, findings),
          };
          auditDefect(deps, 'defect_ungrounded', {
            testFile: tr.testFile,
            testName: tr.testName,
            findings,
          });
        }
        // "regression" needs a pass on record; mark a first failure as such.
        if (!passedBefore) {
          defectOutput = {
            ...defectOutput,
            defect: {
              ...defectOutput.defect,
              labels: [
                ...defectOutput.defect.labels.filter((l) => l !== 'regression' && l !== 'new-test'),
                'new-test',
              ],
            },
          };
        }
        if (alsoAffected.length > 0) {
          const list = alsoAffected.map((r) => `- ${r.testName} (${r.testFile})`).join('\n');
          defectOutput = {
            ...defectOutput,
            defect: {
              ...defectOutput.defect,
              body: `${defectOutput.defect.body}\n\n## Also affects\n\nThese tests failed the same way:\n\n${list}`,
            },
          };
        }
        deps.auditLogger.append({
          workflowId: deps.workflow.id,
          phase: defectSkill.phase,
          skillId: 'defect.create',
          event: 'artifact.created',
          payload: {
            kind: 'skill_output',
            skillId: 'defect.create',
            output: defectOutput as Record<string, unknown>,
            confidence: result.confidence,
            durable: true,
            scope: 'defect_triage',
            sourceTestResultId: tr.id,
            idempotencyKey,
          },
          actor: 'system',
        });
      } catch (err) {
        // The cost cap stops the workflow; it is not one defect's failure.
        if ((err as { code?: unknown }).code === 'qaira.workflow.cost_cap_exceeded') throw err;
        auditDefect(deps, 'defect_skill_failed', {
          testFile: tr.testFile,
          reason: (err as Error).message,
        });
        continue;
      }
    }
    lastExecution = {
      skillId: 'defect.create',
      output: defectOutput,
      cost: ZERO_COST,
      persisted: true,
    };

    const filed = await fileDefect({
      defect: defectOutput.defect as Parameters<typeof fileDefect>[0]['defect'],
      target: {
        integration: target.integration,
        ...(target.repo !== undefined ? { repo: target.repo } : {}),
        ...(target.project !== undefined ? { project: target.project } : {}),
      },
      ...(deps.mcpClient !== undefined ? { mcpClient: deps.mcpClient } : {}),
      auditLogger: deps.auditLogger,
      workflowId: deps.workflow.id,
      idempotencyKey,
    });
    if (filed.success) filedCount += 1;
    if (!filed.success) {
      warnings.push(
        `Defect filing failed for ${tr.testFile}: ${filed.error ?? 'unknown external error'}`,
      );
    }
    const filingKind = filed.reconciliationRequired
      ? 'defect_reconciliation_required'
      : filed.recovered
        ? 'defect_recovered'
        : filed.success
          ? 'defect_filed'
          : 'defect_file_failed';
    auditDefect(deps, filingKind, {
      testFile: tr.testFile,
      testName: tr.testName,
      signature: failureSignature(tr),
      targetKey: defectTargetKey(target),
      title: defectOutput.defect.title,
      target: filed.target,
      ...(filed.id !== undefined ? { id: filed.id } : {}),
      ...(filed.url !== undefined ? { url: filed.url } : {}),
      ...(filed.error !== undefined ? { error: filed.error } : {}),
    });
  }

  auditDefect(deps, 'defect_triage_complete', {
    targets: targets.length,
    filed: filedCount,
  });
  const completed = completedWith(lastExecution);
  return warnings.length > 0 ? { ...completed, warnings } : completed;
};

/**
 * The facts a test-failure defect may state (defect 19). Steps come from the
 * failing test's own statements when its spec can be read, else from the
 * DesignSpec scenario. Expected / actual come from the assertion in the
 * error, else the scenario oracle / the error's first line. The classifier's
 * reasoning is model prose, not evidence, so it is not passed on.
 */
function groundedDefectFacts(
  deps: HandlerDeps,
  tr: TestResultRow,
  scenario: PriorScenario | null,
): {
  reproSteps: string[];
  expectedBehavior: string;
  actualBehavior: string;
  testSource?: string;
  assertion?: AssertionFacts;
} {
  const cwd = typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd();
  const testDir = typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : undefined;
  let test: { code: string; steps: string[] } | null = null;
  try {
    const specPath = path.resolve(cwd, resolveTestFile(tr.testFile, cwd, testDir));
    test = testStepsFromSource(readFileSync(specPath, 'utf8'), tr.testName);
  } catch {
    // Spec not readable (moved, deleted): fall back to the DesignSpec steps.
  }
  const assertion = tr.errorMessage !== null ? parseAssertionError(tr.errorMessage) : null;
  const subject = assertion?.locator ?? 'the assertion';
  const firstErrorLine = tr.errorMessage
    ?.split('\n')
    .find((l) => l.trim() !== '')
    ?.trim();
  return {
    reproSteps: test?.steps ?? scenario?.steps ?? [],
    expectedBehavior:
      assertion?.expected !== undefined
        ? `${subject}${assertion.matcher !== undefined ? ` (${assertion.matcher})` : ''}: expected ${assertion.expected}`
        : (scenario?.oracle ?? 'Test passes against the application under test.'),
    actualBehavior:
      assertion?.received !== undefined
        ? `${subject}: received ${assertion.received}`
        : (firstErrorLine ?? 'Test failed.'),
    ...(test !== null ? { testSource: test.code } : {}),
    ...(assertion !== null ? { assertion } : {}),
  };
}

/**
 * How a test failed, as a key shared by failures that failed the same way: the
 * assertion (matcher, locator, expected, received) or, for other errors, the
 * first error line with numbers normalised. A failure with no message is
 * unique to its row.
 */
export function failureSignature(row: TestResultRow): string {
  const message = row.errorMessage ?? '';
  const facts = parseAssertionError(message);
  if (facts !== null && (facts.locator !== undefined || facts.expected !== undefined)) {
    return `assert|${facts.matcher ?? ''}|${facts.locator ?? ''}|${facts.expected ?? ''}|${facts.received ?? ''}`;
  }
  return message.trim() === ''
    ? `row|${row.id}`
    : `error|${(message.trim().split('\n')[0] ?? '').replace(/\d+/g, '#')}`;
}

type ReproductionOutcome =
  | 'reproduced'
  | 'passed'
  | 'failed_differently'
  | 'not_run'
  | 'errored'
  | 'skipped_by_config';

const REPRODUCTION_NOTE: Record<ReproductionOutcome, string> = {
  reproduced: 'failed again on a re-run',
  passed: 'passed when re-run, so it may be flaky; reproduce it before filing',
  failed_differently: 'failed differently when re-run; reproduce it before filing',
  not_run: 'did not run when re-run; reproduce it before filing',
  errored: 'could not be re-run; reproduce it before filing',
  skipped_by_config: 'was not re-run (defects.reproduceBeforeFiling is false)',
};

/**
 * Re-run one failing test (that test alone, no retries) before its defect
 * goes to an external tracker. Filed only when it fails again the same way
 * (same failure signature). `defects.reproduceBeforeFiling: false` is the
 * explicit override; it is audited.
 */
async function reproduceBeforeFiling(
  deps: HandlerDeps,
  tr: TestResultRow,
  testDir: string,
): Promise<{ file: boolean; outcome: ReproductionOutcome }> {
  let outcome: ReproductionOutcome;
  if (deps.args['reproduceDefects'] === false) {
    outcome = 'skipped_by_config';
  } else {
    const cwd = typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd();
    try {
      const rerun = await deps.executionAdapter.run({
        cwd,
        workflowId: deps.workflow.id,
        files: [resolveTestFile(tr.testFile, cwd, testDir)],
        extraArgs: ['--retries=0', '--grep', healedTestGrep(tr.testName)],
        ...(deps.skillCtx.cancelSignal !== undefined
          ? { cancelSignal: deps.skillCtx.cancelSignal }
          : {}),
      });
      const judged = judgeHealedTest(rerun.testResults, tr.testName);
      outcome =
        judged.outcome === 'not_run'
          ? 'not_run'
          : judged.outcome === 'passed'
            ? 'passed'
            : failureSignature(judged.healed!) === failureSignature(tr)
              ? 'reproduced'
              : 'failed_differently';
    } catch {
      outcome = 'errored';
    }
  }
  auditDefect(deps, 'defect_reproduction', {
    testName: tr.testName,
    testFile: tr.testFile,
    outcome,
  });
  return { file: outcome === 'reproduced' || outcome === 'skipped_by_config', outcome };
}

/**
 * Group failures that failed the same way, keeping their order: the same
 * assertion (matcher, locator, expected, received) or, for other errors, the
 * same first error line with numbers normalised. Each group files one defect.
 */
export function groupBySignature(rows: readonly TestResultRow[]): TestResultRow[][] {
  const groups = new Map<string, TestResultRow[]>();
  for (const row of rows) {
    const signature = failureSignature(row);
    const group = groups.get(signature);
    if (group === undefined) groups.set(signature, [row]);
    else group.push(row);
  }
  return [...groups.values()];
}

/** Every string in the defect.create input: the facts a report may draw on. */
function defectSources(input: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(input);
  return out;
}

function findGeneratedDefect(
  deps: HandlerDeps,
  idempotencyKey: string,
): { defect: { title: string; body: string; labels: string[]; severity: string } } | null {
  const entries = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const payload = entry.payload as Record<string, unknown>;
    if (
      entry.event === 'artifact.created' &&
      entry.skillId === 'defect.create' &&
      payload['kind'] === 'skill_output' &&
      payload['scope'] === 'defect_triage' &&
      payload['idempotencyKey'] === idempotencyKey &&
      payload['output'] !== null &&
      typeof payload['output'] === 'object'
    ) {
      return payload['output'] as {
        defect: { title: string; body: string; labels: string[]; severity: string };
      };
    }
  }
  return null;
}

// ── healing / defect_triage support ─────────────────────────────────

const ZERO_COST = { inputTokens: 0, outputTokens: 0, usdCents: 0 };

/**
 * Build a terminal `completed` result, including the skill execution
 * only when one was produced. Keeps the `skillExecution` key absent
 * (rather than `undefined`) to satisfy `exactOptionalPropertyTypes`.
 */
function completedWith(exec: SkillExecution | undefined): HandlerResult {
  return exec !== undefined
    ? { nextState: 'completed', skillExecution: exec }
    : { nextState: 'completed' };
}

/**
 * Leave the healing state. Classification routes to healing first, so without
 * this a run with both a broken locator and a real failure ended after the
 * heal attempt and never filed the real failure (defect 14). Continue to
 * defect triage when this run has create_defect-classified failures, unless
 * --no-defect.
 */
function afterHealing(deps: HandlerDeps, exec?: SkillExecution): HandlerResult {
  const done = completedWith(exec);
  if (deps.args['noDefect'] === true) return done;
  const run = deps.prior['execute.playwright'] as { testResults?: TestResultRow[] } | undefined;
  const hasDefectCandidate = (run?.testResults ?? []).some((tr) => {
    if (tr.status !== 'failed') return false;
    const row = deps.testResultsRepo.findById(tr.id) ?? tr;
    return readClassification(row.classification)?.suggestedAction === 'create_defect';
  });
  return hasDefectCandidate ? { ...done, nextState: 'defect_triage' } : done;
}

/**
 * Audit a healing decision. The audit-event enum is closed (CLAUDE.md
 * hard-rule #2), so — like `fileDefect` does — we map domain outcomes
 * onto the nearest enum member and carry the specifics in `payload.kind`.
 * `applyLocatorFix` already audits the actual file write as
 * `artifact.updated`; these entries record the *decision* (skipped /
 * proposed-not-applied / no-fix) so `qaira history` explains why a heal
 * did or didn't happen.
 */
function auditHeal(deps: HandlerDeps, kind: string, payload: Record<string, unknown>): void {
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: 'SPECIALIZED',
    skillId: 'heal.locator',
    event: 'skill.completed',
    payload: { kind: `heal.${kind}`, ...payload },
    actor: 'system',
  });
}

/**
 * Audit a DOM-grounding decision in the writing phase (0.5). Like
 * `auditHeal`, the audit-event enum is closed (hard-rule #2), so we map
 * onto `skill.completed` and carry the specifics in `payload.kind`.
 * Records whether the live-page snapshot was captured (and fed to
 * write.web) or skipped — so `qaira history` explains why a run did or
 * didn't generate against the real DOM.
 */
function auditGrounding(deps: HandlerDeps, kind: string, payload: Record<string, unknown>): void {
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: 'WRITING',
    skillId: 'write.web',
    // Capturing pages is a tool call made before write.web runs; recording it
    // as skill.completed put a "completed" before the skill's "invoked" (live
    // test). The locator check after writing stays a skill.completed note.
    event: kind === 'grounding_warning' ? 'skill.completed' : 'tool.called',
    payload: { kind: `write.${kind}`, ...payload },
    actor: 'system',
  });
}

/**
 * Audit a defect-triage decision. `fileDefect` audits each individual
 * filing (artifact.created / execution.failed); these entries record the
 * triage-level decisions (skipped / skill-failed / batch summary).
 */
function auditDefect(deps: HandlerDeps, kind: string, payload: Record<string, unknown>): void {
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: 'SPECIALIZED',
    skillId: 'defect.create',
    event: 'skill.completed',
    payload: { kind: `defect_triage.${kind}`, ...payload },
    actor: 'system',
  });
}

function stringArrayArgOrDefault(
  args: Record<string, unknown>,
  key: string,
  fallback: string[],
): string[] {
  const v = args[key];
  if (Array.isArray(v)) {
    const filtered = v.filter((x): x is string => typeof x === 'string');
    if (filtered.length > 0) return filtered;
  }
  return fallback;
}

interface DefectTarget {
  integration: 'github' | 'jira' | 'stdout';
  repo?: string;
  project?: string;
}

/** Which tracker (and repo / project) a defect goes to, for matching earlier filings. */
function defectTargetKey(target: DefectTarget): string {
  return `${target.integration}|${target.repo ?? ''}|${target.project ?? ''}`;
}

/**
 * An earlier workflow's report of this same failure (test name and failure
 * signature) to this same external tracker, or null. stdout is never
 * matched: printing a defect each run is expected. Filings recorded before
 * signatures were stored never match. A closed issue that regresses must be
 * re-filed by hand (maintainer decision, 2026-10-17).
 */
function earlierFiling(
  deps: HandlerDeps,
  tr: TestResultRow,
  target: DefectTarget,
): { workflowId: string; url?: string; id?: string; title?: string } | null {
  if (target.integration === 'stdout' || deps.storage === undefined) return null;
  const signature = failureSignature(tr);
  const targetKey = defectTargetKey(target);
  const rows = deps.storage.db
    .prepare(
      `SELECT workflow_id AS workflowId, payload_json AS payload FROM audit_log
        WHERE skill_id = 'defect.create' AND workflow_id != ?
          AND (payload_json LIKE '%"defect_triage.defect_filed"%'
            OR payload_json LIKE '%"defect_triage.defect_recovered"%')
        ORDER BY id`,
    )
    .all(deps.workflow.id) as Array<{ workflowId: string; payload: string }>;
  for (const row of rows) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p['testName'] !== tr.testName || p['signature'] !== signature) continue;
    if (p['targetKey'] !== targetKey) continue;
    const text = (k: string): string | undefined =>
      typeof p[k] === 'string' && (p[k] as string).length > 0 ? (p[k] as string) : undefined;
    const url = text('url');
    const id = text('id');
    const title = text('title');
    return {
      workflowId: row.workflowId,
      ...(url !== undefined ? { url } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(title !== undefined ? { title } : {}),
    };
  }
  return null;
}

function readDefectTarget(args: Record<string, unknown>): DefectTarget {
  const raw = args['defectTarget'];
  const integration = raw === 'github' || raw === 'jira' || raw === 'stdout' ? raw : 'stdout';
  const target: DefectTarget = { integration };
  if (typeof args['defectRepo'] === 'string') target.repo = args['defectRepo'];
  if (typeof args['defectProject'] === 'string') target.project = args['defectProject'];
  return target;
}

function severityFromClassification(
  c: StoredClassification | null,
  passedBefore: boolean,
): 'low' | 'medium' | 'high' | 'critical' {
  // real_failure of a test that has passed before → high; a test failing on
  // its first runs may encode a wrong expectation, so it starts at medium
  // (live test). The defect.create skill refines the title/body; this is
  // just the seed severity so the filed issue isn't unlabelled.
  if (c?.category === 'real_failure' && passedBefore) return 'high';
  return 'medium';
}

// ── Terminals ──────────────────────────────────────────────────────

export const completed: Handler = async () => ({ nextState: null });
export const failed: Handler = async () => ({ nextState: null });
export const cancelled: Handler = async () => ({ nextState: null });
