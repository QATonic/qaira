/**
 * Assemble an agent session from the project's configuration (Qaira 0.2):
 * storage and a workflow row, the model client, the tools, the permission
 * broker and the system prompt. Shared by the headless and interactive
 * front ends, so both run exactly the same agent.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AgentSession,
  AuditLogger,
  buildAgentSystemPrompt,
  checkStorageState,
  createFileTools,
  createObserveTools,
  createPermissionBroker,
  createProjectTool,
  createRunTools,
  defaultModelFor,
  latestSessionId,
  loadProjectMemory,
  loadTranscript,
  Storage,
  ToolRegistry,
  TranscriptError,
  TranscriptRecorder,
  WorkflowsRepository,
  type AgentEvent,
  type AgentLimits,
  type AgentMode,
  type LlmClientLike,
  type LlmMessage,
  type LoadedTranscript,
  type PermissionClass,
  type PermissionPrompter,
  type PlaywrightSubprocessAdapter,
  type ProjectFacts,
} from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import { llmKeyCheck, resolveLlmClient } from '../llm.js';
import { createDefectTool, createMcpTools } from './external-tools.js';
import { createQaTools } from './qa-tools.js';
import { createWorkflowTools } from './workflow-tools.js';

export interface AgentSetupOptions {
  cwd: string;
  /** Someone can answer prompts (the interactive session). */
  interactive: boolean;
  configSelection?: ConfigSelection;
  /** Overrides `mode` from config for this session. */
  mode?: AgentMode;
  /** Classes allowed without asking (`--allow`). */
  allow?: readonly PermissionClass[];
  prompter?: PermissionPrompter;
  /** The first message, recorded with the session. */
  prompt?: string;
  onEvent?: (event: AgentEvent) => void;
  /** Continue a saved session: the latest one, or one by id. */
  resume?: { latest: true } | { sessionId: string };
  /** A problem that does not stop the session, such as a transcript write failure. */
  onWarning?: (message: string) => void;
  // Test seams.
  llm?: LlmClientLike;
  storage?: Storage;
  executionAdapter?: PlaywrightSubprocessAdapter;
}

export interface AgentSetup {
  session: AgentSession;
  workflowId: string;
  facts: ProjectFacts;
  mode: AgentMode;
  /** The session's budget and step limits, from config. */
  limits: AgentLimits;
  /** The saved session this belongs to (its first workflow id). */
  sessionId: string;
  /** Set when this continues a saved session. */
  resumed?: { messages: number; lastRequest?: string };
  /** Forget the conversation (`/clear`), noting it in the transcript. */
  clear(): void;
  /** Record how the session ended, stop MCP servers and release the database. */
  finish(outcome: 'succeeded' | 'failed' | 'cancelled'): Promise<void>;
}

export type AgentSetupResult =
  | { ok: true; setup: AgentSetup }
  | { ok: false; exitCode: ExitCode; error: { code: string; message: string } };

