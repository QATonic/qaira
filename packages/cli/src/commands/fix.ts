import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyLocatorFix,
  findPageAtFailure,
  AuditLogger,
  capturePageSnapshot as defaultCapturePageSnapshot,
  completeHealingEvidence,
  currentHealProposal,
  extractLocatorFromError,
  healProposal,
  healSourceFiles,
  healSummary,
  locatorSourceFile,
  openReview,
  PageCaptureError,
  PlaywrightSubprocessAdapter,
  recordHealingEvidence,
  recordReviewDecision,
  ReviewRecordsRepository,
  healedTestGrep,
  judgeHealedTest,
  rollbackHealingPatch,
  SkillRunner,
  Storage,
  TestResultsRepository,
  validateLocatorPatch,
  WorkflowsRepository,
  type ApplyLocatorFixResult,
  type HealingEvidenceRecord,
  type HealProposal,
  type LlmClientLike,
  type LocatorPatchValidation,
  type SkillContext,
  costCapGuard,
} from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import {
  type HealLocatorOutput,
  type Mode,
  type ReviewRecord,
  type TestResultRow,
} from '@qaira/shared';
import { healLocatorSkill, type HealLocatorInputType } from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import {
  API_KEY_MISSING,
  capFromConfig,
  keyRejectedError,
  llmKeyCheck,
  resolveLlmClient,
} from '../llm.js';
import { reviewSigner } from '../manifest-seal.js';

/**
 * Snapshot of the page at failure time. Returned by the optional
 * `capturePageSnapshot` dependency. W5-T4 wires up the real Playwright
 * capture; W5-T3 ships a no-op default that surfaces a friendly error,
 * and tests inject a stub that returns synthetic HTML.
 */
export interface PageSnapshot {
  url: string;
  html: string;
  /** Optional accessibility tree if the capture path produced one. */
  accessibilityTree?: unknown;
}

export interface FixCommandOptions {
  /** Project directory; defaults to cwd. */
  cwd?: string;
  /** Test file path or directory; required unless --last-failure. */
  target?: string;
  /** Auto-apply fixes regardless of mode (TRUST behaviour). */
  auto?: boolean;
  /** The agent session that asked for this heal (recorded as the decider). */
  agentSession?: string;
  /** Compute the patch but don't write or audit. */
  dryRun?: boolean;
  /** Use the most recent failed test from the runs table (any file). */
  lastFailure?: boolean;
  /** Pin to a specific scenario id (matches against test_name "S<n>: ..."). */
  scenarioId?: string;
  /** Override mode (defaults to config or LITE). */
  mode?: Mode;
  /**
   * Keep the patch on disk even if the post-apply re-run still fails.
   * Default behaviour rolls the spec back to its pre-patch contents so a
   * heal that didn't work doesn't leave a wrong locator behind. Set this
   * to inspect the failed patch instead.
   */
  keepFailedPatch?: boolean;
  /** NDJSON output. */
  json?: boolean;
  /** Quiet mode. */
  quiet?: boolean;
  /** Inject the LLM client (tests pass MockLlmClient). */
  llm?: LlmClientLike;
  /** Inject Storage (tests pass an in-memory instance). */
  storage?: Storage;
  /** Inject the execution adapter for the re-run step. */
  executionAdapter?: PlaywrightSubprocessAdapter;
  /**
   * Capture the page snapshot at failure time. W5-T4 wires this up to
   * the real Playwright capture; for W5-T3 the default returns null
   * with a helpful message.
   */
  capturePageSnapshot?: (opts: { url: string; cwd: string }) => Promise<PageSnapshot | null>;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
  /**
   * Apply a queued fix approved in `qaira review` (its review record id):
   * the reviewed proposal is applied as is, with no new model call.
   */
  approvedReviewId?: string;
}

export interface FixCommandResult {
  exitCode: ExitCode;
  workflowId?: string;
  /** ULID of the test_results row that was targeted. */
  targetTestResultId?: string;
  /** Output of heal.locator (when reached). */
  heal?: HealLocatorOutput;
  /** Outcome of applyLocatorFix (when applied or attempted). */
  apply?: ApplyLocatorFixResult;
  /** Differential compile/static-policy result for the proposed locator patch. */
  validation?: LocatorPatchValidation;
  /** True when the post-apply re-run passed. */
  reverified?: boolean;
  /** Immutable evidence artifact for the latest healing verdict. */
  healingEvidence?: HealingEvidenceRecord;
  /**
   * True when the patch was rolled back because the re-run still failed
   * (the spec file was restored to its pre-patch contents). False/absent
   * when the patch was kept (either it passed, or --keep-failed-patch).
   */
  rolledBack?: boolean;
  error?: { code: string; message: string; requestId?: string };
}

