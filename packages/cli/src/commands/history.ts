import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ABANDONED_AFTER_MS,
  abandonWorkflow,
  AuditLogger,
  CostTracker,
  isAbandoned,
  recoveryGuidance,
  findMissingAppendOnlyTriggers,
  RunsRepository,
  Storage,
  verifyRunResults,
  verifyReviewRecords,
  verifyWorkflowManifests,
  WorkflowsRepository,
  type ManifestVerification,
  type ReviewRecordsVerification,
  type AnchorSignatureStatus,
  type ExportedAnchor,
  type ResultsVerification,
} from '@qaira/runtime';
import { type AuditEntry, type RunRow, type Workflow, type WorkflowStatus } from '@qaira/shared';
import { ExitCode } from '../exit-codes.js';
import { manifestSigning } from '../manifest-seal.js';

export interface HistoryCommandOptions {
  cwd?: string;
  /** When set, show full audit chain for this workflow id. */
  workflowId?: string;
  /**
   * Shortcut for `--workflow <most-recent-ulid>`. When true, the
   * command resolves the latest workflow row and routes through
   * the same detail-view code path. Quality-of-life so users don't
   * have to copy-paste IDs.
   */
  last?: boolean;
  /** Default 20. Ignored in --workflow / --verify / --export modes. */
  limit?: number;
  /** Relative duration like "2h", "1d", "30m". Filters list-mode results. */
  since?: string;
  /** Filter by status: the displayed names (completed, aborted, …) or the stored ones. */
  status?: HistoryStatus | WorkflowStatus;
  /** Run verifyChain() and report. */
  verify?: boolean;
  /** Export every audit entry as JSONL to this path. */
  exportPath?: string;
  /** Write the current chain head (count, hash, signature) to this file. */
  exportAnchorPath?: string;
  /** With `verify`: also check the database against this exported anchor. */
  anchorPath?: string;
  /**
   * With `verify`: fail unless the chain head is vouched for, by its signature
   * (needs the audit key) or by a valid exported anchor. Without it, a missing
   * key is only a warning (V6-13).
   */
  requireSignature?: boolean;
  /**
   * Close a workflow no process is running (abandoned), or one waiting at a
   * review gate, by id: marks it cancelled and audits it.
   */
  abandon?: string;
  /** Show pending QAIRA.md suggestions (W4-T4 stub: empty list — wired in W2-T5 follow-up). */
  suggestions?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Inject a Storage instance for tests. */
  storage?: Storage;
}

export interface HistoryCommandResult {
  exitCode: ExitCode;
  /** Workflow rows when in list mode (default). */
  workflows?: HistoryRow[];
  /** Audit entries when in --workflow or --export mode. */
  entries?: AuditEntry[];
  verify?: {
    valid: boolean;
    totalChecked: number;
    brokenAt?: string;
    reason?: string;
    /** Run results checked against their recorded hashes (defect 1). */
    results?: ResultsVerification;
    /** Chain-head signature check against the audit key (defect 2). */
    signature?: { status: AnchorSignatureStatus; detail: string };
    /** Append-only triggers that are missing (a tamper signal). */
    missingTriggers?: string[];
    /** Check against an exported anchor, when `anchorPath` was given. */
    exportedAnchor?: { path: string; valid: boolean; reason?: string };
    /** Sealed artifact manifests checked against files, the audit log and signatures (v0.6). */
    manifests?: ManifestVerification;
    /** Review decisions checked against their proposals, the audit log and signatures (v0.6). */
    reviews?: ReviewRecordsVerification;
  };
  /** Anchor written by `exportAnchorPath`. */
  exportedAnchor?: ExportedAnchor;
  exportPath?: string;
  error?: { code: string; message: string };
}

/**
 * How `history` names a workflow's status (defect 7). The stored status
 * describes the workflow, so a `run` that finished with failing tests was
 * shown as "succeeded". It is shown as "completed" instead, cancelled
 * workflows as "aborted", and the test outcome gets its own RESULT field.
 */
