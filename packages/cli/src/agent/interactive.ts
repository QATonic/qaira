/**
 * The interactive agent session: `qaira` with no command, in a terminal
 * (docs/internal/QAIRA_Agent_Design.md §7.1). Builds the same session as
 * `qaira -p`, with a person to answer permission prompts, and renders it with
 * Ink until the user quits.
 */
import path from 'node:path';
import type {
  AgentEvent,
  AgentMode,
  PermissionClass,
  PermissionRequest,
  PromptAnswer,
} from '@qaira/runtime';
import { ExitCode } from '../exit-codes.js';
import type { ConfigSelection } from '../config-loader.js';
import type { AgentBridge } from '../ui/AgentSessionView.js';
import { setupAgent, type AgentSetupOptions } from './session-factory.js';

export interface InteractiveOptions {
  cwd?: string;
  mode?: AgentMode;
  allow?: readonly PermissionClass[];
  configSelection?: ConfigSelection;
  /** Continue a saved session (`--continue`, `--resume <id>`). */
  resume?: AgentSetupOptions['resume'];
  version: string;
  // Test seams, passed to the session.
  llm?: AgentSetupOptions['llm'];
  storage?: AgentSetupOptions['storage'];
}

export interface InteractiveResult {
  exitCode: ExitCode;
  workflowId?: string;
  sessionId?: string;
  costUsdCents?: number;
  error?: { code: string; message: string };
}

type Handlers = Parameters<AgentBridge['connect']>[0];

/**
 * Events and prompts can arrive before the view has mounted; hold them until
 * it connects.
 */
function createHub(): {
  connect: AgentBridge['connect'];
  onEvent: (event: AgentEvent) => void;
  ask: (request: PermissionRequest) => Promise<PromptAnswer>;
  notice: (text: string) => void;
} {
  let handlers: Handlers | null = null;
  const pending: Array<(h: Handlers) => void> = [];
  const deliver = (fn: (h: Handlers) => void): void => {
    if (handlers !== null) fn(handlers);
    else pending.push(fn);
  };
  return {
    connect(h) {
      handlers = h;
      for (const fn of pending.splice(0)) fn(h);
    },
    onEvent: (event) => deliver((h) => h.onEvent(event)),
    ask: (request) => new Promise((resolve) => deliver((h) => h.onPrompt(request, resolve))),
    notice: (text) => deliver((h) => h.onNotice(text)),
  };
}

/** Run the interactive session until the user quits. */
export async function runInteractive(opts: InteractiveOptions): Promise<InteractiveResult> {
  const cwd = opts.cwd ?? process.cwd();
  const hub = createHub();
  const built = setupAgent({
    cwd,
    interactive: true,
    prompter: { ask: hub.ask },
    onEvent: hub.onEvent,
    onWarning: hub.notice,
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.allow !== undefined ? { allow: opts.allow } : {}),
    ...(opts.configSelection !== undefined ? { configSelection: opts.configSelection } : {}),
    ...(opts.llm !== undefined ? { llm: opts.llm } : {}),
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
  });
  if (!built.ok) return { exitCode: built.exitCode, error: built.error };
  const { setup } = built;

  // A turn cancelled on exit still finishes writing its audit entries before
  // the database closes.
  let inflight: Promise<unknown> = Promise.resolve();
  const bridge: AgentBridge = {
    connect: hub.connect,
    send: (text, signal) => {
      const sent = setup.session.send(text, signal);
      inflight = sent.catch(() => {});
      return sent;
    },
    reset: () => setup.clear(),
    costUsdCents: () => setup.session.sessionCostUsdCents(),
  };
  // Ink and React load only here, off the CLI's cold-start path.
  const [React, { render }, { AgentSessionView }] = await Promise.all([
    import('react'),
    import('ink'),
    import('../ui/AgentSessionView.js'),
  ]);
  try {
    // createElement — calling the component as a function runs its hooks
    // before a render context exists.
    const instance = render(
      React.createElement(AgentSessionView, {
        bridge,
        workflowId: setup.workflowId,
        sessionId: setup.sessionId,
        ...(setup.resumed !== undefined ? { resumed: setup.resumed } : {}),
        mode: setup.mode,
        model: setup.facts.model,
        project: path.basename(path.resolve(cwd)),
        budgetUsdCents: setup.limits.maxCostUsdCents,
        version: opts.version,
        onExit: () => {},
      }),
      // Ctrl+C stops the running step; the view decides when it quits.
      { exitOnCtrlC: false },
    );
    await instance.waitUntilExit();
    await inflight;
  } catch (err) {
    await setup.finish('failed');
    return {
      exitCode: ExitCode.INTERNAL,
      workflowId: setup.workflowId,
      error: { code: 'qaira.agent.crashed', message: (err as Error).message },
    };
  }
  const costUsdCents = setup.session.sessionCostUsdCents();
  await setup.finish('succeeded');
  process.stderr.write(
    `Session ${setup.sessionId} ended ($${(costUsdCents / 100).toFixed(2)}). ` +
      `Resume it with qaira --resume ${setup.sessionId}; ` +
      `audit trail: qaira history --workflow ${setup.workflowId}\n`,
  );
  return {
    exitCode: ExitCode.SUCCESS,
    workflowId: setup.workflowId,
    sessionId: setup.sessionId,
    costUsdCents,
  };
}