const GLYPH = {
  ok: '✓',
  failed: '✗',
  blocked: '⏸',
  warn: '⚠',
} as const;

/**
 * Reduce a heal.locator decision to one of three terminal apply
 * actions, given the runtime mode + flags. Centralised so the test
 * suite can assert each branch independently:
 *
 *   --dry-run                                        → 'dry_run'
 *   --auto OR (mode=TRUST && conf>0.85 && skill says auto_apply) → 'apply'
 *   skill applyRecommendation == 'auto_apply' but mode is LITE/FULL
 *     and --auto isn't set                           → 'queue' (exit 2)
 *   anything else                                    → 'queue'
 */
export function decideApplyAction(args: {
  heal: HealLocatorOutput;
  mode: Mode;
  auto: boolean;
  dryRun: boolean;
}): 'dry_run' | 'apply' | 'queue' {
  if (args.dryRun) return 'dry_run';
  if (args.heal.fix.fixKind === 'no_fix_found') return 'queue';
  const conf = args.heal.fix.confidence;
  if (args.auto) return 'apply';
  if (args.mode === 'TRUST' && conf > 0.85 && args.heal.applyRecommendation === 'auto_apply') {
    return 'apply';
  }
  return 'queue';
}

function pickTarget(
  testResultsRepo: TestResultsRepository,
  opts: {
    target: string | undefined;
    lastFailure: boolean;
    scenarioId: string | undefined;
    cwd: string;
    /** Test directories a stored path may be relative to. */
    testDirs: readonly string[];
  },
): { row: TestResultRow | null; reason: string | null } {
  if (opts.lastFailure) {
    const row = testResultsRepo.mostRecentFailed();
    return row !== null
      ? { row, reason: null }
      : { row: null, reason: 'no failed tests recorded — run `qaira run` first.' };
  }
  if (opts.target === undefined) {
    return {
      row: null,
      reason: 'must pass a test file path or --last-failure.',
    };
  }
  // Normalise the target relative to cwd so a row stored as
  // "tests/auth/x.spec.ts" matches whether the user passed a relative or
  // absolute path.
  const abs = path.isAbsolute(opts.target) ? opts.target : path.resolve(opts.cwd, opts.target);
  const rel = path.relative(opts.cwd, abs).split(path.sep).join('/');
  // A test name is not a target (OpenAI live run: it was told to `qaira run`
  // the name, which cannot work).
  if (!existsSync(abs) && !/\.(spec|test)\.[cm]?[jt]sx?$/u.test(opts.target)) {
    return {
      row: null,
      reason:
        `"${opts.target}" is not a spec file. Pass the spec path, and the test with ` +
        '--scenario (e.g. `qaira fix tests/auth.spec.ts --scenario "logs in"`), or use --last-failure.',
    };
  }
  // Playwright reports (and Qaira stores) spec paths relative to its testDir,
  // while `run` prints project-relative paths in its `qaira fix …` hint (live
  // test H4): also try the target with a test-directory prefix removed.
  const candidates = [
    rel,
    ...opts.testDirs
      .map((d) => d.replaceAll('\\', '/').replace(/\/+$/u, ''))
      .filter((d) => d.length > 0 && rel.startsWith(`${d}/`))
      .map((d) => rel.slice(d.length + 1)),
  ];
  const first = (find: (file: string) => TestResultRow | null): TestResultRow | null => {
    for (const file of candidates) {
      const row = find(file);
      if (row !== null) return row;
    }
    return null;
  };

  // --scenario narrows the lookup to a failed row whose test_name embeds
  // the scenario id (e.g. "S1: logs in"). Previously this flag was a
  // silent no-op (hard rule #9).
  if (opts.scenarioId !== undefined && opts.scenarioId.length > 0) {
    const scenarioId = opts.scenarioId;
    const row = first((file) => testResultsRepo.mostRecentFailedForFileScenario(file, scenarioId));
    return row !== null
      ? { row, reason: null }
      : {
          row: null,
          reason: `no failed test_results row for ${rel} matching scenario "${opts.scenarioId}" — check the id or run \`qaira run ${rel}\` first.`,
        };
  }

  const row = first((file) => testResultsRepo.mostRecentFailedForFile(file));
  return row !== null
    ? { row, reason: null }
    : {
        row: null,
        reason: `no failed test_results row for ${rel} — run \`qaira run ${rel}\` first to record a failure.`,
      };
}

function renderTextLine(line: string): string {
  return line + '\n';
}

