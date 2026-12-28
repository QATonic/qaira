import { ulid, type Workflow } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import { GatesRepository } from '../storage/repositories/gates.js';
import { WorkflowsRepository } from '../storage/repositories/workflows.js';

/**
 * How long a `running` workflow may go without progress before Qaira calls it
 * abandoned. Longer than the longest single step (a model call is capped at
 * 15 minutes, see QAIRA_LLM_MAX_CALL_MS), so a live process is never flagged.
 */
export const ABANDONED_AFTER_MS = 30 * 60_000;

/** Commands whose workflows resume through `--workflow <id>`. */
const RESUMABLE = new Set(['test', 'run']);

/**
 * Whether no process is working on a `running` workflow: its lease has
 * expired (or it never took one) and it has made no progress for
 * {@link ABANDONED_AFTER_MS}. A crashed or killed process leaves exactly this.
 *
 * @param workflow The workflow row.
 * @param leaseExpiresAt Its lease expiry (ISO), or null when unleased.
 * @param now Current time.
 */
export function isAbandoned(
  workflow: Pick<Workflow, 'status' | 'updatedAt'>,
  leaseExpiresAt: string | null,
  now: Date,
): boolean {
  if (workflow.status !== 'running') return false;
  if (leaseExpiresAt !== null && Date.parse(leaseExpiresAt) > now.getTime()) return false;
  return now.getTime() - Date.parse(workflow.updatedAt) > ABANDONED_AFTER_MS;
}

/**
 * What a user can do about a workflow that is stuck or waiting, as one line:
 * resume it (test and run only), review its gate, or close it.
 *
 * @param workflow The workflow row.
 */
export function recoveryGuidance(workflow: Pick<Workflow, 'id' | 'command' | 'status'>): string {
  const close = `close it: qaira history --abandon ${workflow.id}`;
  if (workflow.status === 'blocked') {
    return `Waiting for review: qaira review --workflow ${workflow.id} (or ${close})`;
  }
  return RESUMABLE.has(workflow.command)
    ? `Resume: qaira ${workflow.command} --workflow ${workflow.id} (or ${close})`
    : `\`qaira ${workflow.command}\` cannot resume; run it again, then ${close}`;
}

export type AbandonWorkflowResult =
  | { status: 'abandoned'; workflow: Workflow; expiredGates: number }
  | { status: 'not_found' | 'finished' | 'active'; detail: string };

/**
 * Close a workflow nobody is running: an abandoned `running` workflow, or one
 * `blocked` at a review gate that the user no longer wants. Takes the
 * workflow's lease first so a concurrent resume cannot run it at the same
 * time, marks it cancelled, expires its pending gates, and audits
 * `workflow.state_changed` + `workflow.cancelled`. Refuses a finished
 * workflow and one still making progress.
 *
 * @param opts.storage Project database.
 * @param opts.auditLogger Audit logger for that database.
 * @param opts.workflowId The workflow to close.
 * @param opts.now Clock, for tests.
 */
export function abandonWorkflow(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  workflowId: string;
  now?: Date;
}): AbandonWorkflowResult {
  const now = opts.now ?? new Date();
  const workflows = new WorkflowsRepository(opts.storage.db);
  const workflow = workflows.findById(opts.workflowId);
  if (workflow === null) {
    return { status: 'not_found', detail: `No workflow with id "${opts.workflowId}".` };
  }
  if (workflow.status !== 'running' && workflow.status !== 'blocked') {
    return {
      status: 'finished',
      detail: `Workflow ${workflow.id} already finished (${workflow.status}); nothing to close.`,
    };
  }
  const leaseExpiresAt = workflows.leaseExpiresAt(workflow.id);
  if (workflow.status === 'running' && !isAbandoned(workflow, leaseExpiresAt, now)) {
    const minutes = Math.round((now.getTime() - Date.parse(workflow.updatedAt)) / 60_000);
    return {
      status: 'active',
      detail:
        `Workflow ${workflow.id} may still be running (last progress ${minutes} min ago). ` +
        `It counts as abandoned after ${ABANDONED_AFTER_MS / 60_000} minutes without progress.`,
    };
  }

  const owner = ulid();
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + 60_000).toISOString();
  if (!workflows.acquireLease(workflow.id, owner, nowIso, leaseUntil)) {
    return {
      status: 'active',
      detail: `Workflow ${workflow.id} is being resumed by another process.`,
    };
  }
  try {
    const gates = new GatesRepository(opts.storage.db);
    const reason = workflow.status === 'blocked' ? 'closed while waiting for review' : 'abandoned';
    // One transaction: gates, workflow row and audit entries change together.
    return opts.storage.db.transaction((): AbandonWorkflowResult => {
      let expiredGates = 0;
      for (const gate of gates.listPending(workflow.id)) {
        gates.resolve(gate.id, {
          status: 'expired',
          resolvedBy: 'human',
          resolutionReason: 'workflow closed with qaira history --abandon',
          resolvedAt: nowIso,
        });
        expiredGates += 1;
      }
      const updated = workflows.update(workflow.id, {
        state: 'cancelled',
        status: 'cancelled',
        blockedReason: `qaira.workflow.abandoned: ${reason} (qaira history --abandon)`,
        finishedAt: nowIso,
      })!;
      opts.auditLogger.append({
        workflowId: workflow.id,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.state_changed',
        payload: { from: workflow.state, to: 'cancelled', reason },
        actor: 'human',
      });
      opts.auditLogger.append({
        workflowId: workflow.id,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.cancelled',
        payload: {
          reason,
          by: 'qaira history --abandon',
          previousStatus: workflow.status,
          previousState: workflow.state,
          expiredGates,
        },
        actor: 'human',
      });
      return { status: 'abandoned', workflow: updated, expiredGates };
    })();
  } finally {
    workflows.releaseLease(workflow.id, owner, new Date().toISOString());
  }
}