export type HistoryStatus =
  | 'running'
  | 'abandoned'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'aborted';

/** Outcome of the workflow's latest test run; null when it ran no tests. */
export type HistoryResult = 'passed' | 'failed' | 'flaky' | 'errored';

/** A workflow as `history` lists it, in text and in --json. */
export type HistoryRow = Omit<Workflow, 'status'> & {
  status: HistoryStatus;
  result: HistoryResult | null;
};

const DISPLAY_STATUS: Record<WorkflowStatus, HistoryStatus> = {
  running: 'running',
  blocked: 'blocked',
  succeeded: 'completed',
  failed: 'failed',
  cancelled: 'aborted',
};

const STORED_STATUS: Record<HistoryStatus, WorkflowStatus> = {
  running: 'running',
  // A running workflow no process is working on (see isAbandoned).
  abandoned: 'running',
  blocked: 'blocked',
  completed: 'succeeded',
  failed: 'failed',
  aborted: 'cancelled',
};

/**
 * The test outcome of a run: `passed` (including a run whose only non-passes
 * are skips), `failed`, `flaky` (passed on retry), or `errored` (Playwright
 * produced no results). Null while running or when there was no run.
 */
export function runResult(run: RunRow | null): HistoryResult | null {
  switch (run?.status) {
    case 'passed':
    case 'mixed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'flaky':
      return 'flaky';
    case 'errored':
      return 'errored';
    default:
      return null;
  }
}

/**
 * Build the listed row for a workflow and its latest run. A running workflow
 * that no process has worked on for a while is shown as `abandoned`.
 */
export function historyRow(
  workflow: Workflow,
  latestRun: RunRow | null,
  abandoned = false,
): HistoryRow {
  return {
    ...workflow,
    status: abandoned ? 'abandoned' : DISPLAY_STATUS[workflow.status],
    result: runResult(latestRun),
  };
}

/**
 * Parse a "since" duration string ("2h", "30m", "1d", "45s") into an
 * ISO timestamp `now - duration`. Returns null on parse failure so the
 * caller can surface a USER_ERROR.
 */
export function parseSinceToIso(since: string, now: Date = new Date()): string | null {
  const match = /^(\d+)\s*(s|m|h|d|w)$/i.exec(since.trim());
  if (!match) return null;
  const n = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(n) || n < 0) return null;
  const unit = match[2]!.toLowerCase();
  const factor: Record<string, number> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 7 * 86_400_000,
  };
  const ms = n * factor[unit]!;
  return new Date(now.getTime() - ms).toISOString();
}