type ApprovedHeal =
  | { ok: true; record: ReviewRecord; proposal: HealProposal; row: TestResultRow }
  | { ok: false; workflowId?: string; error: { code: string; message: string } };

/**
 * Load a fix approved in `qaira review`. Refused when it is not an approved,
 * current heal record, or when the file it patches changed since it was
 * proposed (the approval was for the old contents, so it no longer applies).
 */
function loadApprovedHeal(
  storage: Storage,
  testResultsRepo: TestResultsRepository,
  cwd: string,
  recordId: string,
): ApprovedHeal {
  const repo = new ReviewRecordsRepository(storage.db);
  const record = repo.findById(recordId);
  if (record === null || record.kind !== 'heal') {
    return {
      ok: false,
      error: {
        code: 'qaira.fix.review_not_found',
        message: `No queued fix with review id "${recordId}". See \`qaira review --list\`.`,
      },
    };
  }
  if (record.status !== 'approved' || record.supersededAt !== null) {
    return {
      ok: false,
      error: {
        code: 'qaira.fix.review_not_approved',
        message: `Review ${recordId} is not an approved, current fix proposal.`,
      },
    };
  }
  const proposal = record.proposal as HealProposal;
  if (currentHealProposal(cwd, proposal).patchFileSha256 !== proposal.patchFileSha256) {
    repo.supersede(record.id, new Date().toISOString());
    return {
      ok: false,
      workflowId: record.workflowId,
      error: {
        code: 'qaira.fix.proposal_changed',
        message: `${proposal.patchFile} changed after the fix was proposed, so the approval no longer applies. Run \`qaira fix\` again.`,
      },
    };
  }
  const row = testResultsRepo.findById(proposal.testResultId);
  if (row === null) {
    return {
      ok: false,
      workflowId: record.workflowId,
      error: {
        code: 'qaira.fix.no_target',
        message: `the failing test result ${proposal.testResultId} no longer exists.`,
      },
    };
  }
  return { ok: true, record, proposal, row };
}

/**
 * Close a fix workflow that was waiting for review without applying anything
 * (rejected in review, or its proposal changed).
 */
export function closeQueuedFix(
  storage: Storage,
  auditLogger: AuditLogger,
  workflowId: string,
  reason: string,
): void {
  storage.db.transaction(() => {
    auditLogger.append({
      workflowId,
      phase: 'EXECUTION',
      skillId: 'heal.locator',
      event: 'workflow.failed',
      payload: { reason },
      actor: 'human',
    });
    new WorkflowsRepository(storage.db).update(workflowId, {
      status: 'failed',
      blockedReason: reason,
      finishedAt: new Date().toISOString(),
    });
  })();
}

