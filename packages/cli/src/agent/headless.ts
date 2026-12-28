/**
 * Headless agent sessions: `qaira -p "<task>"` (docs/internal/QAIRA_Agent_Design.md §7.2).
 * One task, no prompts: a call the permission mode would ask about is refused
 * unless `--allow` covers it. Plain output prints progress to stderr and only
 * the final answer to stdout; `--json` / `--jsonl` use the versioned protocol.
 */
import type { AgentEvent, AgentMode, PermissionClass, TurnResult } from '@qaira/runtime';
import { ExitCode } from '../exit-codes.js';
import type { ConfigSelection } from '../config-loader.js';
import { cleanForTerminal } from './interactive-state.js';
import { setupAgent, type AgentSetupOptions } from './session-factory.js';

export interface HeadlessOptions {
  cwd?: string;
  prompt: string;
  mode?: AgentMode;
  allow?: readonly PermissionClass[];
  json?: boolean;
  quiet?: boolean;
  configSelection?: ConfigSelection;
  /** Continue a saved session (`--continue`, `--resume <id>`). */
  resume?: AgentSetupOptions['resume'];
  cancelSignal?: AbortSignal;
  // Test seams, passed to the session.
  llm?: AgentSetupOptions['llm'];
  storage?: AgentSetupOptions['storage'];
  executionAdapter?: AgentSetupOptions['executionAdapter'];
  /** Where progress lines go (stderr by default). */
  writeProgress?: (line: string) => void;
}

export interface HeadlessResult {
  exitCode: ExitCode;
  workflowId?: string;
  /** The saved session; pass it to `--resume` to continue. */
  sessionId?: string;
  stopReason?: TurnResult['stopReason'];
  text?: string;
  steps?: number;
  costUsdCents?: number;
  toolCalls?: Array<{ tool: string; outcome: string; summary: string }>;
  detail?: string;
  /** Workflows left waiting at a review gate (`qaira review`); set with exit 2. */
  pausedForReview?: string[];
  /** Agent events, for --jsonl. */
  events?: AgentEvent[];
  error?: { code: string; message: string };
}

/** Run one agent task without prompts. */
export async function runHeadless(opts: HeadlessOptions): Promise<HeadlessResult> {
  const events: AgentEvent[] = [];
  const progress =
    opts.quiet === true || opts.json === true
      ? (): void => {}
      : (opts.writeProgress ??
        ((line: string) => process.stderr.write(`${cleanForTerminal(line)}\n`)));
  const built = setupAgent({
    cwd: opts.cwd ?? process.cwd(),
    interactive: false,
    prompt: opts.prompt,
    onEvent: (event) => {
      if (event.type !== 'text_delta') events.push(event);
      if (event.type === 'tool_result') {
        const r = event.report;
        progress(`${r.outcome === 'ok' ? '✓' : r.outcome === 'denied' ? '⊘' : '✗'} ${r.summary}`);
      }
    },
    onWarning: (message) => progress(`warning: ${message}`),
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.allow !== undefined ? { allow: opts.allow } : {}),
    ...(opts.configSelection !== undefined ? { configSelection: opts.configSelection } : {}),
    ...(opts.llm !== undefined ? { llm: opts.llm } : {}),
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
    ...(opts.executionAdapter !== undefined ? { executionAdapter: opts.executionAdapter } : {}),
  });
  if (!built.ok) return { exitCode: built.exitCode, error: built.error };
  const { setup } = built;
  progress(
    `qaira agent · ${setup.mode} · ${setup.facts.model} · session ${setup.sessionId}` +
      (setup.resumed !== undefined
        ? ` (continuing, ${setup.resumed.messages} earlier messages)`
        : ''),
  );

  let turn: TurnResult;
  try {
    turn = await setup.session.send(opts.prompt, opts.cancelSignal);
  } catch (err) {
    await setup.finish('failed');
    return {
      exitCode: ExitCode.INTERNAL,
      workflowId: setup.workflowId,
      sessionId: setup.sessionId,
      error: { code: 'qaira.agent.crashed', message: (err as Error).message },
    };
  }
  // Work left at a review gate is not done: exit 2 even when the model finished
  // its answer, so CI does not read unwritten tests or an unapplied fix as success.
  const pausedForReview = [
    ...new Set(turn.toolCalls.flatMap((c) => c.result.pausedForReview ?? [])),
  ];
  const reviewPending = turn.stopReason === 'end_turn' && pausedForReview.length > 0;
  const exitCode = reviewPending ? ExitCode.GATE_BLOCKED : exitCodeFor(turn);
  const error = reviewPending
    ? {
        code: 'qaira.agent.review_pending',
        message:
          `Waiting for review: workflow ${pausedForReview.join(', ')}. Approve with ` +
          '`qaira review` (or `qaira review --auto-approve` for workflow gates in CI).',
      }
    : { code: `qaira.agent.${turn.stopReason}`, message: turn.detail ?? turn.stopReason };
  await setup.finish(
    turn.stopReason === 'end_turn'
      ? 'succeeded'
      : turn.stopReason === 'cancelled'
        ? 'cancelled'
        : 'failed',
  );
  if (opts.json !== true && opts.quiet !== true && turn.text.length > 0) {
    process.stdout.write(`${cleanForTerminal(turn.text).trim()}\n`);
  }
  if (turn.detail !== undefined) progress(`${turn.stopReason}: ${turn.detail}`);
  if (reviewPending) progress(error.message);
  progress(`(${turn.steps} model calls, $${(turn.costUsdCents / 100).toFixed(2)})`);
  return {
    exitCode,
    workflowId: setup.workflowId,
    sessionId: setup.sessionId,
    stopReason: turn.stopReason,
    text: turn.text,
    steps: turn.steps,
    costUsdCents: turn.costUsdCents,
    toolCalls: turn.toolCalls.map((c) => ({
      tool: c.tool,
      outcome: c.outcome,
      summary: c.summary,
    })),
    ...(turn.detail !== undefined ? { detail: turn.detail } : {}),
    events,
    ...(reviewPending ? { pausedForReview } : {}),
    ...(exitCode !== ExitCode.SUCCESS ? { error } : {}),
  };
}

/**
 * Exit codes keep their meaning (design §7.2): 0 the task finished; 2 it
 * stopped needing the user (step limit or budget; a review gate is handled by
 * the caller); 4 the model call failed;
 * 130 cancelled.
 */
function exitCodeFor(turn: TurnResult): ExitCode {
  switch (turn.stopReason) {
    case 'end_turn':
      return ExitCode.SUCCESS;
    case 'step_limit':
    case 'budget':
      return ExitCode.GATE_BLOCKED;
    case 'cancelled':
      return ExitCode.CANCELLED;
    case 'error':
      return ExitCode.LLM_ERROR;
  }
}