function relativeAge(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

function durationStr(ms: number): string {
  if (ms <= 0) return '--';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function formatCost(cents: number): string {
  // cost stored in cents; display in dollars to two decimals.
  const dollars = cents / 100;
  return `$${dollars.toFixed(2)}`;
}

/**
 * F2: roll up the latest run row's pass/fail/flake/skip counts into a
 * compact display token. Workflows without an associated run row (a
 * generate-only `qaira test` that didn't pass --run) get the empty
 * `-` placeholder. Returns 8-char-padded display string.
 */
function formatTests(run: RunRow | null): string {
  if (run === null) return '-       ';
  const p = run.passedCount;
  const f = run.failedCount;
  const fl = run.flakyCount;
  const s = run.skippedCount;
  const parts: string[] = [];
  if (p > 0) parts.push(`${p}✓`);
  if (f > 0) parts.push(`${f}✗`);
  if (fl > 0) parts.push(`${fl}~`);
  if (s > 0) parts.push(`${s}○`);
  if (parts.length === 0) return '0       ';
  return parts.join('/').padEnd(8);
}

/**
 * Render the default list-mode output as a fixed-width table per
 * QAIRA_CLICommands.md §8.
 */
function renderListTable(
  workflows: HistoryRow[],
  latestRunByWorkflow: Map<string, RunRow>,
  changedRuns: ReadonlySet<string> = new Set(),
): string {
  // F2: added TESTS column showing pass/fail/flake/skip rollup from
  // the latest run row. Workflows that never ran tests show `-`.
  // STATUS is the workflow; RESULT is the test outcome (defect 7).
  const header = `ID                          COMMAND   STATUS      RESULT   AGE         TESTS     COST     TIME`;
  if (workflows.length === 0) {
    return `${header}\n(no workflows)\n`;
  }
  const lines: string[] = [header];
  const now = new Date();
  for (const w of workflows) {
    const id = w.id.padEnd(28);
    const command = w.command.padEnd(9);
    const status = w.status.padEnd(11);
    const result = (w.result ?? '-').padEnd(8);
    const age = relativeAge(w.createdAt, now).padEnd(11);
    const latest = latestRunByWorkflow.get(w.id) ?? null;
    const changed = latest !== null && changedRuns.has(latest.id);
    const tests = (formatTests(latest).trimEnd() + (changed ? ' !' : '')).padEnd(9);
    const cost = formatCost(w.cost.usdCents).padEnd(8);
    const time =
      w.finishedAt !== null
        ? durationStr(new Date(w.finishedAt).getTime() - new Date(w.createdAt).getTime())
        : '--';
    lines.push(`${id}${command} ${status} ${result} ${age} ${tests} ${cost} ${time}`);
  }
  const abandoned = workflows.filter((w) => w.status === 'abandoned');
  if (abandoned.length > 0) {
    lines.push('');
    lines.push(
      `${abandoned.length} workflow(s) look abandoned (no progress for ${ABANDONED_AFTER_MS / 60_000} min and no process holds them):`,
    );
    for (const w of abandoned) {
      lines.push(
        `  ${w.id}  ${recoveryGuidance({ id: w.id, command: w.command, status: 'running' })}`,
      );
    }
  }
  if (workflows.some((w) => changedRuns.has(latestRunByWorkflow.get(w.id)?.id ?? ''))) {
    lines.push('');
    lines.push('! = results changed since they were recorded — run `qaira history --verify`');
  }
  return lines.join('\n') + '\n';
}

/** Signature statuses that mean the chain head can't be trusted. */
const BAD_SIGNATURE: ReadonlySet<AnchorSignatureStatus> = new Set([
  'unsigned',
  'invalid',
  'other_key',
]);

function renderIntegrity(
  signature: { status: AnchorSignatureStatus; detail: string },
  missingTriggers: string[],
  exported: { path: string; valid: boolean; reason?: string } | undefined,
): string {
  const lines: string[] = [];
  if (signature.status === 'verified') {
    lines.push(`✓ Chain head signed: ${signature.detail}`);
  } else if (signature.status === 'no_key') {
    lines.push(`⚠ Chain head not checked: ${signature.detail}.`);
    lines.push(
      '  Without the key, a rewritten or truncated log with a recomputed anchor cannot be',
      '  detected. Set QAIRA_AUDIT_KEY, or check against an anchor exported where the key',
      '  lives (`qaira history --export-anchor <file>`, then `--verify --anchor <file>`).',
      '  Add --require-signature to make this a failure (recommended in CI).',
    );
  } else if (BAD_SIGNATURE.has(signature.status)) {
    lines.push(`✗ Chain head signature: ${signature.detail}`);
  }
  if (missingTriggers.length > 0) {
    lines.push(
      `✗ Append-only protection removed: ${missingTriggers.join(', ')} missing. Someone with`,
      '  file access dropped them; treat the database as tampered with.',
    );
  }
  if (exported !== undefined) {
    lines.push(
      exported.valid
        ? `✓ Matches the exported anchor ${exported.path}`
        : `✗ Exported anchor ${exported.path}: ${exported.reason ?? 'mismatch'}`,
    );
  }
  return lines.length === 0 ? '' : lines.join('\n') + '\n';
}

function renderReviewVerify(r: ReviewRecordsVerification): string {
  if (r.checked === 0) return '  Review decisions: none recorded yet\n';
  const signed = r.signed > 0 ? `, ${r.signed} signed` : '';
  if (r.problems.length === 0) return `✓ Review decisions: ${r.checked} verified${signed}\n`;
  return (
    `✗ Review decisions: ${r.problems.length} problem(s) in ${r.checked}${signed}\n` +
    r.problems.map((p) => `    ${p.recordId}  ${p.kind}: ${p.detail}\n`).join('')
  );
}

function renderManifestVerify(m: ManifestVerification): string {
  if (m.checked === 0) return '  Artifact manifests: none sealed yet\n';
  const signed = m.signed > 0 ? `, ${m.signed} signed` : '';
  if (m.problems.length === 0) {
    return `✓ Artifact manifests: ${m.checked} verified${signed}\n`;
  }
  return (
    `✗ Artifact manifests: ${m.problems.length} problem(s) in ${m.checked}${signed}\n` +
    m.problems.map((p) => `    ${p.workflowId}  ${p.kind}: ${p.detail}\n`).join('')
  );
}

function renderResultsVerify(r: ResultsVerification): string {
  if (r.valid) {
    const lines = [
      `✓ Results verified: ${r.attestedRuns} run(s), ${r.attestedResults} test result(s) match their recorded hashes`,
    ];
    if (r.legacyRuns > 0) {
      lines.push(
        `  ${r.legacyRuns} older run(s) have no per-test hashes (recorded before results attestation);`,
        '  their status and totals match the audit log, but individual results are not covered.',
      );
    }
    return lines.join('\n') + '\n';
  }
  const lines = ['✗ Results changed after they were recorded:'];
  for (const m of r.mismatches) {
    const what = m.testName !== undefined ? `${m.testName} — ${m.detail}` : m.detail;
    lines.push(`  run ${m.runId} (workflow ${m.workflowId}): ${what}`);
  }
  return lines.join('\n') + '\n';
}

function renderWorkflowDetail(workflowId: string, entries: AuditEntry[]): string {
  if (entries.length === 0) {
    return `workflow: ${workflowId}\n(no audit entries — workflow id not found?)\n`;
  }
  const lines: string[] = [`workflow: ${workflowId}`, ''];
  for (const e of entries) {
    const skill = e.skillId !== null ? ` [${e.skillId}]` : '';
    lines.push(`  ${e.timestamp}  ${e.event.padEnd(28)} ${e.phase}${skill}`);
  }
  lines.push('');
  lines.push(`(${entries.length} entries)`);
  return lines.join('\n') + '\n';
}

function renderVerify(
  result: { valid: boolean; totalChecked: number; brokenAt?: string; reason?: string },
  genesis: string,
  latest: string,
): string {
  if (result.valid) {
    return [
      `✓ Chain verified: ${result.totalChecked} entries`,
      `  Genesis hash: ${genesis}`,
      `  Latest hash:  ${latest}`,
      // Only the hash links: a rewritten log re-links cleanly and is caught by
      // the signature and anchor checks below, so don't claim "no tampering"
      // first (live test).
      `  Hash links intact; signature and anchor checks follow.`,
      '',
    ].join('\n');
  }
  return [
    `✗ Chain integrity FAILED at entry ${result.brokenAt ?? '(unknown)'}`,
    `  ${result.reason ?? 'unspecified'}`,
    `  Verified ${result.totalChecked} entries before failure.`,
    '',
  ].join('\n');
}

export async function runHistory(opts: HistoryCommandOptions): Promise<HistoryCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.history.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const workflowsRepo = new WorkflowsRepository(storage.db);
  const runsRepo = new RunsRepository(storage.db);

  // Mode resolution priority: --verify > --export > --workflow > list.
  // (--verify and --export are mutually exclusive and supersede the
  // narrower views.)
  try {
    if (opts.suggestions === true) {
      // QAIRA.md suggestion storage/retrieval isn't wired up in v0.1.
      // Rather than silently printing nothing (hard rule #9: no silent
      // failures), say so clearly. The writing skill DOES surface
      // suggestions inline at `qaira test` time today.
      if (!opts.quiet && opts.json !== true) {
        process.stdout.write(
          'Pending QAIRA.md suggestions are not available in this version.\n' +
            'Suggestions are surfaced inline when you run `qaira test`.\n',
        );
      }
      return { exitCode: ExitCode.SUCCESS };
    }
    if (opts.verify === true) {
      const chain = auditLogger.verifyChain();
      const allEntries = auditLogger.listEntries();
      const genesis = allEntries[0]?.prevHash ?? '0'.repeat(64);
      const latest = allEntries.at(-1)?.hash ?? '0'.repeat(64);
      // The chain protects audit_log; results live in ordinary tables, so
      // they are checked against the hashes the chain recorded (defect 1).
      const results = verifyRunResults(storage.db, auditLogger);
      // The chain alone can be recomputed by anyone who can write the file;
      // the signed head, the triggers, and an exported anchor are what catch
      // that (defect 2).
      const signature = auditLogger.anchorSignature();
      const missingTriggers = findMissingAppendOnlyTriggers(storage.db);
      let exportedAnchor: { path: string; valid: boolean; reason?: string } | undefined;
      if (opts.anchorPath !== undefined) {
        const anchorFile = path.resolve(cwd, opts.anchorPath);
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(anchorFile, 'utf8'));
        } catch (err) {
          parsed = null;
          exportedAnchor = {
            path: opts.anchorPath,
            valid: false,
            reason: `cannot read the anchor file: ${(err as Error).message}`,
          };
        }
        if (exportedAnchor === undefined) {
          exportedAnchor = { path: opts.anchorPath, ...auditLogger.verifyExportedAnchor(parsed) };
        }
      }
      // Sealed per-workflow artifact manifests: files, audit record, signature.
      const signing = manifestSigning(cwd);
      const manifests = verifyWorkflowManifests({
        storage,
        auditLogger,
        projectRoot: cwd,
        ...(signing.publicKey !== undefined ? { publicKey: signing.publicKey } : {}),
        requireSignature: signing.enabled,
      });
      // Review decisions: bound proposal, audit record, signature.
      const reviews = verifyReviewRecords({
        storage,
        auditLogger,
        ...(signing.publicKey !== undefined ? { publicKey: signing.publicKey } : {}),
        requireSignature: signing.enabled,
      });
      // The head is vouched for by its signature, or by an anchor exported
      // elsewhere; without either, a full rewrite can't be told apart (V6-13).
      const signatureChecked = signature.status === 'verified';
      const headTrusted = signatureChecked || exportedAnchor?.valid === true;
      const result = {
        ...chain,
        signatureChecked,
        headTrusted,
        results,
        signature,
        missingTriggers,
        ...(exportedAnchor !== undefined ? { exportedAnchor } : {}),
        manifests,
        reviews,
      };
      if (!opts.quiet) {
        if (opts.json === true) {
          process.stdout.write(
            JSON.stringify({ ...result, genesisHash: genesis, latestHash: latest }) + '\n',
          );
        } else {
          process.stdout.write(renderVerify(chain, genesis, latest));
          process.stdout.write(renderIntegrity(signature, missingTriggers, exportedAnchor));
          process.stdout.write(renderResultsVerify(results));
          process.stdout.write(renderManifestVerify(manifests));
          process.stdout.write(renderReviewVerify(reviews));
        }
      }
      const ok =
        chain.valid &&
        results.valid &&
        manifests.problems.length === 0 &&
        reviews.problems.length === 0 &&
        !BAD_SIGNATURE.has(signature.status) &&
        (opts.requireSignature !== true || headTrusted) &&
        missingTriggers.length === 0 &&
        (exportedAnchor?.valid ?? true);
      if (
        !ok &&
        opts.requireSignature === true &&
        !headTrusted &&
        !opts.quiet &&
        opts.json !== true
      ) {
        process.stdout.write(
          '✗ --require-signature: the chain head is not vouched for (no audit key, no valid anchor).\n',
        );
      }
      return {
        exitCode: ok ? ExitCode.SUCCESS : ExitCode.USER_ERROR,
        verify: result,
      };
    }

    if (opts.exportAnchorPath !== undefined) {
      // Never export a head that doesn't verify: an anchor vouches for history.
      const chain = auditLogger.verifyChain();
      const signature = auditLogger.anchorSignature();
      if (!chain.valid || BAD_SIGNATURE.has(signature.status)) {
        const reason = !chain.valid ? (chain.reason ?? 'audit chain is broken') : signature.detail;
        return {
          exitCode: ExitCode.USER_ERROR,
          error: {
            code: 'qaira.history.anchor_untrusted',
            message: `Not exporting an anchor for a log that does not verify: ${reason}. Run \`qaira history --verify\`.`,
          },
        };
      }
      const anchor = auditLogger.exportAnchor();
      const absPath = path.resolve(cwd, opts.exportAnchorPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, JSON.stringify(anchor, null, 2) + '\n');
      if (!opts.quiet && opts.json !== true) {
        process.stdout.write(
          `Exported anchor (${anchor.count} entries${anchor.signature !== undefined ? ', signed' : ', unsigned: no audit key'}) to ${path.relative(cwd, absPath)}\n` +
            'Store it outside this machine (commit it, or keep it as a CI artifact); check later with\n' +
            `  qaira history --verify --anchor ${path.relative(cwd, absPath)}\n`,
        );
      }
      return { exitCode: ExitCode.SUCCESS, exportedAnchor: anchor };
    }

    if (opts.exportPath !== undefined) {
      const entries = auditLogger.listEntries();
      const absPath = path.resolve(cwd, opts.exportPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      const lines = entries.map((e) => JSON.stringify(e)).join('\n');
      writeFileSync(absPath, lines + (entries.length > 0 ? '\n' : ''));
      if (!opts.quiet) {
        process.stdout.write(
          `Exported ${entries.length} audit entries to ${path.relative(cwd, absPath)}\n`,
        );
      }
      return {
        exitCode: ExitCode.SUCCESS,
        entries,
        exportPath: absPath,
      };
    }

    // --abandon: close a workflow nobody is running (v0.6 recovery).
    if (opts.abandon !== undefined) {
      const closed = abandonWorkflow({ storage, auditLogger, workflowId: opts.abandon });
      if (closed.status !== 'abandoned') {
        return {
          exitCode: ExitCode.USER_ERROR,
          error: {
            code:
              closed.status === 'not_found'
                ? 'qaira.history.workflow_not_found'
                : closed.status === 'finished'
                  ? 'qaira.history.workflow_finished'
                  : 'qaira.history.workflow_active',
            message: closed.detail,
          },
        };
      }
      if (!opts.quiet && opts.json !== true) {
        process.stdout.write(
          `✓ Closed workflow ${closed.workflow.id} (${closed.workflow.command}); it is now aborted.` +
            (closed.expiredGates > 0
              ? ` ${closed.expiredGates} pending review gate(s) expired.`
              : '') +
            '\n',
        );
      }
      return {
        exitCode: ExitCode.SUCCESS,
        workflows: [historyRow(closed.workflow, null)],
      };
    }

    // F6: --last resolves to the most recent workflow's id, then
    // falls through to the same detail-view path as --workflow <id>.
    let workflowIdForDetail: string | undefined = opts.workflowId;
    if (workflowIdForDetail === undefined && opts.last === true) {
      const latest = workflowsRepo.list({ limit: 1 })[0];
      if (latest === undefined) {
        if (!opts.quiet) {
          process.stdout.write('(no workflows yet)\n');
        }
        return { exitCode: ExitCode.SUCCESS, workflows: [] };
      }
      workflowIdForDetail = latest.id;
    }

    if (workflowIdForDetail !== undefined) {
      // An unknown id is a user error, not an empty success (live test).
      const detailWorkflow = workflowsRepo.findById(workflowIdForDetail);
      if (detailWorkflow === null) {
        return {
          exitCode: ExitCode.USER_ERROR,
          error: {
            code: 'qaira.history.workflow_not_found',
            message: `no workflow with id ${workflowIdForDetail} — \`qaira history\` lists them.`,
          },
        };
      }
      const entries = auditLogger.listEntries({ workflowId: workflowIdForDetail });
      if (!opts.quiet) {
        if (opts.json === true) {
          for (const e of entries) process.stdout.write(JSON.stringify(e) + '\n');
        } else {
          process.stdout.write(renderWorkflowDetail(workflowIdForDetail, entries));
          // How to get a stuck or waiting workflow moving again (v0.6).
          const stalled = isAbandoned(
            detailWorkflow,
            workflowsRepo.leaseExpiresAt(detailWorkflow.id),
            new Date(),
          );
          if (stalled || detailWorkflow.status === 'blocked') {
            process.stdout.write(
              `\n${stalled ? 'Abandoned: no process has worked on this workflow recently.\n' : ''}` +
                `${recoveryGuidance(detailWorkflow)}\n`,
            );
          }
        }
      }
      return { exitCode: ExitCode.SUCCESS, entries };
    }

    // Default: list-mode.
    const listOpts: Parameters<typeof workflowsRepo.list>[0] = {
      limit: opts.limit ?? 20,
    };
    // `abandoned` is a derived status: list running ones, then keep the stalled.
    const onlyAbandoned = opts.status === 'abandoned';
    if (opts.status !== undefined) {
      listOpts.status =
        opts.status in STORED_STATUS
          ? STORED_STATUS[opts.status as HistoryStatus]
          : (opts.status as WorkflowStatus);
    }
    if (opts.since !== undefined) {
      const sinceIso = parseSinceToIso(opts.since);
      if (sinceIso === null) {
        return {
          exitCode: ExitCode.USER_ERROR,
          error: {
            code: 'qaira.history.bad_since',
            message: `--since=${opts.since} is not a recognised duration (use e.g. 30m, 2h, 1d).`,
          },
        };
      }
      listOpts.sinceIso = sinceIso;
    }

    const stored = workflowsRepo.list(listOpts);
    // F2: pre-load the latest run row per workflow so the table can
    // show a TESTS column. A workflow may have multiple runs over
    // its lifetime (re-runs); `listByWorkflow` returns them
    // most-recent-first, so [0] is the latest.
    const latestRunByWorkflow = new Map<string, RunRow>();
    for (const w of stored) {
      const runs = runsRepo.listByWorkflow(w.id);
      if (runs.length > 0) latestRunByWorkflow.set(w.id, runs[0]!);
    }
    // Cost comes from the audit log, which records every model call. The row's
    // cost is written only by the orchestrator at a terminal transition, so it
    // read $0.00 for fix, a11y, snapshot and blocked workflows (live test).
    const costs = new CostTracker(storage.db);
    const now = new Date();
    const workflows = stored
      .map((w) => {
        const spent = costs.current(w.id);
        const cost = spent.calls > 0 ? { tokens: spent.tokens, usdCents: spent.usdCents } : w.cost;
        const stalled = isAbandoned(w, workflowsRepo.leaseExpiresAt(w.id), now);
        return historyRow({ ...w, cost }, latestRunByWorkflow.get(w.id) ?? null, stalled);
      })
      .filter((w) => !onlyAbandoned || w.status === 'abandoned');
    if (!opts.quiet) {
      if (opts.json === true) {
        for (const w of workflows) process.stdout.write(JSON.stringify(w) + '\n');
      } else {
        const changedRuns = new Set(
          verifyRunResults(storage.db, auditLogger).mismatches.map((m) => m.runId),
        );
        process.stdout.write(renderListTable(workflows, latestRunByWorkflow, changedRuns));
      }
    }
    return { exitCode: ExitCode.SUCCESS, workflows };
  } finally {
    if (ownsStorage) storage.close();
  }
}