export async function runFix(opts: FixCommandOptions): Promise<FixCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.fix.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const config = loadCommandConfig(cwd, opts.configSelection);
  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const testResultsRepo = new TestResultsRepository(storage.db);
  const workflowsRepo = new WorkflowsRepository(storage.db);
  const llm = resolveLlmClient(opts.llm, config?.llm);
  const mode: Mode = opts.mode ?? config?.mode ?? 'LITE';

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ kind: 'log', line }) + '\n');
    } else {
      process.stdout.write(renderTextLine(line));
    }
  };

  try {
    // A fix approved in `qaira review` applies the reviewed proposal: no target
    // search and no model call (v0.6 unified review records).
    let reviewed: Extract<ApprovedHeal, { ok: true }> | null = null;
    if (opts.approvedReviewId !== undefined) {
      const approved = loadApprovedHeal(storage, testResultsRepo, cwd, opts.approvedReviewId);
      if (!approved.ok) {
        if (approved.workflowId !== undefined) {
          closeQueuedFix(storage, auditLogger, approved.workflowId, approved.error.message);
        }
        return {
          exitCode: ExitCode.USER_ERROR,
          ...(approved.workflowId !== undefined ? { workflowId: approved.workflowId } : {}),
          error: approved.error,
        };
      }
      reviewed = approved;
    }

    // Step 1 — pick the failing test_results row.
    const target =
      reviewed !== null
        ? { row: reviewed.row, reason: null }
        : pickTarget(testResultsRepo, {
            target: opts.target,
            lastFailure: opts.lastFailure === true,
            scenarioId: opts.scenarioId,
            cwd,
            testDirs: [config.testing.testDir, 'tests', 'test', 'e2e'],
          });
    if (target.row === null) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.fix.no_target',
          message: target.reason ?? 'could not pick a target test',
        },
      };
    }
    const tr = target.row;

    // Healing is model work: with a target picked, stop before creating a
    // workflow or re-running anything (defect 4).
    const keyCheck = llmKeyCheck(opts.llm, config?.llm);
    if (!keyCheck.ok && reviewed === null) {
      return {
        exitCode: ExitCode.LLM_ERROR,
        error: { code: API_KEY_MISSING, message: keyCheck.message },
      };
    }

    // Playwright reports `spec.file` relative to its own testDir, so the
    // value stored in test_results.test_file is e.g. "example-home.spec.ts"
    // rather than "tests/example-home.spec.ts". Resolve to a project-
    // relative path by trying as-is first, then falling back to common
    // testDir locations from config.yaml or the W1-T6 default ("tests/").
    const configuredTestDir = config.testing.testDir;
    const candidateDirs = [
      '', // as-is — covers absolute paths or already-prefixed values
      configuredTestDir,
      'tests',
      'test',
      'e2e',
    ];
    let resolvedTestFile = tr.testFile;
    for (const dir of candidateDirs) {
      const candidate = path.isAbsolute(tr.testFile)
        ? tr.testFile
        : path.join(cwd, dir, tr.testFile);
      if (existsSync(candidate)) {
        resolvedTestFile = path.isAbsolute(tr.testFile) ? tr.testFile : path.join(dir, tr.testFile);
        break;
      }
    }
    if (reviewed !== null) resolvedTestFile = reviewed.proposal.resolvedTestFile;
    // From here on use `resolvedTestFile` (project-relative) instead of
    // tr.testFile when interacting with the filesystem or the
    // applyLocatorFix / re-run subprocesses. tr.testFile is still used
    // for user-facing display so the message matches what the user
    // sees in `qaira run` output.

    // Step 2 — create a fix workflow row + emit lifecycle audit (an approved
    // review continues the workflow that queued the fix).
    const workflowId = reviewed?.record.workflowId ?? ulid();
    const now = new Date().toISOString();
    if (reviewed !== null) {
      workflowsRepo.update(workflowId, {
        state: 'healing',
        status: 'running',
        blockedReason: null,
      });
      auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.state_changed',
        payload: { from: 'blocked', to: 'running', reason: 'fix approved in review' },
        actor: 'human',
      });
    } else {
      workflowsRepo.create({
        id: workflowId,
        command: 'fix',
        args: {
          target: opts.target ?? null,
          targetTestResultId: tr.id,
          scenarioId: opts.scenarioId ?? null,
          auto: opts.auto === true,
          dryRun: opts.dryRun === true,
        },
        state: 'healing',
        mode,
        status: 'running',
        blockedReason: null,
        cost: { tokens: 0, usdCents: 0 },
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      });
      auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.created',
        payload: {
          command: 'fix',
          mode,
          target: tr.testFile,
          targetTestResultId: tr.id,
        },
        actor: 'system',
      });
    }

    writeOut(`workflow: ${workflowId}`);
    writeOut('');
    writeOut(`Target: ${tr.testFile}`);
    writeOut(`Failing test: ${tr.testName}`);
    if (tr.errorMessage !== null) {
      writeOut(`Reason: ${tr.errorMessage.split('\n')[0] ?? tr.errorMessage}`);
    }
    writeOut('');

    // Step 3 — capture page snapshot. The injected callback wins
    // (tests pass a stub); otherwise fall through to the W5-T4
    // capturePageSnapshot helper that drives a headless Playwright
    // subprocess. Errors are surfaced as TOOL_ERROR with a useful
    // diagnostic so users can run `qaira doctor`.
    const url = config?.app?.baseUrl ?? '';
    let snapshot: PageSnapshot | null = null;
    let captureError: string | null = null;
    if (opts.capturePageSnapshot !== undefined) {
      snapshot = await opts.capturePageSnapshot({ url, cwd });
    } else if (url.length === 0) {
      captureError = 'no app.baseUrl in .qaira/config.yaml — cannot capture page without a URL.';
    } else {
      try {
        snapshot = await defaultCapturePageSnapshot({ url, cwd });
      } catch (err) {
        captureError =
          err instanceof PageCaptureError
            ? `${err.code}: ${err.message}`
            : `capture failed: ${(err as Error).message}`;
      }
    }
    if (snapshot === null) {
      const reason =
        captureError ??
        'page snapshot unavailable — pass capturePageSnapshot in tests or set app.baseUrl + install Playwright.';
      auditLogger.append({
        workflowId,
        phase: 'EXECUTION',
        skillId: null,
        event: 'workflow.failed',
        payload: { reason },
        actor: 'system',
      });
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: reason,
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.TOOL_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        error: { code: 'qaira.fix.snapshot_unavailable', message: reason },
      };
    }

    // Step 4 — run heal.locator.
    writeOut('Diagnosing...');
    writeOut('');

    // Extract a locator expression from the error message — Playwright's
    // "waiting for getByTestId('...')" / "locator('...')" patterns. Fall
    // back to "(unknown)" if we can't parse one out; the model still gets
    // the raw error and can work it out.
    const locatorExpr = extractLocatorFromError(tr.errorMessage ?? '');
    // The spec and the page objects it imports: the model copies oldLocator
    // from where it is defined, and the patch goes to that file (live test H4).
    const sourceFiles = healSourceFiles(cwd, resolvedTestFile);
    // The page the test was on when it failed (Playwright's error-context):
    // app.baseUrl may be another page, e.g. the login screen in front of it
    // (OpenAI live run: pages behind a login could not be healed).
    const failurePage = findPageAtFailure(cwd, tr.testName);
    const pageEvidence = `${snapshot.html ?? ''}\n${failurePage ?? ''}`;
    const skillCtx: SkillContext = {
      workflowId,
      projectMemory: '',
      prior: {},
      auditLogger,
      llm,
      beforeModelCall: costCapGuard({
        db: storage.db,
        auditLogger,
        workflowId,
        cap: capFromConfig(config),
      }),
    };
    const skillInput: HealLocatorInputType = {
      testFile: resolvedTestFile,
      failingTest: {
        name: tr.testName,
        failingLine: 1,
        locatorExpression: locatorExpr ?? '(unknown)',
        errorMessage: tr.errorMessage ?? '(no error message)',
      },
      pageSnapshot: {
        url: snapshot.url,
        html: snapshot.html,
        ...(snapshot.accessibilityTree !== undefined
          ? { accessibilityTree: snapshot.accessibilityTree }
          : {}),
      },
      locatorPreference: config.testing.locatorPreference,
      ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
      ...(failurePage !== null ? { pageAtFailure: failurePage } : {}),
    };

    let heal: HealLocatorOutput;
    if (reviewed !== null) {
      heal = reviewed.proposal.heal;
    } else {
      const runner = new SkillRunner();
      let healResult;
      try {
        healResult = await runner.run(healLocatorSkill, skillCtx, skillInput);
      } catch (err) {
        const reason = (err as Error).message;
        auditLogger.append({
          workflowId,
          phase: 'EXECUTION',
          skillId: 'heal.locator',
          event: 'workflow.failed',
          payload: { reason },
          actor: 'system',
        });
        workflowsRepo.update(workflowId, {
          status: 'failed',
          blockedReason: reason,
          finishedAt: new Date().toISOString(),
        });
        return {
          exitCode: ExitCode.LLM_ERROR,
          workflowId,
          targetTestResultId: tr.id,
          error: keyRejectedError(auditLogger, workflowId, reason) ?? {
            code: 'qaira.fix.heal_skill_failed',
            message: reason,
          },
        };
      }
      heal = healResult.output;
    }
    writeOut(
      reviewed !== null
        ? `▸ heal.locator           ${GLYPH.ok} (approved in review ${reviewed.record.id})`
        : `▸ heal.locator           ${GLYPH.ok} (confidence ${heal.fix.confidence.toFixed(2)})`,
    );
    writeOut('');

    // A "fix" that changes nothing is no fix (OpenAI live run).
    if (heal.fix.fixKind === 'no_fix_found' || heal.fix.oldLocator === heal.fix.newLocator) {
      writeOut(`${GLYPH.warn} No fix found. Reasoning: ${heal.fix.reasoning.slice(0, 200)}`);
      auditLogger.append({
        workflowId,
        phase: 'EXECUTION',
        skillId: 'heal.locator',
        event: 'workflow.completed',
        payload: { outcome: 'no_fix_found' },
        actor: 'system',
      });
      workflowsRepo.update(workflowId, {
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.USER_ERROR, // CLI doc §4: 1 = no fix found
        workflowId,
        targetTestResultId: tr.id,
        heal,
      };
    }

    // The file that defines the locator — the spec or an imported page object.
    const patchFile =
      reviewed?.proposal.patchFile ??
      locatorSourceFile(sourceFiles, heal.fix.oldLocator) ??
      resolvedTestFile;
    writeOut(`Proposed fix${patchFile !== resolvedTestFile ? ` (in ${patchFile})` : ''}:`);
    writeOut(`  - ${heal.fix.oldLocator}`);
    writeOut(`  + ${heal.fix.newLocator}`);
    writeOut('');
    writeOut(`Reasoning: ${heal.fix.reasoning.slice(0, 240)}`);
    writeOut('');

    // Step 5 — decide and apply.
    const action =
      reviewed !== null
        ? 'apply'
        : decideApplyAction({
            heal,
            mode,
            auto: opts.auto === true,
            dryRun: opts.dryRun === true,
          });

    const validatePreview = async (
      preview: ApplyLocatorFixResult,
    ): Promise<LocatorPatchValidation | undefined> => {
      if (preview.oldContents === null || preview.newContents === null) return undefined;
      const validation = await validateLocatorPatch({
        cwd,
        testDir: configuredTestDir,
        testFile: patchFile,
        beforeContents: preview.oldContents,
        afterContents: preview.newContents,
        ...(config.testing.fixtures !== undefined ? { fixtures: config.testing.fixtures } : {}),
        ...(config.testing.helpers !== undefined ? { helpers: config.testing.helpers } : {}),
      });
      auditLogger.append({
        workflowId,
        phase: 'PREPARATION',
        skillId: 'heal.locator',
        event: 'generation.validated',
        payload: { purpose: 'healing', testFile: patchFile, report: validation },
        actor: 'system',
      });
      return validation;
    };

    if (action === 'dry_run') {
      // Compute the would-be patch via dryRun=true so the user sees
      // proof the fix is actually applicable (uniqueness/syntax/snapshot
      // checks all run).
      const apply = applyLocatorFix({
        testFile: patchFile,
        cwd,
        fix: heal.fix,
        pageSnapshotHtml: pageEvidence,
        workflowId,
        auditLogger,
        dryRun: true,
      });
      const validation = apply.reason === null ? await validatePreview(apply) : undefined;
      const verified = apply.reason === null && validation?.status !== 'failed';
      let rejection: string | null = null;
      if (apply.reason !== null) {
        rejection = apply.detail ?? apply.reason;
      } else if (validation?.status === 'failed') {
        const first = validation.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
        rejection = first?.message ?? 'validation failed';
      }
      writeOut(
        rejection !== null
          ? `${GLYPH.failed} dry-run rejected: ${rejection}`
          : `${GLYPH.ok} dry-run patch compiled and verified (file untouched)`,
      );
      // A rejected proposal is a failed fix in history (OpenAI live run: it
      // read "succeeded").
      workflowsRepo.update(workflowId, {
        status: rejection === null ? 'succeeded' : 'failed',
        ...(rejection !== null ? { blockedReason: rejection } : {}),
        finishedAt: new Date().toISOString(),
      });
      return {
        // A dry run asks for nothing to be applied, so nothing is blocked (defect 21):
        // 0 when the patch is valid, 1 when no valid fix could be proposed.
        exitCode: verified ? ExitCode.SUCCESS : ExitCode.USER_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply,
        ...(validation ? { validation } : {}),
      };
    }

    if (action === 'queue') {
      // The exact proposal is stored for review, bound to the file's current
      // contents; the workflow waits for the decision (v0.6 review records).
      const proposal = healProposal({
        projectRoot: cwd,
        testResultId: tr.id,
        testFile: tr.testFile,
        testName: tr.testName,
        patchFile,
        resolvedTestFile,
        heal,
      });
      const record = openReview({
        storage,
        workflowId,
        kind: 'heal',
        subjectId: workflowId,
        summary: healSummary(proposal),
        proposal,
      });
      writeOut(
        `${GLYPH.warn} Patch queued for review (mode=${mode}, conf=${heal.fix.confidence.toFixed(2)}).`,
      );
      writeOut(
        `Review it with \`qaira review\` (or \`qaira review --approve ${record.id}\`), or re-run with --auto to apply.`,
      );
      workflowsRepo.update(workflowId, {
        status: 'blocked',
        blockedReason: `review_pending:heal:${record.id}`,
      });
      return {
        exitCode: ExitCode.GATE_BLOCKED,
        workflowId,
        targetTestResultId: tr.id,
        heal,
      };
    }

    // action === 'apply'. An automatic or --auto apply is recorded as an
    // approval of this exact proposal; a reviewed one already is.
    if (reviewed === null) {
      const signing = reviewSigner(cwd, opts.configSelection);
      const proposal = healProposal({
        projectRoot: cwd,
        testResultId: tr.id,
        testFile: tr.testFile,
        testName: tr.testName,
        patchFile,
        resolvedTestFile,
        heal,
      });
      recordReviewDecision({
        storage,
        auditLogger,
        workflowId,
        kind: 'heal',
        subjectId: workflowId,
        summary: healSummary(proposal),
        proposal,
        decision: 'approved',
        decidedBy:
          opts.agentSession !== undefined
            ? `agent:${opts.agentSession}`
            : opts.auto === true
              ? 'user:--auto'
              : 'system:auto-apply',
        actor: opts.agentSession === undefined && opts.auto === true ? 'human' : 'system',
        reason:
          opts.agentSession !== undefined
            ? `applied by agent session ${opts.agentSession} with write permission`
            : opts.auto === true
              ? 'applied with --auto'
              : `auto-applied (mode=${mode}, confidence ${heal.fix.confidence.toFixed(2)})`,
        ...(signing !== undefined ? { signing } : {}),
      });
    }
    writeOut('Validating patch...');
    const preview = applyLocatorFix({
      testFile: patchFile,
      cwd,
      fix: heal.fix,
      pageSnapshotHtml: pageEvidence,
      workflowId,
      auditLogger,
      dryRun: true,
    });
    if (preview.reason !== null) {
      const reason = preview.detail ?? preview.reason;
      // The reason is printed once, as the command's error (OpenAI live run).
      writeOut(`${GLYPH.failed} Apply rejected`);
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: reason,
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.USER_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply: preview,
        error: { code: 'qaira.fix.apply_rejected', message: reason },
      };
    }
    const validation = await validatePreview(preview);
    if (validation?.status !== 'passed' || preview.oldContents === null) {
      const first = validation?.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
      const reason = first?.message ?? 'healing patch failed semantic validation';
      writeOut(`${GLYPH.failed} Apply rejected`);
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: reason,
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.USER_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply: preview,
        ...(validation ? { validation } : {}),
        error: { code: 'qaira.generation.validation_failed', message: reason },
      };
    }
    writeOut(`${GLYPH.ok} patch compiled and verified`);
    writeOut('Applying patch...');
    const apply = applyLocatorFix({
      testFile: patchFile,
      cwd,
      fix: heal.fix,
      pageSnapshotHtml: pageEvidence,
      workflowId,
      auditLogger,
      expectedOldContents: preview.oldContents,
    });
    if (!apply.applied) {
      writeOut(`${GLYPH.failed} Apply rejected: ${apply.detail ?? apply.reason}`);
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: apply.detail ?? apply.reason ?? 'apply rejected',
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.INTERNAL,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply,
        validation,
      };
    }
    writeOut(`${GLYPH.ok} patch applied`);

    let pendingEvidence: HealingEvidenceRecord;
    try {
      pendingEvidence = recordHealingEvidence({
        projectRoot: cwd,
        workflowId,
        testFile: patchFile,
        testName: tr.testName,
        fix: heal.fix,
        pageSnapshot: snapshot,
        beforeContents: preview.oldContents,
        afterContents: preview.newContents!,
        validation,
        verdict: 'pending_reverification',
        storage,
        auditLogger,
      });
    } catch (err) {
      const reason = `healing evidence could not be persisted: ${(err as Error).message}`;
      if (apply.oldContents !== null) {
        const absPath = path.isAbsolute(patchFile) ? patchFile : path.resolve(cwd, patchFile);
        writeFileSync(absPath, apply.oldContents, 'utf-8');
        auditLogger.append({
          workflowId,
          phase: 'EXECUTION',
          skillId: 'heal.locator',
          event: 'artifact.updated',
          payload: { kind: 'heal_rolled_back', testFile: patchFile, reason },
          actor: 'system',
        });
      }
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: reason,
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.TOOL_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply,
        validation,
        rolledBack: apply.oldContents !== null,
        error: { code: 'qaira.fix.evidence_failed', message: reason },
      };
    }

    // Step 6 — re-run the healed test to verify. Only that test: the exact
    // file plus a grep on its title, and the verdict comes from its own result
    // so an unrelated failure in the same file can't undo a correct heal
    // (defect 13). Allow Playwright retries so a single flaky re-run (a slow
    // page, a transient nav) doesn't roll back an otherwise-correct heal.
    writeOut(`Re-running the healed test: ${tr.testName}`);
    const adapter =
      opts.executionAdapter ?? new PlaywrightSubprocessAdapter({ storage, auditLogger });
    const runResult = await adapter.run({
      cwd,
      workflowId,
      files: [resolvedTestFile],
      extraArgs: ['--retries=2', '--grep', healedTestGrep(tr.testName)],
    });

    const rerunStatus = runResult.runRow.status === 'running' ? 'errored' : runResult.runRow.status;
    const judgement = judgeHealedTest(runResult.testResults, tr.testName);
    const passed = rerunStatus !== 'errored' && judgement.outcome === 'passed';
    for (const other of judgement.unrelatedFailures) {
      writeOut(`  ${GLYPH.warn} unrelated failure (does not affect the heal): ${other.testName}`);
    }
    let rolledBack = false;
    if (passed) {
      writeOut(
        `${GLYPH.ok} healed test passed: ${tr.testName} (${(runResult.runRow.durationMs / 1000).toFixed(1)}s)`,
      );
    } else {
      writeOut(
        judgement.outcome === 'not_run'
          ? `${GLYPH.failed} the healed test did not run, so the heal is unverified: ${tr.testName}`
          : `${GLYPH.failed} healed test still failing after patch: ${tr.testName}`,
      );
      // The heal didn't work — don't leave a wrong locator on disk.
      // Restore the pre-patch contents (applyLocatorFix returned them)
      // unless the user opted to keep the failed patch for inspection.
      if (opts.keepFailedPatch !== true && apply.oldContents !== null) {
        try {
          const rollback = rollbackHealingPatch({
            projectRoot: cwd,
            evidence: pendingEvidence.manifest,
          });
          rolledBack = rollback.performed;
          if (rollback.performed) {
            auditLogger.append({
              workflowId,
              phase: 'EXECUTION',
              skillId: null,
              event: 'artifact.updated',
              payload: {
                kind: 'heal_rolled_back',
                testFile: patchFile,
                reason: 're-run still failed after patch; restored pre-patch contents',
                restoredFileSha256: rollback.restoredFileSha256,
              },
              actor: 'system',
            });
            writeOut(`${GLYPH.ok} rolled back — spec restored to its pre-patch contents`);
          } else {
            auditLogger.append({
              workflowId,
              phase: 'EXECUTION',
              skillId: null,
              event: 'artifact.updated',
              payload: {
                kind: 'heal_rollback_rejected',
                testFile: patchFile,
                reason: rollback.reason,
              },
              actor: 'system',
            });
            writeOut(`${GLYPH.warn} rollback skipped — ${rollback.reason}`);
          }
        } catch (err) {
          writeOut(`${GLYPH.failed} rollback failed: ${(err as Error).message}`);
        }
      } else if (opts.keepFailedPatch === true) {
        writeOut('  (kept failed patch on disk — --keep-failed-patch)');
      }
    }
    writeOut('');
    writeOut('Done.');

    workflowsRepo.update(workflowId, {
      status: passed ? 'succeeded' : 'failed',
      blockedReason: passed
        ? null
        : rolledBack
          ? 're-run failed after patch; rolled back'
          : 're-run failed after patch',
      finishedAt: new Date().toISOString(),
    });

    let healingEvidence: HealingEvidenceRecord;
    try {
      healingEvidence = completeHealingEvidence({
        projectRoot: cwd,
        pending: pendingEvidence.manifest,
        rerun: {
          runId: runResult.runRow.id,
          status: rerunStatus,
          passedCount: runResult.runRow.passedCount,
          failedCount: runResult.runRow.failedCount,
          flakyCount: runResult.runRow.flakyCount,
          skippedCount: runResult.runRow.skippedCount,
          durationMs: runResult.runRow.durationMs,
        },
        verdict: passed
          ? 'verified'
          : rolledBack
            ? 'verification_failed_rolled_back'
            : 'verification_failed_patch_retained',
        rollback: {
          performed: rolledBack,
          restoredFileSha256: rolledBack ? pendingEvidence.manifest.patch.beforeSha256 : null,
        },
        storage,
        auditLogger,
      });
      writeOut(`Evidence: ${healingEvidence.path}`);
    } catch (err) {
      const reason = `healing verdict evidence could not be persisted: ${(err as Error).message}`;
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: reason,
        finishedAt: new Date().toISOString(),
      });
      return {
        exitCode: ExitCode.TOOL_ERROR,
        workflowId,
        targetTestResultId: tr.id,
        heal,
        apply,
        validation,
        reverified: passed,
        healingEvidence: pendingEvidence,
        ...(rolledBack ? { rolledBack: true } : {}),
        error: { code: 'qaira.fix.evidence_failed', message: reason },
      };
    }

    return {
      exitCode: passed ? ExitCode.SUCCESS : ExitCode.USER_ERROR,
      workflowId,
      targetTestResultId: tr.id,
      heal,
      apply,
      validation,
      reverified: passed,
      healingEvidence,
      ...(rolledBack ? { rolledBack: true } : {}),
    };
  } finally {
    if (ownsStorage) storage.close();
  }
}

// `extractLocatorFromError` now lives in @qaira/runtime (healing module)
// so the orchestrator's `healing` FSM state reuses the exact same parser.
// Re-exported here to preserve this module's public surface (fix.test.ts).
export { extractLocatorFromError };
