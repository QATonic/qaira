import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  createGeneratedTestPreparer,
  currentHealProposal,
  decideReview,
  failureReasonCode,
  gateProposal,
  gateSummary,
  GatesRepository,
  latestSkillOutput,
  openReview,
  Orchestrator,
  ReviewRecordsRepository,
  Storage,
  VisualBaselinesRepository,
  VisualDiffsRepository,
  WorkflowsRepository,
  type HealProposal,
  type LlmClientLike,
  type OrchestratorEvent,
  type OrchestratorEventListener,
  type ReviewSigning,
} from '@qaira/runtime';
import {
  type Gate,
  type ReviewKind,
  type ReviewRecord,
  type VisualBaseline,
  type VisualDiff,
} from '@qaira/shared';
import { skills } from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import {
  API_KEY_MISSING,
  keyRejectedError,
  llmKeyCheck,
  resolveLlmClient,
  type LlmConfigSlice,
} from '../llm.js';
import { reviewSigner } from '../manifest-seal.js';
import type { GateReviewAction } from '../ui/GateReview.js';
import { getQairaVersion } from '../version.js';
import type { FixCommandOptions } from './fix.js';
import { decideVisualReview, openVisualReview } from './snapshot-review.js';
import { renderTextLine } from './test.js';

export interface ReviewCommandOptions {
  cwd?: string;
  /** Restrict to one workflow's pending reviews. */
  workflowId?: string;
  /** Restrict to one kind: workflow gates, queued fixes, or visual changes. */
  kind?: ReviewKind;
  /** Print the queue and decide nothing. */
  list?: boolean;
  /** Approve one item (review id, gate id, visual diff id or fix workflow id). */
  approve?: string;
  /** Reject one item (same ids as `approve`). */
  reject?: string;
  /** Reason recorded with an `approve`/`reject` decision. */
  reason?: string;
  /** Non-interactive bail (mirrors snapshot review). */
  nonInteractive?: boolean;
  /** Approve ALL pending workflow gates without prompting (CI-friendly bulk approve). */
  autoApprove?: boolean;
  /** Skip the LLM-resume step after approving — useful in tests. */
  skipResume?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Inject Storage for tests. */
  storage?: Storage;
  /** Inject the LLM client used by the post-approve workflow resume. */
  llm?: LlmClientLike;
  /** Test injection — replaces the Ink render loop. */
  decideForTests?: (gate: Gate) => GateReviewAction;
  /** Test injection for applying an approved fix (re-run adapter, page capture). */
  fixDeps?: Pick<FixCommandOptions, 'executionAdapter' | 'capturePageSnapshot'>;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

/** One entry of the unified review queue, as `--list` reports it. */
export type ReviewQueueEntry = {
  reviewId: string;
  kind: ReviewKind;
  workflowId: string;
  subjectId: string;
  summary: string;
  proposalHash: string;
  createdAt: string;
};

export interface ReviewCommandResult {
  exitCode: ExitCode;
  /** `gateId` is the decided subject: the gate, the visual diff, or the fix workflow. */
  decisions: Array<{
    gateId: string;
    action: GateReviewAction;
    kind: ReviewKind;
    reviewId: string;
  }>;
  approvedAny: boolean;
  resumedWorkflows: string[];
  /** The pending queue (`--list`). */
  queue?: ReviewQueueEntry[];
  error?: { code: string; message: string; requestId?: string };
}

type QueueItem =
  | { kind: 'gate'; record: ReviewRecord; gate: Gate }
  | { kind: 'heal'; record: ReviewRecord; proposal: HealProposal }
  | { kind: 'visual'; record: ReviewRecord; diff: VisualDiff; baseline: VisualBaseline };

const subjectOf = (item: QueueItem): string =>
  item.kind === 'gate' ? item.gate.id : item.record.subjectId;

/**
 * Collect everything waiting for a decision, each with its review record
 * bound to the proposal as it is now: pending gates, queued fixes whose
 * workflow still waits, and pending visual diffs.
 */
function buildQueue(
  cwd: string,
  storage: Storage,
  filter: { workflowId?: string; kind?: ReviewKind },
): QueueItem[] {
  const items: QueueItem[] = [];
  const reviews = new ReviewRecordsRepository(storage.db);
  const want = (kind: ReviewKind): boolean => filter.kind === undefined || filter.kind === kind;
  if (want('gate')) {
    for (const gate of new GatesRepository(storage.db).listPending(filter.workflowId)) {
      // A gate opened before review records existed gets one for its output now.
      const record =
        reviews.currentForSubject('gate', gate.id) ??
        openReview({
          storage,
          workflowId: gate.workflowId,
          kind: 'gate',
          subjectId: gate.id,
          summary: gateSummary(gate.gateType, gate.payload),
          proposal: gateProposal(
            gate.gateType,
            gate.skillId,
            latestSkillOutput(storage, gate.workflowId, gate.skillId),
          ),
        });
      items.push({ kind: 'gate', record, gate });
    }
  }
  if (want('heal')) {
    const workflows = new WorkflowsRepository(storage.db);
    for (const record of reviews.listPending({
      kind: 'heal',
      ...(filter.workflowId !== undefined ? { workflowId: filter.workflowId } : {}),
    })) {
      // A fix workflow closed some other way (history --abandon) no longer waits.
      if (workflows.findById(record.workflowId)?.status !== 'blocked') continue;
      items.push({ kind: 'heal', record, proposal: record.proposal as HealProposal });
    }
  }
  if (want('visual')) {
    const baselines = new VisualBaselinesRepository(storage.db);
    for (const diff of new VisualDiffsRepository(storage.db).listPending(filter.workflowId)) {
      const baseline = baselines.findById(diff.baselineId);
      if (baseline === null) continue; // orphan: `snapshot review` cleans these up
      items.push({
        kind: 'visual',
        record: openVisualReview(cwd, storage, diff, baseline),
        diff,
        baseline,
      });
    }
  }
  return items;
}

/** The queue item as a gate-shaped card for the review TUI and test deciders. */
function displayGate(item: QueueItem): Gate {
  if (item.kind === 'gate') return item.gate;
  const base = {
    id: item.record.id,
    workflowId: item.record.workflowId,
    requiredAction: 'review' as const,
    status: 'pending' as const,
    resolvedBy: null,
    resolutionReason: null,
    createdAt: item.record.createdAt,
    resolvedAt: null,
  };
  if (item.kind === 'heal') {
    const { fix } = item.proposal.heal;
    return {
      ...base,
      skillId: 'heal.locator',
      gateType: 'healing_review',
      riskLevel: 'MEDIUM',
      confidence: fix.confidence,
      payload: {
        file: item.proposal.patchFile,
        oldLocator: fix.oldLocator,
        newLocator: fix.newLocator,
        reasoning: fix.reasoning,
      },
    };
  }
  const c = item.diff.classification;
  return {
    ...base,
    skillId: 'visual.diff',
    gateType: 'visual_review',
    riskLevel: c?.verdict === 'regression' ? 'HIGH' : 'MEDIUM',
    confidence: c?.confidence ?? 0,
    payload: {
      target: `${item.baseline.name}@${item.baseline.viewport}`,
      changed: `${item.diff.percentageChanged.toFixed(2)}%`,
      verdict: c?.verdict ?? 'unclassified',
      currentImage: item.diff.currentImagePath,
      diffImage: item.diff.diffImagePath,
      reasoning: c?.reasoning ?? null,
    },
  };
}

function queueEntry(item: QueueItem): ReviewQueueEntry {
  return {
    reviewId: item.record.id,
    kind: item.kind,
    workflowId: item.record.workflowId,
    subjectId: subjectOf(item),
    summary: item.record.summary,
    proposalHash: item.record.proposalHash,
    createdAt: item.record.createdAt,
  };
}

function renderQueue(entries: ReviewQueueEntry[]): string {
  if (entries.length === 0) return 'Nothing is waiting for review.\n';
  const lines = entries.map(
    (e) => `  ${e.reviewId}  ${e.kind.padEnd(6)}  ${e.workflowId.slice(0, 8)}…  ${e.summary}`,
  );
  return (
    `${entries.length} waiting for review:\n${lines.join('\n')}\n` +
    'Decide with `qaira review` or `qaira review --approve|--reject <id> [--reason <text>]`.\n'
  );
}

/**
 * Apply a gate decision: persist the gates row update + audit, then (for
 * approve) trigger the workflow's resumption.
 *
 * The orchestrator's `resumeWorkflow` re-enters the FSM at the
 * blocked state. The gate handler short-circuits via the resolved
 * row → continues past the gate.
 */
async function applyDecision(args: {
  gate: Gate;
  action: GateReviewAction;
  gatesRepo: GatesRepository;
  auditLogger: AuditLogger;
  orchestrator: Orchestrator;
  skipResume: boolean;
  reason?: string;
  /** Progress of the resumed workflow (skill lines, grounding warnings). */
  onEvent?: OrchestratorEventListener;
}): Promise<{
  resumed: boolean;
  /** The resumed workflow's status, e.g. blocked again at the next gate. */
  status?: string;
  error?: { code: string; message: string; requestId?: string };
}> {
  const { gate, action, gatesRepo, auditLogger, orchestrator, skipResume } = args;
  const resumeOpts = args.onEvent !== undefined ? { onEvent: args.onEvent } : {};
  const now = new Date().toISOString();

  if (action === 'skip') {
    // Leave the gate pending — the user gets to review it again next
    // time. No audit (audit-log noise hurts more than it helps for
    // skips).
    return { resumed: false };
  }

  if (action === 'reject') {
    gatesRepo.resolve(gate.id, {
      status: 'rejected',
      resolvedBy: 'human',
      resolutionReason: args.reason ?? 'rejected via qaira review',
      resolvedAt: now,
    });
    auditLogger.append({
      workflowId: gate.workflowId,
      phase: gate.gateType === 'design_review' ? 'DESIGN' : 'WRITING',
      skillId: gate.skillId,
      event: 'gate.rejected',
      payload: { gateType: gate.gateType, gateId: gate.id, by: 'human' },
      actor: 'human',
    });
    if (skipResume) return { resumed: false };
    // Resume so the gate handler fails the workflow as a rejection. Left
    // "blocked" it had no pending gate and could only fail later with a
    // confusing exit code (OpenAI live run). No model call happens: the gate
    // handler stops at the rejected row.
    const rejected = await orchestrator.resumeWorkflow(gate.workflowId, resumeOpts);
    return { resumed: true, status: rejected.status };
  }

  // action === 'approve'
  gatesRepo.resolve(gate.id, {
    status: 'approved',
    resolvedBy: 'human',
    resolutionReason: args.reason ?? 'approved via qaira review',
    resolvedAt: now,
  });
  auditLogger.append({
    workflowId: gate.workflowId,
    phase: gate.gateType === 'design_review' ? 'DESIGN' : 'WRITING',
    skillId: gate.skillId,
    event: 'gate.approved',
    payload: { gateType: gate.gateType, gateId: gate.id, by: 'human' },
    actor: 'human',
  });

  if (skipResume) return { resumed: false };

  // Resume the workflow — the orchestrator re-enters the FSM at the
  // blocked state and the gate handler short-circuits via the
  // resolved row.
  const result = await orchestrator.resumeWorkflow(gate.workflowId, resumeOpts);
  if (result.status === 'failed')
    return {
      resumed: true,
      error: keyRejectedError(auditLogger, gate.workflowId, result.blockedReason) ?? {
        code: failureReasonCode(result.blockedReason) ?? 'qaira.review.workflow_failed',
        message: result.blockedReason ?? 'Resumed workflow failed.',
      },
    };
  return { resumed: true, status: result.status };
}

const CHANGED_NOTE = 'changed since it was proposed — not applied; review it again';

export async function runReview(opts: ReviewCommandOptions): Promise<ReviewCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  const fail = (code: string, message: string): ReviewCommandResult => ({
    exitCode: ExitCode.USER_ERROR,
    decisions: [],
    approvedAny: false,
    resumedWorkflows: [],
    error: { code, message },
  });
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return fail(
      'qaira.review.not_initialized',
      `${cwd} is not a Qaira project — run \`qaira init\` first.`,
    );
  }
  if (opts.approve !== undefined && opts.reject !== undefined) {
    return fail(
      'qaira.review.conflicting_decisions',
      'Pass either --approve or --reject, not both.',
    );
  }
  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const gatesRepo = new GatesRepository(storage.db);
  const llmConfig = loadCommandConfig(cwd, opts.configSelection).llm as LlmConfigSlice;
  const llm = resolveLlmClient(opts.llm, llmConfig);
  const signing: ReviewSigning | undefined = reviewSigner(cwd, opts.configSelection);

  try {
    // An unknown --workflow is a typo, not "nothing pending" (OpenAI live run).
    if (
      opts.workflowId !== undefined &&
      storage.db.prepare('SELECT 1 FROM workflows WHERE id = ?').get(opts.workflowId) === undefined
    ) {
      return fail(
        'qaira.review.workflow_not_found',
        `No workflow with id "${opts.workflowId}". See \`qaira history\` for ids.`,
      );
    }
    const single = opts.approve ?? opts.reject;
    const queue = buildQueue(cwd, storage, {
      ...(opts.workflowId !== undefined ? { workflowId: opts.workflowId } : {}),
      // A single decision finds its item whatever --kind says.
      ...(opts.kind !== undefined && single === undefined ? { kind: opts.kind } : {}),
    });

    if (opts.list === true) {
      const entries = queue.map(queueEntry);
      if (opts.quiet !== true && opts.json !== true) process.stdout.write(renderQueue(entries));
      return {
        exitCode: ExitCode.SUCCESS,
        decisions: [],
        approvedAny: false,
        resumedWorkflows: [],
        queue: entries,
      };
    }

    let pending = queue;
    if (single !== undefined) {
      const match = queue.find((item) => item.record.id === single || subjectOf(item) === single);
      if (match === undefined) {
        return fail(
          'qaira.review.not_found',
          `Nothing waiting for review with id "${single}". See \`qaira review --list\`.`,
        );
      }
      pending = [match];
    } else if (opts.autoApprove === true) {
      // --auto-approve covers workflow gates only: fixes and visual changes edit
      // files and baselines, so they are decided one by one.
      pending = queue.filter((item) => item.kind === 'gate');
    }

    if (pending.length === 0) {
      if (opts.quiet !== true) {
        process.stdout.write(
          opts.autoApprove === true ? 'No pending gates.\n' : 'Nothing is waiting for review.\n',
        );
      }
      return {
        exitCode: ExitCode.SUCCESS,
        decisions: [],
        approvedAny: false,
        resumedWorkflows: [],
      };
    }
    // Approving a gate resumes model work; rejecting and skipping do not. Without a
    // key, an approval is refused before the gate is touched (defect 4).
    const keyCheck = llmKeyCheck(opts.llm, llmConfig);
    const needsKey = !keyCheck.ok && opts.skipResume !== true;
    let keyError: ReviewCommandResult['error'];

    // Decision source: --approve/--reject decide one item; --auto-approve approves
    // every pending gate (CI-friendly); a test may inject decideForTests; otherwise
    // we need a TTY.
    const decide: ((gate: Gate) => GateReviewAction) | undefined =
      opts.approve !== undefined
        ? () => 'approve'
        : opts.reject !== undefined
          ? () => 'reject'
          : opts.autoApprove === true
            ? () => 'approve'
            : opts.decideForTests;

    // Without a terminal the Ink review cannot read keys (it crashed in raw
    // mode, OpenAI live run), so it needs a decision source.
    if ((opts.nonInteractive === true || process.stdin.isTTY !== true) && decide === undefined) {
      return fail(
        'qaira.review.requires_tty',
        'qaira review needs an interactive terminal — pass --approve <id> or --reject <id> ' +
          '(see --list), --auto-approve to approve all pending gates, or run without ' +
          '--non-interactive.',
      );
    }

    const orchestrator = new Orchestrator({
      prepareGeneratedTests: createGeneratedTestPreparer({ cwd, version: getQairaVersion() }),
      storage,
      auditLogger,
      llm,
      skills,
    });

    const decisions: ReviewCommandResult['decisions'] = [];
    const resumedSet = new Set<string>();
    let approvedAny = false;
    let resumeError: ReviewCommandResult['error'];
    const write = (line: string): void => {
      if (opts.quiet !== true) process.stdout.write(line);
    };
    const glyphFor = (action: GateReviewAction): string =>
      action === 'approve' ? '✓' : action === 'reject' ? '✗' : '○';
    const reason = opts.reason;

    const decideGate = async (
      item: Extract<QueueItem, { kind: 'gate' }>,
      action: GateReviewAction,
    ): Promise<void> => {
      const { gate } = item;
      if (action === 'approve' && needsKey && !keyCheck.ok) {
        keyError = { code: API_KEY_MISSING, message: keyCheck.message };
        // The key message itself is printed once, as the command's error.
        write(`○ ${gate.gateType} (${gate.workflowId.slice(0, 8)}…): left pending (no API key)\n`);
        return;
      }
      if (action !== 'skip') {
        // Bind the decision to the gated output as it is now.
        const recorded = decideReview({
          storage,
          auditLogger,
          recordId: item.record.id,
          decision: action === 'approve' ? 'approved' : 'rejected',
          decidedBy: 'human',
          actor: 'human',
          reason: reason ?? null,
          currentProposal: gateProposal(
            gate.gateType,
            gate.skillId,
            latestSkillOutput(storage, gate.workflowId, gate.skillId),
          ),
          ...(signing !== undefined ? { signing } : {}),
        });
        if (!recorded.ok && recorded.reason === 'proposal_changed') {
          write(`○ ${gate.gateType} (${gate.workflowId.slice(0, 8)}…): ${CHANGED_NOTE}\n`);
          return;
        }
      }
      const { resumed, status, error } = await applyDecision({
        gate,
        action,
        gatesRepo,
        auditLogger,
        orchestrator,
        skipResume: opts.skipResume === true,
        ...(reason !== undefined ? { reason } : {}),
        // Writing runs after an approved design gate: show its progress and
        // grounding warnings, as `qaira test` does (OpenAI live run).
        ...(opts.quiet !== true && opts.json !== true
          ? {
              onEvent: (event: OrchestratorEvent) => {
                if (event.kind !== 'skill_completed') return;
                const line = renderTextLine(event);
                if (line !== null) process.stdout.write(line);
              },
            }
          : {}),
      });
      decisions.push({ gateId: gate.id, action, kind: 'gate', reviewId: item.record.id });
      if (error) resumeError = error;
      if (action === 'approve') approvedAny = true;
      if (resumed) resumedSet.add(gate.workflowId);
      const resumeNote = error
        ? ` (workflow failed: ${error.message})`
        : resumed
          ? // Say where it stopped: it can block again at the next gate (live test).
            status === 'blocked'
            ? ' (workflow resumed; now waiting at the next gate — run `qaira review` again)'
            : status === 'succeeded'
              ? ' (workflow resumed and completed)'
              : ' (workflow resumed)'
          : '';
      write(
        `${glyphFor(action)} ${gate.gateType} (${gate.workflowId.slice(0, 8)}…): ${action}${resumeNote}\n`,
      );
    };

    const decideHeal = async (
      item: Extract<QueueItem, { kind: 'heal' }>,
      action: GateReviewAction,
    ): Promise<void> => {
      const { record, proposal } = item;
      const label = `fix in ${proposal.patchFile} (${record.workflowId.slice(0, 8)}…)`;
      if (action === 'skip') {
        write(`○ ${label}: skip\n`);
        return;
      }
      const { closeQueuedFix, runFix } = await import('./fix.js');
      const recorded = decideReview({
        storage,
        auditLogger,
        recordId: record.id,
        decision: action === 'approve' ? 'approved' : 'rejected',
        decidedBy: 'human',
        actor: 'human',
        reason: reason ?? null,
        currentProposal: currentHealProposal(cwd, proposal),
        ...(signing !== undefined ? { signing } : {}),
      });
      if (!recorded.ok) {
        if (recorded.reason === 'proposal_changed') {
          closeQueuedFix(
            storage,
            auditLogger,
            record.workflowId,
            `qaira.fix.proposal_changed: ${proposal.patchFile} changed after the fix was proposed`,
          );
          write(`○ ${label}: ${proposal.patchFile} ${CHANGED_NOTE} (run \`qaira fix\` again)\n`);
        }
        return;
      }
      decisions.push({ gateId: record.subjectId, action, kind: 'heal', reviewId: record.id });
      resumedSet.add(record.workflowId);
      if (action === 'reject') {
        closeQueuedFix(
          storage,
          auditLogger,
          record.workflowId,
          `qaira.review.rejected: ${reason ?? 'fix rejected in review'}`,
        );
        write(`✗ ${label}: reject (the file is unchanged)\n`);
        return;
      }
      approvedAny = true;
      write(`✓ ${label}: approve — applying and re-running the test\n`);
      const fixed = await runFix({
        cwd,
        storage,
        llm,
        approvedReviewId: record.id,
        quiet: opts.quiet === true || opts.json === true,
        ...(opts.configSelection !== undefined ? { configSelection: opts.configSelection } : {}),
        ...opts.fixDeps,
      });
      if (fixed.exitCode !== ExitCode.SUCCESS) {
        resumeError = fixed.error ?? {
          code: 'qaira.review.fix_failed',
          message: `The approved fix did not pass its re-run (workflow ${record.workflowId}).`,
        };
      }
    };

    const decideVisual = (
      item: Extract<QueueItem, { kind: 'visual' }>,
      action: GateReviewAction,
    ): void => {
      const { diff, baseline } = item;
      const label = `${baseline.name}@${baseline.viewport}`;
      const result = decideVisualReview({
        record: item.record,
        ...(signing !== undefined ? { signing } : {}),
        cwd,
        storage,
        baselineRepo: new VisualBaselinesRepository(storage.db),
        diffRepo: new VisualDiffsRepository(storage.db),
        auditLogger,
        workflowId: diff.workflowId,
        diff,
        baseline,
        action,
        actor: 'human',
        reason: reason ?? 'visual-review:human',
      });
      if (result.changed === true) {
        write(`○ ${label}: ${CHANGED_NOTE}\n`);
        return;
      }
      if (!result.applied) {
        write(`○ ${label}: ${action} (skipped: ${result.reason ?? 'unknown'})\n`);
        return;
      }
      decisions.push({ gateId: diff.id, action, kind: 'visual', reviewId: item.record.id });
      if (action === 'approve') approvedAny = true;
      write(`${glyphFor(action)} ${label}: ${action}\n`);
    };

    const onDecide = async (item: QueueItem, action: GateReviewAction): Promise<void> => {
      if (item.kind === 'gate') await decideGate(item, action);
      else if (item.kind === 'heal') await decideHeal(item, action);
      else decideVisual(item, action);
    };

    const reviewResult = (): ReviewCommandResult => {
      const error = keyError ?? resumeError;
      return {
        exitCode: keyError
          ? ExitCode.LLM_ERROR
          : resumeError
            ? ExitCode.USER_ERROR
            : ExitCode.SUCCESS,
        ...(error ? { error } : {}),
        decisions,
        approvedAny,
        resumedWorkflows: Array.from(resumedSet),
      };
    };

    if (decide !== undefined) {
      // Non-interactive path: a deterministic decision per item, no TUI.
      for (const item of pending) {
        await onDecide(item, decide(displayGate(item)));
      }
      return reviewResult();
    }

    // Production path: render the Ink TUI over the whole queue.
    const [React, { render }, { GateReview }] = await Promise.all([
      import('react'),
      import('ink'),
      import('../ui/GateReview.js'),
    ]);
    const cards = pending.map((item) => ({ item, card: displayGate(item) }));
    const byCard = new Map(cards.map(({ item, card }) => [card, item]));
    await new Promise<void>((resolve) => {
      // The TUI's onDecide callback is sync; we queue async work via
      // a tail-chain on a shared promise so reviewer keypresses don't
      // race ahead of an in-flight workflow resume.
      let chain = Promise.resolve();
      // createElement — calling the component as a function runs its Ink hooks
      // before a render context exists (the snapshot-review crash class).
      const instance = render(
        React.createElement(GateReview, {
          gates: cards.map(({ card }) => card),
          onDecide: (card: Gate, action: GateReviewAction) => {
            const item = byCard.get(card);
            if (item !== undefined) chain = chain.then(() => onDecide(item, action));
          },
          onExit: () => {
            chain.finally(() => {
              instance.unmount();
              resolve();
            });
          },
        }),
      );
      instance
        .waitUntilExit()
        .then(() => resolve())
        .catch(() => resolve());
    });

    return reviewResult();
  } finally {
    if (ownsStorage) storage.close();
  }
}