/** Build a session, or say why one cannot start. */
export function setupAgent(opts: AgentSetupOptions): AgentSetupResult {
  const cwd = path.resolve(opts.cwd);
  if (!existsSync(path.join(cwd, '.qaira')) && opts.storage === undefined) {
    return {
      ok: false,
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.agent.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }
  const config = loadCommandConfig(cwd, opts.configSelection);
  const key = llmKeyCheck(opts.llm, config.llm);
  if (!key.ok) {
    return {
      ok: false,
      exitCode: ExitCode.LLM_ERROR,
      error: {
        code: 'qaira.llm.api_key_missing',
        message: `The agent needs a model: set ${key.envVar} for ${key.provider}.`,
      },
    };
  }
  let saved: LoadedTranscript | undefined;
  if (opts.resume !== undefined) {
    const id = 'latest' in opts.resume ? latestSessionId(cwd) : opts.resume.sessionId;
    if (id === null) {
      return {
        ok: false,
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.agent.session_not_found',
          message: 'There is no saved session in this project to continue.',
        },
      };
    }
    try {
      saved = loadTranscript(cwd, id);
    } catch (err) {
      if (!(err instanceof TranscriptError)) throw err;
      return {
        ok: false,
        exitCode: ExitCode.USER_ERROR,
        error: { code: err.code, message: err.message },
      };
    }
  }
  const mode: AgentMode = opts.mode ?? config.mode;
  const provider = config.llm.provider ?? 'anthropic';
  const baseUrl = config.app?.baseUrl;
  let storageState: string | undefined;
  if (config.testing.groundStorageState !== undefined) {
    const state = checkStorageState({ cwd, storageState: config.testing.groundStorageState });
    if (state.ok) storageState = state.path;
  }
  const facts: ProjectFacts = {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    origins: baseUrl !== undefined ? [new URL(baseUrl).origin] : [],
    testDir: config.testing.testDir,
    mode,
    provider,
    model: config.llm.model ?? defaultModelFor(provider),
    ...(config.testing.fixtures !== undefined ? { fixtures: config.testing.fixtures } : {}),
    ...(config.testing.helpers !== undefined ? { helpers: config.testing.helpers } : {}),
  };

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ??
    Storage.open(path.join(cwd, '.qaira', 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const workflows = new WorkflowsRepository(storage.db);
  const now = new Date().toISOString();
  const workflowId = ulid();
  const sessionId = saved?.meta.id ?? workflowId;
  workflows.create({
    id: workflowId,
    command: 'agent',
    args: {
      cwd,
      interactive: opts.interactive,
      sessionId,
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    },
    state: 'created',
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
      command: 'agent',
      mode,
      interactive: opts.interactive,
      sessionId,
      ...(saved !== undefined ? { resumedMessages: saved.messages.length } : {}),
    },
    actor: 'human',
  });

  // A transcript that cannot be written costs the user `--resume`, not the
  // session: warn once and stop writing.
  let recorder: TranscriptRecorder | null = null;
  const record = (write: (r: TranscriptRecorder) => void): void => {
    if (recorder === null) return;
    try {
      write(recorder);
    } catch (err) {
      recorder = null;
      opts.onWarning?.(
        `Could not save the session transcript (${(err as Error).message}); ` +
          'this session cannot be resumed later.',
      );
    }
  };
  try {
    recorder =
      saved !== undefined
        ? TranscriptRecorder.resume(cwd, sessionId, workflowId, saved.messages.length)
        : TranscriptRecorder.create(cwd, {
            id: sessionId,
            createdAt: now,
            mode,
            provider,
            model: facts.model,
          });
  } catch (err) {
    opts.onWarning?.(
      `Could not save the session transcript (${(err as Error).message}); ` +
        'this session cannot be resumed later.',
    );
  }

  const llm = resolveLlmClient(opts.llm, config.llm);
  const registry = new ToolRegistry();
  const mcp = createMcpTools({ storage });
  const tools = [
    createProjectTool(cwd, facts),
    // The signed-in browser state holds session cookies: never readable.
    ...createFileTools(
      cwd,
      config.testing.groundStorageState !== undefined ? [config.testing.groundStorageState] : [],
    ),
    ...createRunTools(storage.db),
    ...createObserveTools({
      projectRoot: cwd,
      facts,
      ...(storageState !== undefined ? { storageState } : {}),
    }),
    ...createWorkflowTools({
      cwd,
      storage,
      llm,
      ...(opts.configSelection !== undefined ? { configSelection: opts.configSelection } : {}),
      ...(opts.executionAdapter !== undefined ? { executionAdapter: opts.executionAdapter } : {}),
    }),
    ...createQaTools({
      cwd,
      storage,
      llm,
      facts,
      ...(opts.configSelection !== undefined ? { configSelection: opts.configSelection } : {}),
    }),
    createDefectTool({ storage, defects: config.defects }),
    ...mcp.tools,
  ];
  for (const tool of tools) registry.register(tool);

  const session = new AgentSession({
    llm,
    registry,
    broker: createPermissionBroker({
      mode,
      ...(opts.prompter !== undefined ? { prompter: opts.prompter } : {}),
      ...(opts.allow !== undefined ? { allow: opts.allow } : {}),
    }),
    systemPrompt: buildAgentSystemPrompt({
      facts,
      mode,
      interactive: opts.interactive,
      ...(loadProjectMemory(cwd) !== null ? { projectMemory: loadProjectMemory(cwd)!.raw } : {}),
    }),
    projectRoot: cwd,
    workflowId,
    auditLogger,
    db: storage.db,
    limits: config.agent,
    ...(saved !== undefined ? { history: saved.messages } : {}),
    onEvent: (event) => {
      if (event.type === 'turn_finished') record((r) => r.sync(session.messages));
      opts.onEvent?.(event);
    },
  });

  let finished = false;
  return {
    ok: true,
    setup: {
      session,
      workflowId,
      facts,
      mode,
      limits: config.agent,
      sessionId,
      ...(saved !== undefined
        ? {
            resumed: {
              messages: saved.messages.length,
              ...lastRequest(saved.messages),
            },
          }
        : {}),
      clear() {
        record((r) => r.clear(session.messages));
        session.reset();
      },
      async finish(outcome) {
        if (finished) return;
        finished = true;
        try {
          await mcp.close();
        } catch (err) {
          opts.onWarning?.(`Could not stop an MCP server: ${(err as Error).message}`);
        }
        record((r) => r.sync(session.messages, true));
        const at = new Date().toISOString();
        workflows.update(workflowId, {
          status: outcome,
          state:
            outcome === 'succeeded'
              ? 'completed'
              : outcome === 'cancelled'
                ? 'cancelled'
                : 'failed',
          finishedAt: at,
        });
        auditLogger.append({
          workflowId,
          phase: 'ORCHESTRATION',
          skillId: null,
          event:
            outcome === 'succeeded'
              ? 'workflow.completed'
              : outcome === 'cancelled'
                ? 'workflow.cancelled'
                : 'workflow.failed',
          payload: { command: 'agent', costUsdCents: session.sessionCostUsdCents() },
          actor: 'system',
        });
        if (ownsStorage) storage.close();
      },
    },
  };
}

/** The last thing the user typed in a conversation, for the resume banner. */
function lastRequest(messages: readonly LlmMessage[]): { lastRequest?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    const text = m.content.find((p) => p.type === 'text');
    if (text !== undefined && text.type === 'text') return { lastRequest: text.text };
  }
  return {};
}
